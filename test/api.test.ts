// End-to-end checks of the two things the case scores highest: the security perimeter and the single channel gateway.
// The server runs in this process against a throwaway database; requests are signed the way the browser signs them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-test-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';
process.env.EDUCRM_GATEWAY_KEY = 'test-gateway-key';
process.env.WHATSAPP_VERIFY_TOKEN = 'verify-me';

const OFFICE = '10.1.1.5';
const HOME = '49.36.10.10';
let base = '';
let server: import('node:http').Server;
let db: typeof import('../server/db.ts');
let auditLog: typeof import('../server/audit.ts');
let cfg: typeof import('../server/config.ts');

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string };
const subtle = globalThis.crypto.subtle;
async function newDevice(): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '' };
}
type Opts = { ip?: string; nonce?: string; cookie?: string; unsigned?: boolean; ts?: string };
/** The headers a registered device sends: its id, a timestamp, a one-time nonce and a signature over the request. */
async function sign(d: Device | null, method: string, path: string, raw = '', o: Opts = {}) {
  const headers: Record<string, string> = { 'x-test-ip': o.ip || OFFICE };
  if (raw) headers['content-type'] = 'application/json';
  if (d && d.id && !o.unsigned) {
    const ts = o.ts ?? String(Date.now());
    const nonce = o.nonce || randomUUID();
    const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  const cookie = o.cookie ?? d?.cookie;
  if (cookie) headers.cookie = cookie;
  return headers;
}
async function call(d: Device | null, method: string, path: string, body?: unknown, o: Opts = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers = await sign(d, method, path, raw, o);
  const res = await fetch(base + path, { method, headers, body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set && d) d.cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}
const signIn = (d: Device, email: string) => call(d, 'POST', '/api/auth/login', { email, password: cfg.config.demoPassword });
const lastAudit = () => db.get<any>('SELECT * FROM audit ORDER BY seq DESC LIMIT 1');

const desk3 = await newDevice(); // counsellor's desk
const desk1 = await newDevice(); // manager's desk
let lead: Device; // registered in the reveal test

/** Registers one more office device with a manager's one-time code and signs someone in on it. */
async function deskFor(email: string, label: string): Promise<Device> {
  const d = await newDevice();
  const code = (await call(desk1, 'POST', '/api/admin/codes', { label })).json.code;
  d.id = (await call(null, 'POST', '/api/gate/enrol', { code, label, publicKey: d.jwk })).json.deviceId;
  assert.equal((await signIn(d, email)).status, 200, `${email} signs in`);
  return d;
}
/** Opens a live stream and collects what arrives. `ended` settles when the server closes it. */
async function listen(path: string, headers: Record<string, string> = {}) {
  const stop = new AbortController();
  const res = await fetch(base + path, { headers, signal: stop.signal });
  const got = { status: res.status, text: '', closed: false, stop: () => stop.abort(), ended: Promise.resolve() };
  if (res.status !== 200) { await res.body?.cancel(); return got; }
  const reader = res.body!.getReader();
  got.ended = (async () => {
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; got.text += Buffer.from(value).toString('utf8'); } got.closed = true; } catch { /* stopped by the test */ }
  })();
  return got;
}
const soon = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const within = (p: Promise<unknown>, ms = 2000) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
const phoneOf = async (id: string) => (await import('../server/crypto.ts')).unseal(db.get<any>('SELECT phone_enc FROM students WHERE id=?', id).phone_enc);

/** Starts a second copy of the server on its own data folder and port; resolves once it listens or exits. */
function boot(dir: string, port: number, env: Record<string, string>) {
  const vars: Record<string, string | undefined> = { ...process.env, EDUCRM_DATA_DIR: dir, PORT: String(port), ...env };
  for (const k of ['EDUCRM_DEMO', 'EDUCRM_MANAGER_EMAIL']) if (!(k in env)) delete vars[k];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: vars, cwd: join(import.meta.dirname, '..') });
  let out = '';
  return new Promise<{ code: number | null; out: string; stop: () => Promise<void> }>((resolve) => {
    const stop = () => new Promise<void>((r) => { if (child.exitCode !== null) return r(); child.once('exit', () => r()); child.kill(); });
    const see = (b: Buffer) => { out += b; if (/listening on/.test(out)) resolve({ code: null, out, stop }); };
    child.stdout.on('data', see);
    child.stderr.on('data', see);
    child.once('exit', (code) => resolve({ code, out, stop }));
  });
}

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  auditLog = await import('../server/audit.ts');
  server = (await import('../server/index.ts')).server;
  db.setSetting('auto_assign', '1'); // the sample data opens with it off; these checks are about an office that runs with it on
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(() => server.close());

test('an unknown device on an outside network gets nothing, and the attempt is logged', async () => {
  const r = await call(null, 'GET', '/api/students', undefined, { ip: HOME });
  assert.equal(r.status, 403);
  assert.deepEqual([r.json.error, r.json.network, r.json.device], ['perimeter', false, false]);
  const a = lastAudit();
  assert.equal(a.action, 'access.denied');
  assert.equal(a.result, 'blocked');
  assert.equal(a.network, 'outside');
});

test('a wrong enrolment code is refused', async () => {
  const r = await call(null, 'POST', '/api/gate/enrol', { code: 'GUESS-1', label: 'Laptop', publicKey: desk3.jwk });
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'bad_code');
});

test('an admin code enrols the device; a private key in the request is rejected', async () => {
  const bad = await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: 'Desk 03', publicKey: { ...desk3.jwk, d: 'x' } });
  assert.equal(bad.status, 400);
  for (const [d, label] of [[desk3, 'Desk 03'], [desk1, 'Desk 01']] as const) {
    const r = await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label, publicKey: d.jwk });
    assert.equal(r.status, 200);
    d.id = r.json.deviceId;
  }
  const gate = await call(desk3, 'GET', '/api/gate');
  assert.deepEqual([gate.json.network, gate.json.device], [true, true]);
});

test('sign-in works only from a registered device on the office network', async () => {
  const noDevice = await call(null, 'POST', '/api/auth/login', { email: 'counsellor@educrm.test', password: cfg.config.demoPassword });
  assert.equal(noDevice.status, 403);
  const fromHome = await call(desk3, 'POST', '/api/auth/login', { email: 'counsellor@educrm.test', password: cfg.config.demoPassword }, { ip: HOME });
  assert.equal(fromHome.status, 403);
  assert.deepEqual([fromHome.json.network, fromHome.json.device], [false, true]);
  const wrong = await call(desk3, 'POST', '/api/auth/login', { email: 'counsellor@educrm.test', password: 'nope' });
  assert.equal(wrong.status, 401);
  assert.equal((await signIn(desk3, 'counsellor@educrm.test')).status, 200);
  assert.equal((await signIn(desk1, 'manager@educrm.test')).status, 200);
});

test('a replayed request and a stolen session cookie are both useless', async () => {
  const nonce = randomUUID();
  assert.equal((await call(desk3, 'GET', '/api/me', undefined, { nonce })).status, 200);
  assert.equal((await call(desk3, 'GET', '/api/me', undefined, { nonce })).status, 403);
  // The cookie with no device signature at all.
  assert.equal((await call(desk3, 'GET', '/api/me', undefined, { unsigned: true })).status, 403);
  // The counsellor's cookie on the manager's (registered) device: the session is bound to the device it was made on.
  assert.equal((await call(desk1, 'GET', '/api/me', undefined, { cookie: desk3.cookie })).status, 401);
  assert.equal(lastAudit().action, 'session.revoked');
  // A session seen on a second device is ended everywhere, so the counsellor signs in again.
  assert.equal((await call(desk3, 'GET', '/api/me')).status, 401);
  assert.equal((await signIn(desk3, 'counsellor@educrm.test')).status, 200);
});

let mine: any[] = [];
test('lists are paged and masked: no phone number or email address reaches the browser', async () => {
  const r = await call(desk3, 'GET', '/api/students?page=1&limit=5000');
  assert.equal(r.status, 200);
  assert.ok(r.json.rows.length > 0 && r.json.rows.length <= 25);
  assert.ok(!/\d{6,}/.test(r.text.replace(/"(\w+At|waitingSince)":\d+/g, '')), 'no long digit runs outside timestamps');
  assert.ok(!/@example\.com/.test(r.text));
  assert.match(r.json.rows[0].phone, /^\d\d••• ••\d{3}$/);
  mine = r.json.rows;
  assert.equal((await call(desk3, 'GET', '/api/students/export')).status, 404);
  assert.equal(lastAudit().action, 'students.list');
});

test('opening a record is logged, and contact details stay masked inside it', async () => {
  const r = await call(desk3, 'GET', `/api/students/${mine[0].id}`);
  assert.equal(r.status, 200);
  assert.match(r.json.student.email, /^.•••@example\.com$/);
  assert.ok(!r.text.includes('phone_enc') && !r.text.includes('email_enc'));
  const a = lastAudit();
  assert.deepEqual([a.action, a.target_id, a.result, a.device_label], ['student.view', mine[0].id, 'allowed', 'Desk 03']);
});

test("a counsellor cannot open another counsellor's student", async () => {
  const other = db.get<any>("SELECT id FROM students WHERE owner_id='u_c2' LIMIT 1");
  const r = await call(desk3, 'GET', `/api/students/${other.id}`);
  assert.equal(r.status, 403);
  assert.equal(lastAudit().result, 'blocked');
});

test('reveals: never a counsellor; a team lead up to the manager\'s daily limit, in their team only; a manager whenever needed; all with a reason, all logged', async () => {
  const id = mine[0].id;
  assert.equal((await call(desk3, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'I want to call from my phone' })).status, 403);
  assert.equal((await call(desk1, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: '' })).status, 400);
  const ok = await call(desk1, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Fee refund call requested by parent' });
  assert.equal(ok.status, 200);
  assert.match(ok.json.value, /^5\d{9}$/);
  assert.equal(ok.json.left, null, 'a manager has no daily count');
  assert.match(lastAudit().detail, /Fee refund call/);
  for (let i = 0; i < 6; i++) assert.equal((await call(desk1, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Parent asked for a call back today' })).status, 200, 'a manager is not stopped by a daily number');

  // A team lead: the manager sets how many a day. Here two.
  lead = await deskFor('lead@educrm.test', 'Desk 07');
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { leadRevealPerDay: 2 })).status, 200);
  assert.deepEqual((await call(lead, 'GET', `/api/students/${id}`)).json.reveal, { seconds: 20, can: true, left: 2 });
  assert.deepEqual((await call(desk3, 'GET', `/api/students/${id}`)).json.reveal, { seconds: 20, can: false, left: 0 });
  assert.equal((await call(lead, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'short' })).status, 400, 'a reason is required');
  const first = await call(lead, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Counsellor is away, parent is waiting' });
  assert.deepEqual([first.status, first.json.left], [200, 1]);
  assert.equal(lastAudit().role, 'lead');
  assert.equal((await call(lead, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Second call back to the same parent' })).status, 200);
  const third = await call(lead, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Third try on the same day' });
  assert.equal(third.status, 429);
  assert.match(lastAudit().detail, /Daily limit of 2 reached/);
  assert.equal(lastAudit().result, 'blocked');
  // A student in another team is not theirs to open, so not theirs to reveal.
  db.run("INSERT INTO users(id,name,email,role,team,pass_hash,status,created_at) VALUES('u_far','Far Counsellor','far@educrm.test','counsellor','South','x','active',?)", Date.now());
  const far = db.get<any>("SELECT id, owner_id FROM students WHERE owner_id='u_c2' AND phone_enc IS NOT NULL LIMIT 1");
  db.run("UPDATE students SET owner_id='u_far' WHERE id=?", far.id);
  assert.equal((await call(lead, 'POST', `/api/students/${far.id}/reveal`, { field: 'phone', reason: 'Not in my team at all' })).status, 403);
  db.run('UPDATE students SET owner_id=? WHERE id=?', far.owner_id, far.id);
  db.run("DELETE FROM users WHERE id='u_far'");
  // Set to nought, a team lead cannot reveal at all.
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { leadRevealPerDay: 0 })).status, 200);
  assert.equal((await call(lead, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Limit is nought today' })).status, 429);
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { leadRevealPerDay: 5 })).status, 200);
});

test('one gateway: seven channels land on one student timeline', async () => {
  const id = mine[1].id;
  for (const ch of ['whatsapp', 'call', 'sms', 'email', 'chat', 'video', 'walkin']) {
    const r = await call(desk3, 'POST', `/api/simulate/${ch}`, { studentId: id });
    assert.equal(r.status, 200, ch);
    assert.equal(r.json.result[0].studentId, id, `${ch} resolved to the same student`);
  }
  const rec = await call(desk3, 'GET', `/api/students/${id}`);
  const channels = new Set(rec.json.timeline.map((i: any) => i.channel));
  for (const ch of ['whatsapp', 'call', 'sms', 'email', 'chat', 'video', 'walkin']) assert.ok(channels.has(ch), `${ch} on the timeline`);
});

test('provider webhooks need the gateway key; a new number becomes a lead and is assigned', async () => {
  const hook = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { contacts: [{ profile: { name: 'Test Lead' }, wa_id: '915550001111' }], messages: [{ from: '915550001111', id: 'wamid.T1', timestamp: '1', type: 'text', text: { body: 'Hello' } }] } }] }] };
  const post = (key: string, body: unknown) => fetch(`${base}/gateway/in/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-key': key }, body: JSON.stringify(body) });
  assert.equal((await post('wrong', hook)).status, 401);
  assert.equal((await post('test-gateway-key', hook)).status, 200);
  const lead = db.get<any>("SELECT * FROM students WHERE name='Test Lead'");
  assert.ok(lead.owner_id, 'assigned automatically');
  assert.equal(lead.phone_mask, '55••• ••111');
  assert.ok(!JSON.stringify(lead).includes('5550001111'), 'the number is stored encrypted');
  hook.entry[0].changes[0].value.messages[0].id = 'wamid.T2';
  await post('test-gateway-key', hook);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM students WHERE name='Test Lead'").n, 1, 'same number, same student');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', lead.id).n >= 2, true);
});

test('messages go out by student id, respect consent, and the stored copy is masked', async () => {
  const id = mine[1].id;
  db.run("UPDATE students SET consent_channels='[\"whatsapp\",\"call\"]' WHERE id=?", id);
  const sent = await call(desk3, 'POST', `/api/students/${id}/send`, { channel: 'whatsapp', body: 'Here is the fee structure.' });
  assert.equal(sent.status, 200);
  const box = db.get<any>('SELECT payload FROM outbox ORDER BY at DESC LIMIT 1');
  assert.match(box.payload, /••/);
  assert.ok(!/"to":"91\d{10}"/.test(box.payload));
  db.run("UPDATE students SET consent_channels='[\"email\"]' WHERE id=?", id);
  const refused = await call(desk3, 'POST', `/api/students/${id}/send`, { channel: 'whatsapp', body: 'Hi again' });
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'no_consent');
});

test('the website chat can add an enquiry but cannot read anything', async () => {
  const start = await fetch(`${base}/public/chat/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Web Visitor', phone: '5551112222', text: 'Is the hostel open?', consent: true }) });
  assert.equal(start.status, 200);
  const { token } = (await start.json()) as { token: string };
  assert.ok(token.length > 20);
  assert.equal((await fetch(`${base}/api/students`)).status, 403);
  assert.equal(db.get<any>("SELECT source FROM students WHERE name='Web Visitor'").source, 'Web chat');
});

test('an escalation goes counsellor to team lead to manager, moves up by itself when left, and everyone involved is told', async () => {
  const s = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c1' AND lost_at IS NULL AND id NOT IN (SELECT student_id FROM escalations) LIMIT 1");
  assert.equal((await call(desk3, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: 'short' })).json.error, 'note_required');
  const raised = await call(desk3, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: 'The family is unhappy about a missed call back.' });
  assert.deepEqual([raised.status, raised.json.level], [200, 'lead'], 'a counsellor escalates to the team lead');
  assert.equal((await call(desk3, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: 'A second one while the first is open.' })).json.error, 'already_escalated');
  assert.ok((await call(lead, 'GET', '/api/notices')).json.rows.some((n: any) => n.title === `Escalated to you: ${s.name}`), 'the team lead is told');
  const id = raised.json.id;
  assert.equal((await call(desk3, 'POST', `/api/escalations/${id}/settle`, { note: 'I will settle my own.' })).status, 403, 'the person who raised it cannot settle it');
  const seen = (await call(lead, 'GET', '/api/escalations')).json.rows.find((e: any) => e.id === id);
  assert.deepEqual([seen.level, seen.canSettle, seen.canPass], ['lead', true, true]);
  // Left alone past the manager's limit, it moves up without anyone touching it.
  db.run('UPDATE escalations SET at=? WHERE id=?', Date.now() - 5 * 3_600_000, id);
  const moved = (await call(desk1, 'GET', '/api/escalations')).json.rows.find((e: any) => e.id === id);
  assert.deepEqual([moved.level, moved.canSettle, moved.movedHow], ['manager', true, 'Not settled within 4 hours']);
  assert.equal((await call(lead, 'POST', `/api/escalations/${id}/settle`, { note: 'Too late for me.' })).status, 403, 'once it is with the manager, the team lead cannot settle it');
  assert.equal((await call(desk1, 'POST', `/api/escalations/${id}/settle`, { note: 'Call them today and offer a campus visit.' })).status, 200);
  const told = (await call(desk3, 'GET', '/api/notices')).json.rows.map((n: any) => n.title);
  assert.ok(told.includes(`${s.name}: now with the manager`) && told.includes(`Decision on ${s.name}`), 'the counsellor hears about the move and the decision');
  assert.equal((await call(desk1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: 'There is nobody above a manager.' })).json.error, 'top_level');
  const log = db.all<any>("SELECT action, detail FROM audit WHERE target_id=? AND action IN('student.escalate','escalation.settle') ORDER BY seq", s.id).map((a) => a.action);
  assert.deepEqual(log, ['student.escalate', 'student.escalate', 'escalation.settle']);
});

test('staff messages stay between the people in them, and contact details are taken out of the text', async () => {
  const sent = await call(desk3, 'POST', '/api/chat/u_lead', { body: 'Her mother is on 98765 43210 or mum@example.com, please call.' });
  assert.deepEqual([sent.status, sent.json.masked], [200, true]);
  const stored = db.get<any>("SELECT body FROM staff_messages WHERE from_id='u_c1' AND to_id='u_lead' ORDER BY at DESC LIMIT 1").body;
  assert.equal(stored, 'Her mother is on [number removed] or [email removed], please call.');
  assert.equal(lastAudit().action, 'chat.contact_removed');
  assert.ok((await call(lead, 'GET', '/api/me')).json.counts.messages >= 1, 'the receiver sees an unread count');
  assert.ok((await call(lead, 'GET', '/api/chat/u_c1')).json.rows.some((m: any) => m.body === stored && !m.mine));
  assert.ok(!(await call(desk1, 'GET', '/api/chat/u_c1')).json.rows.some((m: any) => m.body === stored), 'a third person, even the manager, does not see a direct thread');
  // A student is shared as a link; the name shows only to someone allowed to open that record.
  const other = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c2' LIMIT 1");
  assert.equal((await call(desk3, 'POST', '/api/chat/office', { studentId: other.id })).status, 404, 'a counsellor cannot share a student they cannot see');
  assert.equal((await call(lead, 'POST', '/api/chat/office', { body: 'Who can take this one?', studentId: other.id })).status, 200);
  const office = (await call(desk3, 'GET', '/api/chat/office')).json.rows.at(-1);
  assert.deepEqual([office.student.id, office.student.name], [null, 'A student outside your list']);
  assert.equal((await call(desk1, 'GET', '/api/chat/office')).json.rows.at(-1).student.name, other.name);
});

test('new leads go to the counsellor with the fewest open students; switching it on clears the queue; a manager can add a channel', async () => {
  const load = () => db.all<any>("SELECT u.id, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) n FROM users u WHERE u.role='counsellor' AND u.status='active' AND u.presence<>'away' ORDER BY n, u.name");
  assert.equal((await call(desk1, 'POST', '/api/team/auto-assign', { on: false })).status, 200);
  const waiting = db.get<any>("SELECT COUNT(*) n FROM students WHERE owner_id IS NULL AND lost_at IS NULL").n;
  const added = await call(desk1, 'POST', '/api/admin/channels', { label: 'Instagram', provider: 'Meta Graph API' });
  assert.deepEqual([added.status, added.json.id], [200, 'x-instagram']);
  assert.equal((await call(desk1, 'POST', '/api/admin/channels', { label: 'instagram' })).json.error, 'channel_exists');
  assert.equal((await call(lead, 'POST', '/api/admin/channels', { label: 'Telegram' })).status, 403, 'only a manager adds channels');
  const hook = (id: string, from: string) => fetch(`${base}/gateway/in/x-instagram`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-key': 'test-gateway-key' }, body: JSON.stringify({ id, from, name: 'Insta Lead', text: 'Is BBA open?' }) });
  assert.equal((await hook('ig.1', '915550002222')).status, 200);
  const lead1 = db.get<any>("SELECT * FROM students WHERE name='Insta Lead'");
  assert.equal(lead1.owner_id, null, 'with automatic assignment off, the lead waits');
  assert.equal(db.get<any>("SELECT channel FROM interactions WHERE student_id=? ORDER BY at LIMIT 1", lead1.id).channel, 'x-instagram', 'the added channel lands on the same timeline');
  assert.ok((await call(desk1, 'GET', '/api/notices')).json.rows.some((n: any) => n.title === 'New lead needs an owner: Insta Lead'));
  const team = (await call(desk1, 'GET', '/api/team')).json;
  assert.equal(team.unassigned.find((x: any) => x.id === lead1.id).suggest.id, load()[0].id, 'the suggested owner is the least loaded counsellor on shift');
  const on = await call(desk1, 'POST', '/api/team/auto-assign', { on: true });
  assert.equal(on.json.assigned, waiting + 1, 'switching it on hands out everyone who was waiting');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM students WHERE owner_id IS NULL AND lost_at IS NULL').n, 0);
  assert.ok((await call(desk1, 'GET', '/api/admin/setup')).json.channels.some((c: any) => c.channel === 'x-instagram' && c.custom));
  assert.equal(db.get<any>('SELECT owner_id FROM students WHERE id=?', lead1.id).owner_id !== null, true);
  assert.equal((await call(desk1, 'POST', '/api/admin/channels', { id: 'x-instagram', remove: true })).status, 200);
  assert.equal((await hook('ig.2', '915550003333')).status, 404, 'a removed channel stops accepting messages');
});

test('the summary download is counts only, off until the manager switches it on, and logged', async () => {
  assert.equal((await call(desk1, 'GET', '/api/reports/summary')).status, 403);
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { summaryDownload: 1, revealSeconds: 15 })).status, 200);
  const r = await call(desk1, 'GET', '/api/reports/summary');
  assert.equal(r.status, 200);
  assert.ok(r.json.csv.startsWith('"Section","Item","Count"') && /"Pipeline","New","\d+"/.test(r.json.csv));
  const names = db.all<any>('SELECT name FROM students LIMIT 40').map((x) => x.name);
  assert.ok(!names.some((n) => r.json.csv.includes(n)) && !/\d{10}/.test(r.json.csv), 'no student name or number is in it');
  assert.equal(lastAudit().action, 'report.summary');
  assert.equal((await call(lead, 'GET', '/api/reports/summary')).status, 403, 'managers only');
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { summaryDownload: 0, revealSeconds: 20 })).status, 200);
});

test('the access log cannot be edited, and its hash chain verifies', async () => {
  assert.throws(() => db.run("UPDATE audit SET result='allowed' WHERE seq=1"), /append-only/);
  assert.throws(() => db.run('DELETE FROM audit WHERE seq=1'), /append-only/);
  const v = auditLog.verifyChain();
  assert.equal(v.ok, true);
  assert.ok(v.entries > 20);
  const viaApi = await call(desk1, 'GET', '/api/audit?result=blocked');
  assert.equal(viaApi.status, 200);
  assert.equal(viaApi.json.chain.ok, true);
  assert.ok(viaApi.json.rows.every((r: any) => r.result === 'blocked'));
  assert.equal((await call(desk3, 'GET', '/api/audit')).status, 403, 'counsellors cannot read the log');
});

test('the manager sets every working limit and the office networks, inside bounds no screen can move, and each change is logged', async () => {
  assert.equal((await call(desk3, 'POST', '/api/admin/limits', { viewLimit: 100 })).status, 403, 'a counsellor cannot');
  assert.match(lastAudit().detail, /Role not allowed/);
  assert.equal((await call(lead, 'POST', '/api/admin/limits', { leadRevealPerDay: 50 })).status, 403, 'a team lead cannot raise their own limit');
  const tooHigh = await call(desk1, 'POST', '/api/admin/limits', { viewLimit: 100000 });
  assert.equal(tooHigh.status, 400, 'no limit can be switched off');
  assert.equal(tooHigh.json.max, 200);
  for (const out of [{ idleMinutes: 1 }, { pageSize: 1000 }, { leadRevealPerDay: 51 }, { managerViewLimit: 5000 }]) assert.equal((await call(desk1, 'POST', '/api/admin/limits', out)).status, 400, JSON.stringify(out));
  const moved = await call(desk1, 'POST', '/api/admin/limits', { viewLimit: 60, leadViewLimit: 150 });
  assert.deepEqual([moved.status, moved.json.changed], [200, 2]);
  assert.match(lastAudit().detail, /Records a counsellor can open in 10 minutes: 40 → 60 · Records a team lead can open in 10 minutes: 120 → 150/);
  const rest = await call(desk1, 'POST', '/api/admin/limits', { leadRevealPerDay: 3, pageSize: 30, idleMinutes: 90, managerViewLimit: 200 });
  assert.deepEqual([rest.status, rest.json.changed], [200, 4]);
  assert.match(lastAudit().detail, /Rows on a list page: 25 → 30/);
  const seen = (await call(desk1, 'GET', '/api/admin/security')).json.rules;
  assert.deepEqual(seen.adjustable.map((l: any) => [l.key, l.value]), [['viewLimit', 60], ['leadViewLimit', 150], ['leadRevealPerDay', 3], ['escalateHours', 4], ['managerViewLimit', 200], ['pageSize', 30], ['idleMinutes', 90], ['revealSeconds', 20], ['summaryDownload', 0]]);
  assert.equal((await call(desk1, 'GET', '/api/students?page=2')).json.rows.length, 30);
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { viewLimit: 40, leadViewLimit: 120, leadRevealPerDay: 5, pageSize: 25, idleMinutes: 60, managerViewLimit: 120 })).json.changed, 6);
  // Office networks: the manager adds one for a new line or a second site, and nothing wider than an office.
  assert.equal((await call(desk3, 'POST', '/api/admin/networks', { cidr: '203.0.113.0/24' })).status, 403);
  assert.equal((await call(desk1, 'POST', '/api/admin/networks', { cidr: 'not a network' })).status, 400);
  const wide = await call(desk1, 'POST', '/api/admin/networks', { cidr: '10.0.0.0/8' });
  assert.deepEqual([wide.status, wide.json.error], [400, 'network_too_wide']);
  assert.equal((await call(desk1, 'POST', '/api/admin/networks', { cidr: '203.0.113.0/24', label: 'Second line' })).status, 200);
  assert.deepEqual([lastAudit().action, lastAudit().detail], ['network.add', '203.0.113.0/24 · Second line']);
  assert.equal((await call(desk1, 'POST', '/api/admin/networks', { cidr: '203.0.113.0/24' })).status, 409);
  assert.ok((await call(desk1, 'GET', '/api/admin/security')).json.networks.some((n: any) => n.cidr === '203.0.113.0/24' && n.label === 'Second line'));
  assert.equal((await call(desk1, 'POST', '/api/admin/networks/remove', { cidr: '203.0.113.0/24' })).status, 200);
  // A device code made in the app still never adds a network by itself.
  await call(desk1, 'POST', '/api/admin/codes', { label: 'Tries to add a network', addsNetwork: true });
  assert.equal(db.get<any>("SELECT adds_network FROM enrol_codes WHERE label='Tries to add a network'").adds_network, 0);
});

test('staff are managed only by someone of a higher rank; a deactivated account is out at once', async () => {
  assert.equal((await call(desk3, 'GET', '/api/staff')).status, 403);
  const add = await call(desk1, 'POST', '/api/staff', { name: 'Nitin Arora', email: 'Nitin@educrm.test', role: 'counsellor', team: 'North', desk: 'Desk 14', courses: 'BBA, B.Com' });
  assert.equal(add.status, 200);
  assert.match(add.json.password, /^Edu-\w{10}$/, 'a temporary password is issued once');
  assert.equal((await call(desk1, 'POST', '/api/staff', { name: 'Nitin Two', email: 'nitin@educrm.test', role: 'counsellor' })).status, 409, 'one account per email');
  assert.equal((await call(desk1, 'POST', '/api/staff', { name: 'Second Manager', email: 'm2@educrm.test', role: 'manager' })).status, 403, 'a manager cannot create a peer');
  assert.equal((await call(desk1, 'PATCH', '/api/staff/u_manager', { status: 'off' })).status, 403, 'nor switch themselves off');
  // A second manager exists only if the server created one. A fellow manager can switch that account off, and nothing else.
  db.run("INSERT INTO users(id,name,email,role,pass_hash,status,created_at) VALUES('u_m2','Second Manager','m2@educrm.test','manager','x','active',?)", Date.now());
  assert.equal((await call(desk1, 'PATCH', '/api/staff/u_m2', { name: 'Renamed' })).status, 403, 'a manager cannot edit a peer');
  assert.equal((await call(desk1, 'POST', '/api/staff/u_m2/password', {})).status, 403, 'nor take over a peer by resetting the password');
  assert.equal((await call(desk1, 'PATCH', '/api/staff/u_m2', { status: 'off' })).status, 200, 'a manager who has left can be switched off');
  assert.equal(db.get<any>("SELECT status FROM users WHERE id='u_m2'").status, 'off');
  db.run("DELETE FROM users WHERE id='u_m2'");
  const list = await call(desk1, 'GET', '/api/staff');
  const row = list.json.rows.find((r: any) => r.id === add.json.id);
  assert.deepEqual([row.email, row.courses, row.canManage], ['nitin@educrm.test', ['BBA', 'B.Com'], true]);
  assert.ok(!list.text.includes('pass_hash') && !list.text.includes(add.json.password));
  assert.ok(list.json.rows.find((r: any) => r.id === 'u_manager').inAt > 0, 'signing in on an office device is the attendance mark');

  const nitin = await newDevice();
  nitin.id = (await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: 'Desk 14', publicKey: nitin.jwk })).json.deviceId;
  assert.equal((await call(nitin, 'POST', '/api/auth/login', { email: 'nitin@educrm.test', password: add.json.password })).status, 200);
  const s = db.get<any>("SELECT id FROM students WHERE owner_id='u_c2' AND stage NOT IN('Enrolled') AND lost_at IS NULL LIMIT 1");
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: add.json.id })).json.assigned, 1);
  const off = await call(desk1, 'PATCH', `/api/staff/${add.json.id}`, { status: 'off' });
  assert.equal(off.json.released, 1, 'their open students go back for reassignment');
  assert.equal((await call(nitin, 'GET', '/api/me')).status, 401, 'the session ended');
  assert.equal((await call(nitin, 'POST', '/api/auth/login', { email: 'nitin@educrm.test', password: add.json.password })).status, 403);
  assert.equal(db.get<any>('SELECT owner_id FROM students WHERE id=?', s.id).owner_id, null);
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: 'u_c2' })).json.assigned, 1);
  assert.equal((await call(desk1, 'POST', '/api/staff/u_c2/password', {})).status, 200);
  // A refused change writes nothing: the promotion is turned away before the name is touched.
  assert.equal((await call(desk1, 'PATCH', `/api/staff/${add.json.id}`, { name: 'Slipped Through', role: 'manager' })).status, 403);
  assert.equal(db.get<any>('SELECT name FROM users WHERE id=?', add.json.id).name, 'Nitin Arora');
  // An account switched back on gets a new temporary password; the one it had before no longer works.
  const on = await call(desk1, 'PATCH', `/api/staff/${add.json.id}`, { status: 'active' });
  assert.ok(on.json.password && on.json.password !== add.json.password);
  assert.equal((await call(nitin, 'POST', '/api/auth/login', { email: 'nitin@educrm.test', password: add.json.password })).status, 401);
  assert.equal((await call(nitin, 'POST', '/api/auth/login', { email: 'nitin@educrm.test', password: on.json.password })).status, 200);
  assert.equal((await call(desk1, 'PATCH', `/api/staff/${add.json.id}`, { status: 'off' })).status, 200);
  assert.equal((await call(desk1, 'POST', '/api/staff/u_lead/password', {})).status, 409, 'sample sign-ins stay as they are in demo mode');
  assert.equal((await call(desk1, 'PATCH', '/api/staff/u_lead', { role: 'counsellor' })).status, 409, 'nor can a sample account change role');
  // Details are another matter: a manager edits a team lead's, and their own.
  const edit = await call(desk1, 'PATCH', '/api/staff/u_lead', { name: 'Anita Kapoor', role: 'lead', team: 'North', desk: 'Desk 08', courses: 'BBA, MBA, B.Com' });
  assert.deepEqual([edit.status, edit.json.changed], [200, ['desk', 'courses']]);
  const me = await call(desk1, 'PATCH', '/api/staff/u_manager', { name: 'Priya Menon', role: 'manager', desk: 'Cabin 2' });
  assert.deepEqual([me.status, me.json.changed], [200, ['desk']]);
  assert.equal((await call(desk1, 'PATCH', '/api/staff/u_manager', { role: 'counsellor' })).status, 403, 'a manager cannot change their own role');
  const flags = (await call(desk1, 'GET', '/api/staff')).json.rows;
  assert.deepEqual(['u_manager', 'u_lead'].map((x) => { const r = flags.find((f: any) => f.id === x); return [r.canEdit, r.canManage]; }), [[true, false], [true, false]]);
  await call(desk1, 'PATCH', '/api/staff/u_lead', { desk: 'Desk 07', courses: 'BBA, MBA' });
  await call(desk1, 'PATCH', '/api/staff/u_manager', { desk: 'Desk 01' });
});

test('a student carries the college asked about and the college advised; either one finds them', async () => {
  const made = await call(desk3, 'POST', '/api/students', { name: 'College Chooser', phone: '5550077001', course: 'BBA', college: 'thar school of business', consent: true });
  assert.equal(db.get<any>('SELECT college FROM students WHERE id=?', made.json.id).college, 'Thar School of Business', 'a typed college keeps the spelling on file');
  assert.equal((await call(desk3, 'PATCH', `/api/students/${made.json.id}`, { collegeAdvised: 'Institute of New Ideas' })).status, 200);
  const rec = await call(desk3, 'GET', `/api/students/${made.json.id}`);
  assert.deepEqual([rec.json.student.college, rec.json.student.collegeAdvised], ['Thar School of Business', 'Institute of New Ideas']);
  assert.ok(rec.json.colleges.includes('Institute of New Ideas'), 'a college typed once joins the list');
  const found = await call(desk3, 'GET', `/api/students?college=${encodeURIComponent('Institute of New Ideas')}`);
  assert.deepEqual(found.json.rows.map((r: any) => r.name), ['College Chooser']);
});

test('fees: a counsellor records a payment, only a manager or the owner can void it, and both are logged', async () => {
  const id = db.get<any>("SELECT id FROM students WHERE name='College Chooser'").id;
  assert.equal((await call(desk3, 'PATCH', `/api/students/${id}`, { feeQuoted: 180000 })).status, 200);
  assert.equal((await call(desk3, 'POST', `/api/students/${id}/payments`, { amount: -5, kind: 'Seat booking', mode: 'UPI' })).status, 400);
  const paid = await call(desk3, 'POST', `/api/students/${id}/payments`, { amount: 25000, kind: 'Seat booking', mode: 'UPI', note: 'UTR 4471' });
  assert.equal(paid.status, 200);
  assert.match(lastAudit().detail, /Seat booking · ₹25,000 · UPI/);
  const fees = (await call(desk3, 'GET', `/api/students/${id}`)).json.fees;
  assert.deepEqual([fees.quoted, fees.received, fees.payments.length, fees.canVoid], [180000, 25000, 1, false]);
  assert.equal((await call(desk3, 'POST', `/api/payments/${paid.json.id}/void`, { reason: 'Typed twice' })).status, 403);
  const before = (await call(desk1, 'GET', '/api/team')).json.figures.fees;
  assert.equal((await call(desk1, 'POST', `/api/payments/${paid.json.id}/void`, { reason: 'Typed twice' })).status, 200);
  assert.equal((await call(desk1, 'GET', '/api/team')).json.figures.fees, before - 25000);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE id=?', paid.json.id).n, 1, 'a voided payment stays on file');
});

test('closing a student as lost keeps the reason and takes them out of the working lists', async () => {
  const id = db.get<any>("SELECT id FROM students WHERE name='College Chooser'").id;
  assert.equal((await call(desk3, 'PATCH', `/api/students/${id}`, { nextStep: 'Call back', nextDueAt: Date.now() - 1000 })).status, 200);
  const inToday = async () => { const t = (await call(desk3, 'GET', '/api/today')).json; return [...t.waiting, ...t.due, ...t.fresh].some((r: any) => r.id === id); };
  assert.equal(await inToday(), true);
  assert.equal((await call(desk3, 'PATCH', `/api/students/${id}`, { lost: { reason: 'Fees too high', note: 'Asked about a loan' } })).status, 200);
  assert.match(lastAudit().detail, /Fees too high · was at New/);
  assert.equal(await inToday(), false);
  assert.ok((await call(desk3, 'GET', '/api/pipeline')).json.lanes.every((l: any) => l.rows.every((r: any) => r.id !== id)));
  assert.deepEqual((await call(desk3, 'GET', '/api/students?stage=Lost&q=College')).json.rows.map((r: any) => r.id), [id]);
  assert.equal((await call(desk3, 'GET', `/api/students/${id}`)).json.student.lostReason, 'Fees too high');
  assert.equal((await call(desk3, 'PATCH', `/api/students/${id}`, { reopen: true })).status, 200);
  assert.equal((await call(desk3, 'GET', `/api/students/${id}`)).json.student.lostAt, null);
});

test('the booking page offers times only, books a free counsellor, and gives nothing back', async () => {
  const open = await call(null, 'GET', '/public/book/options', undefined, { ip: HOME });
  assert.equal(open.status, 200);
  assert.ok(open.json.days.length >= 1 && open.json.colleges.length >= 6);
  assert.ok(!/u_c\d|stu_|Vikram|Anita/.test(open.text), 'no counsellor and no student is named');
  const startAt = open.json.days.at(-1).slots[0];
  const form = { name: 'Booking Visitor', phone: '5550088001', course: 'MBA', college: 'Thar School of Business', kind: 'visit', startAt };
  assert.equal((await call(null, 'POST', '/public/book', form, { ip: HOME })).status, 400, 'consent is required');
  assert.equal((await call(null, 'POST', '/public/book', { ...form, consent: true, startAt: startAt + 7 * 60_000 }, { ip: HOME })).status, 409, 'only an offered time can be booked');
  const done = await call(null, 'POST', '/public/book', { ...form, consent: true }, { ip: HOME });
  assert.equal(done.status, 200);
  assert.deepEqual(Object.keys(done.json).sort(), ['kind', 'ok', 'startAt']);
  const s = db.get<any>("SELECT * FROM students WHERE name='Booking Visitor'");
  assert.deepEqual([s.source, s.college, !!s.owner_id], ['Booking page', 'Thar School of Business', true]);
  const apt = db.get<any>('SELECT * FROM appointments WHERE student_id=?', s.id);
  assert.deepEqual([apt.kind, apt.start_at, apt.owner_id], ['visit', startAt, s.owner_id]);
  const clash = db.get<any>("SELECT COUNT(*) n FROM appointments WHERE owner_id=? AND id<>? AND status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", apt.owner_id, apt.id, startAt + 30 * 60_000, startAt).n;
  assert.equal(clash, 0, 'the counsellor was free');
});

test('a manager can hand a student to a named counsellor; anyone else is refused', async () => {
  const s = db.get<any>("SELECT id FROM students WHERE owner_id='u_c1' ORDER BY id DESC LIMIT 1");
  const other = db.get<any>("SELECT id, name FROM users WHERE role='counsellor' AND id<>'u_c1' AND status='active' ORDER BY id LIMIT 1");
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: 'u_manager' })).status, 400, 'a manager does not own students');
  assert.equal((await call(desk3, 'POST', '/api/assign', { studentId: s.id, userId: other.id })).status, 403, 'a counsellor cannot assign');
  const people = (await call(desk1, 'GET', '/api/students')).json.assignees;
  assert.ok(people.some((p: any) => p.id === other.id) && people.every((p: any) => p.id !== 'u_manager'));
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: other.id })).json.assigned, 1);
  assert.equal(db.get<any>('SELECT owner_id FROM students WHERE id=?', s.id).owner_id, other.id);
  assert.match(lastAudit().detail, new RegExp(`Reassigned to ${other.name}`));
  assert.equal((await call(desk3, 'GET', `/api/students/${s.id}`)).status, 403, 'the previous owner can no longer open it');
});

test('walk-ins: whoever meets the visitor registers them; the list is today only, in scope, and never shows a number', async () => {
  const known = db.get<any>('SELECT course FROM students WHERE course IS NOT NULL LIMIT 1').course;
  const visitor = (course: string, phone: string) => call(desk3, 'POST', '/api/students', { name: 'Walk In Visitor', phone, course, source: 'Walk-in', consent: true, channels: ['call'] });
  const a = await visitor(known.toLowerCase(), '5550012345');
  const b = await visitor('Hotel  Management', '5550012346');
  assert.equal(db.get<any>('SELECT course FROM students WHERE id=?', a.json.id).course, known, 'a typed course keeps the spelling on file');
  assert.equal(db.get<any>('SELECT course, owner_id FROM students WHERE id=?', b.json.id).course, 'Hotel Management');
  assert.equal(db.get<any>('SELECT owner_id FROM students WHERE id=?', b.json.id).owner_id, 'u_c1', 'the counsellor who met the visitor owns the enquiry');
  const today = await call(desk3, 'GET', '/api/walkins/today');
  assert.equal(today.status, 200);
  assert.deepEqual(today.json.rows.slice(0, 2).map((r: any) => r.course), ['Hotel Management', known]);
  assert.ok(today.json.courses.includes('Hotel Management'));
  assert.ok(!/\d{3}/.test(today.json.rows.map((r: any) => JSON.stringify({ ...r, at: 0, id: '', studentId: '' })).join('')), 'no number, masked or not, leaves the server');
  const theirs = new Set(db.all<any>("SELECT id FROM students WHERE owner_id='u_c1'").map((r: any) => r.id));
  assert.ok(today.json.rows.every((r: any) => !r.studentId || theirs.has(r.studentId)) && today.json.expected.every((e: any) => theirs.has(e.studentId)), 'a counsellor sees only their own students here');
  assert.ok((await call(desk1, 'GET', '/api/walkins/today')).json.rows.length >= today.json.rows.length, 'a manager sees the whole office');

  // A wrong entry can be corrected the same day; an older record cannot be changed from here.
  const visit = today.json.rows[0];
  assert.deepEqual([visit.editable, visit.fresh], [true, true]);
  const fix = await call(desk3, 'PATCH', `/api/walkins/visits/${visit.id}`, { name: 'Walk In Visitor Jr', college: 'Thar School of Business', phone: '5550012399', purpose: 'Asked about the hostel' });
  assert.deepEqual(fix.json.changed, ['reason', 'name', 'college', 'mobile number']);
  assert.match(lastAudit().detail, /Corrected the reason, name, college, mobile number/);
  assert.ok(!lastAudit().detail.includes('5550012399'), 'the log names the field, not the number');
  assert.equal((await call(desk3, 'PATCH', `/api/walkins/visits/${visit.id}`, { phone: '5550012345' })).status, 409, 'a number that belongs to someone else is refused');
  assert.equal((await call(desk1, 'PATCH', `/api/walkins/visits/${visit.id}`, { purpose: 'Someone else' })).status, 404, 'only the person who entered a visit corrects it');
  const { unseal } = await import('../server/crypto.ts');
  const mine = db.get<any>("SELECT id, phone_enc FROM students WHERE owner_id='u_c1' AND source<>'Walk-in' AND phone_enc IS NOT NULL AND lost_at IS NULL LIMIT 1");
  await call(desk3, 'POST', '/api/students', { name: 'Someone Else', phone: unseal(mine.phone_enc), source: 'Walk-in', consent: true, purpose: 'Came back' });
  const again = (await call(desk3, 'GET', '/api/walkins/today')).json.rows[0];
  assert.deepEqual([again.editable, again.fresh, again.studentId], [true, false, mine.id]);
  assert.equal((await call(desk3, 'PATCH', `/api/walkins/visits/${again.id}`, { name: 'Renamed At Reception' })).status, 409, 'a record that existed before today is not renamed from here');
  assert.equal((await call(desk3, 'PATCH', `/api/walkins/visits/${again.id}`, { purpose: 'Came back for the form. Call father on 98765 43210' })).status, 200);
  const kept = (await call(desk3, 'GET', '/api/walkins/today')).text;
  assert.ok(!kept.includes('43210') && kept.includes('Call father on'), 'a number typed into the reason is masked');
  assert.equal((await call(desk3, 'PATCH', `/api/walkins/visits/${visit.id}`, { name: '98765 43210' })).status, 400, 'a number is not accepted as a name');

  // A visitor who is another counsellor's student: the visit goes on their timeline, and nothing about them comes back.
  const other = db.get<any>("SELECT id, name, phone_enc FROM students WHERE owner_id='u_c2' AND phone_enc IS NOT NULL AND lost_at IS NULL LIMIT 1");
  const stream = await listen('/api/events', await sign(desk3, 'GET', '/api/events'));
  await soon();
  const blind = await call(desk3, 'POST', '/api/students', { name: 'Typed Name', phone: unseal(other.phone_enc), source: 'Walk-in', consent: true, purpose: 'Asked for Rahul' });
  assert.deepEqual(blind.json, { ok: true, existing: true });
  await soon();
  stream.stop();
  assert.ok(!stream.text.includes(other.id), 'the live update for that record is not sent to someone who cannot open it');
  assert.equal(db.get<any>("SELECT body FROM interactions WHERE student_id=? AND channel='walkin' ORDER BY at DESC, rowid DESC LIMIT 1", other.id).body, 'Walked in. Met by Vikram Singh.');
  const listed = await call(desk3, 'GET', '/api/walkins/today');
  const row = listed.json.rows.find((r: any) => r.name === null);
  assert.deepEqual([row.name, row.studentId, row.course, row.ownerName, row.editable], [null, null, null, null, false]);
  assert.ok(!listed.text.includes('Rahul Bose'), 'nor who owns it');
  assert.ok(!listed.text.includes(other.id) && !listed.text.includes(other.name), 'neither the id nor the name on that record is sent');

  // A visitor with a booked campus visit is checked in with one click, by someone who can see that student.
  const who = db.get<any>("SELECT id, owner_id FROM students WHERE owner_id='u_c1' AND lost_at IS NULL AND stage='Counselled' AND id NOT IN (SELECT student_id FROM interactions WHERE channel='walkin' AND at>?) LIMIT 1", Date.now() - 86_400_000);
  const at = new Date(); at.setHours(23, 0, 0, 0);
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_test_visit',?,?,'visit',?,30,'booked')", who.id, who.owner_id, at.getTime());
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_other_visit',?,'u_c2','visit',?,30,'booked')", other.id, at.getTime());
  const due = (await call(desk3, 'GET', '/api/walkins/today')).json.expected;
  assert.equal(due.find((e: any) => e.id === 'apt_test_visit').arrived, false);
  assert.ok(!due.some((e: any) => e.id === 'apt_other_visit'));
  assert.equal((await call(desk3, 'POST', '/api/walkins/arrive/apt_other_visit', {})).status, 404);
  assert.equal((await call(desk3, 'POST', '/api/walkins/arrive/apt_test_visit', {})).status, 200);
  assert.equal((await call(desk3, 'GET', '/api/walkins/today')).json.expected.find((e: any) => e.id === 'apt_test_visit').arrived, true);
  assert.equal(db.get<any>("SELECT body FROM interactions WHERE student_id=? AND channel='walkin' ORDER BY at DESC, rowid DESC LIMIT 1", who.id).body, 'Arrived for the booked campus visit');
  db.run("DELETE FROM appointments WHERE id='apt_other_visit'");
});

test('a number or an address typed into a search, a name or a subject line is masked before it is stored', async () => {
  const { redact } = await import('../server/crypto.ts');
  for (const t of ['98765 43210', '98765.43210', '(98765) 43210', '+91-98765-43210', '9 8 7 6 5 4 3 2 1 0', '९८७६५४३२१०']) {
    assert.ok(!/\p{Nd}{4}/u.test(redact(`call ${t} today`).replace(/\s/g, '')), `"${t}" is masked`);
  }
  assert.ok(!redact('write to asha.rao@mail.example.co.in').includes('asha.rao'));
  assert.equal(redact('Fee is 85000 for 2026, visit on 15/01/2027 at 10:30'), 'Fee is 85000 for 2026, visit on 15/01/2027 at 10:30', 'figures, dates and times stay readable');
  // The access log records that a search was made, not the number that was searched for.
  assert.equal((await call(desk3, 'GET', `/api/students?q=${encodeURIComponent('98765 43210')}`)).status, 200);
  const searched = db.get<any>("SELECT detail FROM audit WHERE action='students.search' ORDER BY seq DESC LIMIT 1");
  assert.ok(/results/.test(searched.detail) && !/\d{4}/.test(searched.detail.replace(/\s/g, '')), searched.detail);
  // A webhook whose "name" is a phone number and whose subject carries one: neither is kept in clear.
  const mail = { from: '5557770001 <asker@example.com>', subject: 'Call me on 55577 70002', text: 'Please call.', 'Message-Id': 'mail-redact-1' };
  const sent = await fetch(`${base}/gateway/in/email`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gateway-key': 'test-gateway-key' }, body: JSON.stringify(mail) });
  assert.equal(sent.status, 200);
  const made = db.get<any>("SELECT s.name, i.meta FROM interactions i JOIN students s ON s.id=i.student_id WHERE i.provider_ref='mail-redact-1'");
  assert.ok(!made.name.includes('5557770001') && !made.meta.includes('70002'), `${made.name} ${made.meta}`);
});

test('adding a student whose number belongs to someone else reveals nothing, is logged, and creation is rate-limited', async () => {
  const other = db.get<any>("SELECT id FROM students WHERE owner_id='u_c2' AND phone_enc IS NOT NULL AND lost_at IS NULL LIMIT 1");
  const phone = await phoneOf(other.id);
  const before = db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', other.id).n;
  const r = await call(desk3, 'POST', '/api/students', { name: 'Looks New', phone, source: 'Walk-in', purpose: 'Probe', consent: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true, existing: true }, 'no id, no name, no owner');
  assert.ok(!r.text.includes(other.id));
  const logged = lastAudit();
  assert.deepEqual([logged.action, logged.target_id, logged.actor_id], ['student.match', other.id, 'u_c1']);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', other.id).n, before + 1, 'the visit is marked on their timeline');
  assert.equal(db.get<any>("SELECT body FROM interactions WHERE student_id=? ORDER BY at DESC, rowid DESC LIMIT 1", other.id).body, 'Walked in. Met by Vikram Singh.', 'in fixed words: none of the text typed by someone who cannot open the record is stored on it');
  const plain = await call(desk3, 'POST', '/api/students', { name: 'Looks New', phone, consent: true });
  assert.deepEqual(plain.json, { ok: true, existing: true });
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', other.id).n, before + 1, 'and an entry that is not a walk-in writes nothing at all');
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM students WHERE name='Looks New'").n, 0);
  // Records can be added, but not without limit: 30 in ten minutes, then it is told to slow down.
  let allowed = 0;
  let last = 0;
  for (let i = 0; i < 31 && last !== 429; i++) {
    last = (await call(desk3, 'POST', '/api/students', { name: 'Looks New', phone, consent: true })).status;
    if (last === 200) allowed++;
  }
  assert.equal(last, 429);
  assert.ok(allowed >= 20 && allowed <= 30, `${allowed} allowed before the limit`);
});

test('edits, notes, visits and bookings each leave a row, reading the log is logged, and the calendar names only students still in view', async () => {
  const s = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c1' AND lost_at IS NULL AND stage='New' LIMIT 1");
  const rowsFor = (action: string) => db.get<any>('SELECT COUNT(*) n FROM audit WHERE action=? AND target_id=?', action, s.id).n;
  assert.equal((await call(desk1, 'PATCH', `/api/students/${s.id}`, { city: 'Jodhpur', nextStep: 'Send the brochure' })).status, 200);
  const edit = lastAudit();
  assert.deepEqual([edit.action, edit.target_id, edit.detail], ['student.edit', s.id, 'Changed: next step, city']);
  assert.equal((await call(desk1, 'PATCH', `/api/students/${s.id}`, { city: 'Jodhpur' })).status, 200);
  assert.equal(rowsFor('student.edit'), 1, 'saving the same value again is not a change');
  assert.equal((await call(desk1, 'POST', `/api/students/${s.id}/note`, { body: 'Parent prefers evening calls.' })).status, 200);
  assert.equal((await call(desk1, 'POST', `/api/students/${s.id}/visit`, { purpose: 'Campus tour' })).status, 200);
  const at = new Date(); at.setDate(at.getDate() + 3); at.setHours(6, 15, 0, 0);
  const booked = await call(desk1, 'POST', '/api/appointments', { studentId: s.id, kind: 'call', startAt: at.getTime(), minutes: 15 });
  assert.equal(booked.status, 200);
  assert.equal((await call(desk1, 'PATCH', `/api/appointments/${booked.json.id}`, { startAt: at.getTime() + 3_600_000 })).status, 200);
  assert.equal((await call(desk1, 'PATCH', `/api/appointments/${booked.json.id}`, { status: 'cancelled' })).status, 200);
  for (const a of ['note.add', 'visit.log', 'appointment.book', 'appointment.change', 'appointment.cancel']) assert.equal(rowsFor(a), 1, a);
  assert.equal((await call(desk1, 'GET', '/api/audit')).status, 200);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='audit.view' AND actor_id='u_manager'").n, 1);
  // A session left on a counsellor's calendar for a student who now belongs to someone else does not name that student.
  const theirs = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c2' AND lost_at IS NULL LIMIT 1");
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_stale',?,'u_c1','call',?,15,'booked')", theirs.id, at.getTime() + 7_200_000);
  const cal = await call(desk3, 'GET', `/api/calendar?from=${at.getTime() - 86_400_000}`);
  assert.equal(cal.status, 200);
  assert.ok(!cal.text.includes(theirs.id) && !cal.json.rows.some((r: any) => r.id === 'apt_stale'));
  db.run("DELETE FROM appointments WHERE id='apt_stale'");
});

test('a website chat that gives a number already on file opens its own enquiry and hears only its own replies', async () => {
  const start = (name: string) => fetch(`${base}/public/chat/start`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-ip': '198.51.100.7' }, body: JSON.stringify({ name, phone: '5551112222', text: 'What did you tell me last time?', consent: true, contactOk: true }) });
  const victim = db.get<any>("SELECT * FROM students WHERE name='Web Visitor'");
  const before = db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', victim.id).n;
  const res = await start('Web Impostor');
  assert.equal(res.status, 200);
  const { token } = (await res.json()) as { token: string };
  const mine = db.get<any>("SELECT * FROM students WHERE name='Web Impostor'");
  assert.notEqual(mine.id, victim.id);
  assert.equal(mine.phone_idx, null, 'kept out of the look-up index, so the number still finds the original');
  assert.equal(mine.phone_mask, victim.phone_mask);
  assert.equal(mine.consent_channels, '["chat"]', 'a stranger cannot grant consent for a number that is not theirs');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=?', victim.id).n, before, 'nothing is written on the existing record');
  assert.ok(db.get<any>("SELECT 1 FROM interactions WHERE student_id=? AND channel='system' AND body LIKE '%already on file%'", mine.id));
  // A counsellor's reply to the original student never reaches the newcomer's stream; a reply to the newcomer does.
  const stream = await listen(`/public/chat/stream?token=${encodeURIComponent(token)}`);
  assert.equal(stream.status, 200);
  db.run("UPDATE students SET consent_channels='[\"chat\"]' WHERE id=?", victim.id);
  assert.equal((await call(desk1, 'POST', `/api/students/${victim.id}/send`, { channel: 'chat', body: 'Your fee waiver is approved.' })).status, 200);
  assert.equal((await call(desk1, 'POST', `/api/students/${mine.id}/send`, { channel: 'chat', body: 'Hello, how can we help?' })).status, 200);
  await soon();
  assert.ok(stream.text.includes('how can we help') && !stream.text.includes('fee waiver'), stream.text);
  // One chat may hold three streams open, not more.
  const more = [await listen(`/public/chat/stream?token=${encodeURIComponent(token)}`), await listen(`/public/chat/stream?token=${encodeURIComponent(token)}`)];
  assert.deepEqual(more.map((m) => m.status), [200, 200]);
  assert.equal((await listen(`/public/chat/stream?token=${encodeURIComponent(token)}`)).status, 429);
  for (const s of [stream, ...more]) s.stop();
});

test('the gateway reads form-encoded webhooks, answers the WhatsApp verification, and drops a repeated message', async () => {
  const form = new URLSearchParams({ MessageSid: 'SM-form-1', From: '+915553334444', Body: 'Please call me back' });
  const post = () => fetch(`${base}/gateway/in/sms`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-gateway-key': 'test-gateway-key' }, body: form.toString() });
  const first = await post();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { received: 1 });
  const lead = db.get<any>("SELECT s.id, s.phone_mask FROM interactions i JOIN students s ON s.id=i.student_id WHERE i.provider_ref='SM-form-1'");
  assert.equal(lead.phone_mask, '55••• ••444');
  // The provider did not see our answer and sends the same message again: it is acknowledged and not written twice.
  assert.deepEqual(await (await post()).json(), { received: 0 });
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM interactions WHERE provider_ref='SM-form-1'").n, 1);
  // Form bodies are read on the gateway only.
  assert.equal((await fetch(`${base}/public/chat/start`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=A' })).status, 400);
  const verify = (t: string) => fetch(`${base}/gateway/in/whatsapp?hub.mode=subscribe&hub.verify_token=${t}&hub.challenge=1158201444`);
  const ok = await verify('verify-me');
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '1158201444');
  assert.equal((await verify('guess')).status, 403);
});

test('erasing a student also empties the copies of messages sent to them', async () => {
  const s = db.get<any>("SELECT id FROM students WHERE owner_id='u_c3' AND phone_enc IS NOT NULL AND lost_at IS NULL LIMIT 1");
  db.run("UPDATE students SET consent_channels='[\"whatsapp\"]' WHERE id=?", s.id);
  assert.equal((await call(desk1, 'POST', `/api/students/${s.id}/send`, { channel: 'whatsapp', body: 'Your offer letter is attached.' })).status, 200);
  const copies = () => db.all<any>('SELECT o.payload FROM outbox o JOIN interactions i ON i.id=o.interaction_id WHERE i.student_id=?', s.id);
  assert.ok(copies().some((c) => c.payload.includes('offer letter')));
  assert.equal((await call(desk1, 'POST', `/api/students/${s.id}/erase`, { reason: 'Asked by the student in writing' })).status, 200);
  assert.ok(copies().length > 0 && copies().every((c) => c.payload === '{}'));
  assert.equal(db.get<any>('SELECT name, phone_enc FROM students WHERE id=?', s.id).phone_enc, null);
});

test('the access log chain is keyed: an entry cannot be re-hashed without the audit key', async () => {
  const r = db.get<any>('SELECT * FROM audit ORDER BY seq DESC LIMIT 1');
  const body = r.prev_hash + '\n' + JSON.stringify([r.at, r.actor_id, r.actor_name, r.role, r.device_id, r.device_label, r.ip, r.network, r.action, r.target_type, r.target_id, r.target_name, r.detail, r.result]);
  assert.equal(r.hash, createHmac('sha256', cfg.config.auditKey).update(body).digest('hex'));
  assert.notEqual(r.hash, createHash('sha256').update(body).digest('hex'), 'a plain hash anyone could recompute is not accepted');
  assert.equal(auditLog.verifyChain().ok, true);
});

test('a team lead oversees their team and the people above them, no one else', async () => {
  const net = await import('../server/net.ts');
  for (const wide of ['0.0.0.0/0', '10.0.0.0/8', '::/0', '2001:db8::/32']) assert.equal(net.tooWide(wide), true, wide);
  db.run("INSERT INTO networks(cidr,label,added_by,added_at) VALUES('172.20.0.0/16','Annexe','u_manager',?)", Date.now());
  net.forgetCidrs();
  assert.equal((await call(desk3, 'POST', '/api/admin/networks/remove', { cidr: '172.20.0.0/16' })).status, 403);
  assert.equal((await call(desk1, 'POST', '/api/admin/networks/remove', { cidr: '172.20.0.0/16' })).status, 200);
  assert.equal((await call(desk1, 'POST', '/api/admin/networks/remove', { cidr: '172.20.0.0/16' })).status, 200, 'a second click finds it already gone and is answered calmly');

  const log = await call(lead, 'GET', '/api/audit?days=1&action=network');
  assert.equal(log.status, 200);
  assert.ok(log.json.rows.some((r: any) => r.role === 'manager' && r.action === 'network.remove'), 'a manager\'s changes are visible to a lead');
  // Someone in another team: the lead sees neither their rows nor their alert, and cannot resume them.
  db.run("INSERT INTO users(id,name,email,role,team,pass_hash,status,created_at) VALUES('u_south','South Counsellor','south@educrm.test','counsellor','South','x','paused',?)", Date.now());
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES('al_south','bulk_view','u_south','Paused','Opened many records',?)", Date.now());
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES('al_north','bulk_view','u_c5','Paused','Opened many records',?)", Date.now());
  const seen = (await call(lead, 'GET', '/api/audit')).json;
  const alerts = seen.alerts.map((a: any) => a.id);
  assert.ok(alerts.includes('al_north') && !alerts.includes('al_south'), alerts.join());
  assert.ok(!seen.people.some((p: any) => p.id === 'u_south'));
  assert.equal((await call(lead, 'POST', '/api/alerts/al_south/resolve', { resume: true })).status, 404);
  assert.equal(db.get<any>("SELECT status FROM users WHERE id='u_south'").status, 'paused');
  assert.equal((await call(lead, 'POST', '/api/alerts/al_north/resolve', {})).status, 200);
  assert.equal((await call(desk1, 'POST', '/api/alerts/al_south/resolve', {})).status, 200, 'a manager reviews any team');
  // A walk-in for a number that belongs to another team tells the lead nothing, in the answer or in the log.
  const far = db.get<any>("SELECT id, name, owner_id FROM students WHERE owner_id='u_c2' AND phone_enc IS NOT NULL AND lost_at IS NULL ORDER BY id DESC LIMIT 1");
  db.run("UPDATE students SET owner_id='u_south' WHERE id=?", far.id);
  assert.deepEqual((await call(lead, 'POST', '/api/students', { name: 'Typed', phone: await phoneOf(far.id), source: 'Walk-in', consent: true })).json, { ok: true, existing: true });
  const probe = await call(lead, 'GET', '/api/audit?days=1&action=student.match');
  assert.ok(probe.json.rows.length > 0 && !probe.text.includes(far.id) && !probe.text.includes(far.name), 'the log does not name a student outside the team');
  assert.ok((await call(desk1, 'GET', '/api/audit?days=1&action=student.match')).text.includes(far.id), 'a manager still sees which record it was');
  db.run('UPDATE students SET owner_id=? WHERE id=?', far.owner_id, far.id);
  db.run("DELETE FROM users WHERE id='u_south'");
});

test('a failed enrolment adds nothing: no network, no device, and the code is not spent', async () => {
  // Only a code made at the server adds the network it is used from (the first device, or the reviewer code in the demo).
  const code = 'BRANCH77';
  db.run('INSERT INTO enrol_codes(code_hash,label,created_by,created_at,expires_at,uses_left,adds_network) VALUES(?,?,?,?,?,1,1)', (await import('../server/crypto.ts')).sha256(code), 'Branch desk', 'u_manager', Date.now(), Date.now() + 3_600_000);
  const from = '203.0.113.77';
  const state = () => [db.get<any>('SELECT COUNT(*) n FROM networks').n, db.get<any>('SELECT COUNT(*) n FROM devices').n, db.get<any>("SELECT uses_left FROM enrol_codes WHERE label='Branch desk'").uses_left];
  const before = state();
  const fresh = await newDevice();
  for (const publicKey of [undefined, { kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA' }, { ...fresh.jwk, d: 'private-part' }]) {
    const r = await call(null, 'POST', '/api/gate/enrol', { code, label: 'Branch desk', publicKey }, { ip: from });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_key']);
  }
  assert.deepEqual(state(), before);
  const ok = await call(null, 'POST', '/api/gate/enrol', { code, label: 'Branch desk', publicKey: fresh.jwk }, { ip: from });
  assert.equal(ok.status, 200);
  assert.deepEqual(state(), [before[0] + 1, before[1] + 1, 0]);
  assert.equal((await call(null, 'POST', '/api/gate/enrol', { code, label: 'Again', publicKey: (await newDevice()).jwk }, { ip: '203.0.113.78' })).status, 403, 'a one-time code works once');
  db.run('DELETE FROM networks WHERE cidr LIKE ?', `${from}%`);
  (await import('../server/net.ts')).forgetCidrs();
});

test('a signed request must carry a real millisecond timestamp', async () => {
  // Signed correctly by a registered device, but the timestamp is not a time: such a request would otherwise never expire.
  for (const ts of ['x', '', '1e3', `${Date.now()}0`, ` ${Date.now()}`]) {
    const r = await fetch(`${base}/api/me`, { headers: await sign(desk1, 'GET', '/api/me', '', { ts }) });
    assert.equal(r.status, 403, `timestamp "${ts}"`);
  }
  assert.equal((await call(desk1, 'GET', '/api/me')).status, 200);
});

test('colleges: nothing is built in; any role adds one by typing it, and a manager can add them ahead of time', async () => {
  const cat = await import('../server/catalog.ts');
  assert.deepEqual(cat.offeredColleges(), []);
  const onFile = new Set(db.all<any>('SELECT college v FROM students WHERE college IS NOT NULL UNION SELECT college_advised v FROM students WHERE college_advised IS NOT NULL').map((r: any) => r.v.toLowerCase()));
  cat.forgetCatalog();
  assert.ok(cat.collegeList().every((c: string) => onFile.has(c.toLowerCase())), 'the list is only what is on a record');
  assert.equal((await call(desk3, 'POST', '/api/admin/colleges', { name: 'Malwa Institute of Management' })).status, 403);
  const add = await call(desk1, 'POST', '/api/admin/colleges', { name: '  Malwa  Institute of Management ' });
  assert.equal(add.status, 200);
  assert.ok(add.json.colleges.includes('Malwa Institute of Management'));
  assert.match(lastAudit().detail, /College added to the list: Malwa Institute of Management/);
  assert.equal((await call(desk1, 'POST', '/api/admin/colleges', { name: 'malwa institute of management' })).status, 409);
  assert.ok((await call(desk3, 'GET', '/api/students')).json.colleges.includes('Malwa Institute of Management'), 'a counsellor can now pick it');
  // Someone types a college that is on no list: it is kept, and offered to everyone after that.
  const typed = await call(lead, 'POST', '/api/students', { name: 'College Typer', phone: '5559913377', college: 'Konkan Coast College', source: 'Walk-in', consent: true });
  assert.equal(typed.status, 200, typed.text);
  assert.ok((await call(desk1, 'GET', '/api/students')).json.colleges.includes('Konkan Coast College'));
  assert.equal((await call(desk1, 'POST', '/api/admin/colleges', { name: 'Malwa Institute of Management', remove: true })).status, 200);
  assert.ok(!(await call(desk1, 'GET', '/api/students')).json.colleges.includes('Malwa Institute of Management'));
});

test('the overview gives each role counts in its own scope, and nothing that names a student', async () => {
  const mineOnly = await call(desk3, 'GET', '/api/overview');
  const team = await call(lead, 'GET', '/api/overview');
  const office = await call(desk1, 'GET', '/api/overview');
  assert.deepEqual([mineOnly.status, team.status, office.status], [200, 200, 200]);
  const total = (o: any) => o.json.stages.reduce((n: number, s: any) => n + s.n, 0);
  assert.equal(total(mineOnly), db.get<any>("SELECT COUNT(*) n FROM students WHERE owner_id='u_c1' AND lost_at IS NULL").n);
  assert.equal(total(office), db.get<any>('SELECT COUNT(*) n FROM students WHERE lost_at IS NULL').n);
  assert.ok(total(mineOnly) < total(team) && total(team) <= total(office));
  assert.deepEqual(office.json.stages.map((s: any) => s.stage), ['New', 'Contacted', 'Counselled', 'Applied', 'Offer', 'Enrolled']);
  assert.equal(office.json.days.length, 14);
  assert.equal(office.json.channels.length, 7);
  assert.equal(mineOnly.json.people, undefined);
  assert.equal(mineOnly.json.security, undefined);
  assert.ok(team.json.people.length > 0 && team.json.people.length <= office.json.people.length);
  assert.equal(team.json.security.devices, null);
  assert.ok(office.json.security.devices >= 2);
  assert.ok(office.json.security.blocked >= team.json.security.blocked);
  const name = db.get<any>("SELECT name FROM students WHERE owner_id='u_c1' LIMIT 1").name;
  assert.ok(!mineOnly.text.includes(name) && !/5\d{9}/.test(office.text.replace(/"day":\d+/g, '')), 'counts only');
});

test('a request line that cannot be parsed gets a 400 and the server keeps serving', async () => {
  const { request } = await import('node:http');
  const send = (path: string) => new Promise<number>((resolve, reject) => {
    const port = (server.address() as import('node:net').AddressInfo).port;
    request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode || 0); }).on('error', reject).end();
  });
  assert.equal(await send('//['), 400);
  assert.equal(await send('/api/students/%E0%A4%A'), 400, 'so does a broken escape in the path');
  assert.equal((await fetch(`${base}/public/time`)).status, 200);
});

test('bulk viewing pauses the account and alerts the managers', async () => {
  const ids = db.all<any>("SELECT id FROM students WHERE owner_id='u_c1' ORDER BY id").map((r) => r.id);
  assert.ok(ids.length > 45, 'enough students to trip the rule');
  let paused = 0;
  for (const id of ids) {
    const r = await call(desk3, 'GET', `/api/students/${id}`);
    if (r.status === 423) { paused = 1; break; }
    assert.equal(r.status, 200);
  }
  assert.equal(paused, 1);
  const opened = db.get<any>("SELECT COUNT(DISTINCT target_id) n FROM audit WHERE actor_id='u_c1' AND action='student.view' AND result='allowed'").n;
  assert.equal(opened, 40);
  assert.equal((await call(desk3, 'GET', '/api/me')).status, 401, 'the session is gone');
  assert.equal((await signIn(desk3, 'counsellor@educrm.test')).status, 423);
  const team = await call(desk1, 'GET', '/api/team');
  const alert = team.json.alerts.find((a: any) => a.userId === 'u_c1');
  assert.ok(alert);
  assert.equal((await call(desk1, 'POST', `/api/alerts/${alert.id}/resolve`, { resume: true })).status, 200);
  assert.equal((await signIn(desk3, 'counsellor@educrm.test')).status, 200);
});

test('a revoked device is locked out at once', async () => {
  assert.equal((await call(desk1, 'POST', `/api/admin/devices/${desk3.id}/revoke`, {})).status, 200);
  const r = await call(desk3, 'GET', '/api/me');
  assert.equal(r.status, 403);
  assert.equal(r.json.device, false);
});

test('a live stream ends cleanly when its user is dropped or its device is revoked, and later broadcasts do not fail', async () => {
  const sse = await import('../server/sse.ts');
  const d = await deskFor('sneha@educrm.test', 'Desk 05');
  const a = await listen('/api/events', await sign(d, 'GET', '/api/events'));
  assert.equal(a.status, 200);
  await soon();
  sse.dropUser('u_c3');
  assert.doesNotThrow(() => sse.publish('alert', {}), 'the dropped stream is no longer written to');
  assert.equal(await within(a.ended), true);
  assert.equal(a.closed, true);
  // Revoking a device ends the stream it holds open, as well as its sessions.
  const b = await listen('/api/events', await sign(d, 'GET', '/api/events'));
  assert.equal(b.status, 200);
  await soon();
  assert.equal((await call(desk1, 'POST', `/api/admin/devices/${d.id}/revoke`, {})).status, 200);
  assert.equal(await within(b.ended), true);
  assert.doesNotThrow(() => sse.publish('queue', {}));
  assert.equal((await call(desk1, 'GET', '/api/me')).status, 200);
});

test('demo mode is opt-in: without it there are no sample accounts, no reviewer code, and the first start creates one manager', async () => {
  const fresh = mkdtempSync(join(tmpdir(), 'educrm-real-'));
  // No demo flag and nobody to sign in: the server says what it needs and stops.
  const refused = await boot(fresh, 8111, {});
  assert.equal(refused.code, 1);
  assert.match(refused.out, /EDUCRM_MANAGER_EMAIL/);
  // With the manager's address it creates exactly one account and one one-time device code, printed once.
  const real = await boot(fresh, 8111, { EDUCRM_MANAGER_EMAIL: 'Head@Office.Example' });
  try {
    assert.equal(real.code, null, real.out);
    assert.match(real.out, /Manager sign-in:\s+head@office\.example/);
    const password = real.out.match(/Temporary password: (\S+)/)![1];
    const code = real.out.match(/Device code:\s+(\S+)/)![1];
    const gate = await (await fetch('http://127.0.0.1:8111/api/gate')).json() as any;
    assert.equal(gate.demo, undefined, 'the sign-in screens are told no code and no password');
    const d = new DatabaseSync(join(fresh, 'educrm.db'), { readOnly: true });
    assert.deepEqual(d.prepare('SELECT email, role, status FROM users').all().map((u: any) => ({ ...u })), [{ email: 'head@office.example', role: 'manager', status: 'active' }]);
    assert.equal((d.prepare('SELECT COUNT(*) n FROM students').get() as any).n, 0);
    assert.deepEqual({ ...(d.prepare('SELECT uses_left, adds_network FROM enrol_codes').get() as any) }, { uses_left: 1, adds_network: 1 });
    const stored = JSON.stringify([d.prepare('SELECT * FROM users').all(), d.prepare('SELECT * FROM enrol_codes').all(), d.prepare('SELECT * FROM audit').all()]);
    assert.ok(!stored.includes(password) && !stored.includes(code), 'only hashes are kept');
    d.close();
    const wrong = await fetch('http://127.0.0.1:8111/api/gate/enrol', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'OFFICE-2026', label: 'x', publicKey: desk1.jwk }) });
    assert.equal(wrong.status, 403, 'the reviewer code opens nothing');
  } finally { await real.stop(); }

  // A system that ran as a demo and is then started for real: the sample accounts and the reviewer code stop working.
  const used = mkdtempSync(join(tmpdir(), 'educrm-was-demo-'));
  const demo = await boot(used, 8112, { EDUCRM_DEMO: '1' });
  assert.equal(demo.code, null, demo.out);
  await demo.stop();
  const later = await boot(used, 8112, { EDUCRM_MANAGER_EMAIL: 'head@office.example' });
  try {
    assert.equal(later.code, null, later.out);
    assert.match(later.out, /switched off 7 account\(s\).*removed the reviewer code/);
    const d = new DatabaseSync(join(used, 'educrm.db'), { readOnly: true });
    assert.deepEqual(d.prepare("SELECT email FROM users WHERE status<>'off'").all().map((u: any) => u.email), ['head@office.example']);
    assert.equal((d.prepare('SELECT COUNT(*) n FROM enrol_codes WHERE code_hash=?').get(createHash('sha256').update('OFFICE-2026').digest('hex')) as any).n, 0);
    assert.equal((d.prepare('SELECT COUNT(*) n FROM sessions').get() as any).n, 0);
    d.close();
  } finally { await later.stop(); }
});

test('a manager connects a channel by pasting its keys: stored sealed, never sent back, and it can be disconnected', async () => {
  const before = (await call(desk1, 'GET', '/api/admin/setup')).json.channels.find((c: any) => c.channel === 'sms');
  assert.equal(before.connect.connected, false);
  assert.equal(before.ready, false);
  assert.equal((await call(lead, 'POST', '/api/admin/channels/connect', { channel: 'sms', values: {} })).status, 403, 'only a manager connects channels');
  assert.equal((await call(desk1, 'POST', '/api/admin/channels/connect', { channel: 'sms', values: { sid: 'AC_test' } })).json.error, 'key_required');
  assert.equal((await call(desk1, 'POST', '/api/admin/channels/connect', { channel: 'chat', values: {} })).json.error, 'cannot_connect_channel');
  const secret = 'tok_SECRET_value_9f3k';
  const made = await call(desk1, 'POST', '/api/admin/channels/connect', { channel: 'sms', values: { sid: 'AC_test', token: secret, from: 'EDUCRM' } });
  assert.equal(made.status, 200);
  assert.ok(!JSON.stringify(made.json).includes(secret), 'the reply carries no key');
  const after = await call(desk1, 'GET', '/api/admin/setup');
  const sms = after.json.channels.find((c: any) => c.channel === 'sms');
  assert.equal(sms.connect.connected, true);
  assert.equal(sms.ready, true);
  assert.equal(sms.connect.fields.find((f: any) => f.key === 'token').shown, '••••9f3k');
  assert.ok(!JSON.stringify(after.json).includes(secret), 'setup never returns the key');
  const stored = db.get<any>("SELECT value FROM settings WHERE key='channel_keys'").value;
  assert.ok(!stored.includes(secret) && !stored.includes('AC_test'), 'keys are sealed at rest');
  assert.ok(!JSON.stringify(db.all("SELECT detail FROM audit WHERE action='settings.change'")).includes(secret), 'the access log holds no key');
  assert.equal((await call(desk1, 'POST', '/api/admin/channels/connect', { channel: 'sms', disconnect: true })).status, 200);
  assert.equal((await call(desk1, 'GET', '/api/admin/setup')).json.channels.find((c: any) => c.channel === 'sms').connect.connected, false);
});

test('refused requests cannot flood the access log or write what a stranger typed into it', async () => {
  const denied = () => db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='access.denied' AND detail NOT LIKE 'Role not allowed%'").n;
  const from = '45.118.0.9';
  const start = denied();
  // One address, a different made-up device id each time: still one row a minute.
  for (let i = 0; i < 5; i++) await fetch(`${base}/api/students/stu_987654321${i}`, { headers: { 'x-test-ip': from, 'x-device-id': `dev_${randomUUID()}`, 'x-ts': String(Date.now()), 'x-nonce': randomUUID(), 'x-sig': 'AAAA' } });
  assert.ok(denied() - start <= 1);
  const row = db.get<any>("SELECT detail FROM audit WHERE action='access.denied' AND ip=? ORDER BY seq DESC LIMIT 1", from);
  assert.match(row.detail, /\(GET \/api\/students\/:id\)$/, 'the route is logged, not the path that was sent');
  // Many addresses in one minute: a fixed number of rows, then one line that stands for the rest.
  for (let i = 0; i < 60; i++) await fetch(`${base}/api/me`, { headers: { 'x-test-ip': `45.118.1.${i}` } });
  assert.ok(denied() - start <= 31, `${denied() - start} rows`);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='access.denied' AND detail LIKE '%not listed one by one%'").n, 1);
  assert.equal(auditLog.verifyChain().ok, true);
});

test('HEAD is answered on public pages only, so a monitor can probe without running a logged route', async () => {
  const head = (path: string) => fetch(base + path, { method: 'HEAD', headers: { 'x-test-ip': OFFICE } });
  const time = await head('/public/time');
  assert.equal(time.status, 200);
  assert.equal(await time.text(), '');
  const before = lastAudit().seq;
  assert.equal((await head('/api/gate')).status, 404);
  assert.equal(lastAudit().seq, before, 'a HEAD on an office route writes nothing to the access log');
});

test('keep-awake visits its own health page, and stays off unless it is switched on with a valid address', async () => {
  const { keepAwake, keepAwakeTarget, visit } = await import('../server/keepawake.ts');
  assert.equal(keepAwakeTarget({ RENDER_EXTERNAL_URL: base }), '', 'off without EDUCRM_KEEP_AWAKE=1');
  assert.equal(keepAwakeTarget({ EDUCRM_KEEP_AWAKE: '1' }), '', 'no address, no visits');
  assert.equal(keepAwakeTarget({ EDUCRM_KEEP_AWAKE: '1', RENDER_EXTERNAL_URL: 'not a url' }), '');
  assert.equal(keepAwakeTarget({ EDUCRM_KEEP_AWAKE: '1', EDUCRM_PUBLIC_URL: 'https://x.example/path' }), '', 'an address with a path is refused');
  assert.equal(keepAwakeTarget({ EDUCRM_KEEP_AWAKE: '1', RENDER_EXTERNAL_URL: base + '/' }), base);
  assert.equal(keepAwakeTarget({ EDUCRM_KEEP_AWAKE: '1', EDUCRM_PUBLIC_URL: base, RENDER_EXTERNAL_URL: 'https://other.example' }), base, 'the explicit address wins');
  const before = lastAudit().seq;
  assert.equal(await visit(base), true);
  assert.equal(lastAudit().seq, before, 'a visit writes nothing to the access log');
  assert.equal(await visit('http://127.0.0.1:1', 500), false, 'a dead address is reported, not thrown');
  const lines: string[] = [];
  assert.equal(keepAwake((l) => lines.push(l), { RENDER_EXTERNAL_URL: base }), null);
  assert.equal(lines.length, 0, 'silent when off');
  assert.equal(keepAwake((l) => lines.push(l), { EDUCRM_KEEP_AWAKE: '1' }), null);
  assert.match(lines[0], /no public address/);
  const timer = keepAwake((l) => lines.push(l), { EDUCRM_KEEP_AWAKE: '1', RENDER_EXTERNAL_URL: base });
  assert.ok(timer);
  clearInterval(timer!);
  assert.match(lines[1], /every 4 minutes/);
});
