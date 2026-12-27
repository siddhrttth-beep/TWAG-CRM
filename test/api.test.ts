// End-to-end checks of the two things the case scores highest: the security perimeter and the single channel gateway.
// The server runs in this process against a throwaway database; requests are signed the way the browser signs them.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-test-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';
process.env.EDUCRM_GATEWAY_KEY = 'test-gateway-key';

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
type Opts = { ip?: string; nonce?: string; cookie?: string; unsigned?: boolean };
async function call(d: Device | null, method: string, path: string, body?: unknown, o: Opts = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = { 'x-test-ip': o.ip || OFFICE };
  if (raw) headers['content-type'] = 'application/json';
  if (d && d.id && !o.unsigned) {
    const ts = String(Date.now());
    const nonce = o.nonce || randomUUID();
    const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  const cookie = o.cookie ?? d?.cookie;
  if (cookie) headers.cookie = cookie;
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

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  auditLog = await import('../server/audit.ts');
  server = (await import('../server/index.ts')).server;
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

test('only a manager can reveal a number, with a reason, and it is logged', async () => {
  const id = mine[0].id;
  assert.equal((await call(desk3, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'I want to call from my phone' })).status, 403);
  assert.equal((await call(desk1, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: '' })).status, 400);
  const ok = await call(desk1, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Fee refund call requested by parent' });
  assert.equal(ok.status, 200);
  assert.match(ok.json.value, /^5\d{9}$/);
  assert.match(lastAudit().detail, /Fee refund call/);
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

test('a manager can move a limit inside fixed bounds; the change is enforced and logged', async () => {
  assert.equal((await call(desk3, 'POST', '/api/admin/limits', { pageSize: 10 })).status, 403, 'a counsellor cannot');
  const tooHigh = await call(desk1, 'POST', '/api/admin/limits', { viewLimit: 100000 });
  assert.equal(tooHigh.status, 400, 'no limit can be switched off');
  assert.equal(tooHigh.json.max, 200);
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { pageSize: 10 })).status, 200);
  assert.match(lastAudit().detail, /Rows per list page: 25 → 10/);
  assert.equal((await call(desk1, 'GET', '/api/students?page=2')).json.rows.length, 10);
  assert.equal((await call(desk1, 'POST', '/api/admin/limits', { pageSize: 25 })).status, 200);
  assert.equal((await call(desk1, 'GET', '/api/admin/security')).json.rules.pageSize, 25);
});

test('a manager can hand a student to a named counsellor; anyone else is refused', async () => {
  const s = db.get<any>("SELECT id FROM students WHERE owner_id='u_c1' ORDER BY id DESC LIMIT 1");
  const other = db.get<any>("SELECT id, name FROM users WHERE role='counsellor' AND id<>'u_c1' AND status='active' ORDER BY id LIMIT 1");
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: 'u_desk' })).status, 400, 'the front desk cannot own students');
  assert.equal((await call(desk3, 'POST', '/api/assign', { studentId: s.id, userId: other.id })).status, 403, 'a counsellor cannot assign');
  const people = (await call(desk1, 'GET', '/api/students')).json.assignees;
  assert.ok(people.some((p: any) => p.id === other.id) && people.every((p: any) => p.id !== 'u_desk'));
  assert.equal((await call(desk1, 'POST', '/api/assign', { studentId: s.id, userId: other.id })).json.assigned, 1);
  assert.equal(db.get<any>('SELECT owner_id FROM students WHERE id=?', s.id).owner_id, other.id);
  assert.match(lastAudit().detail, new RegExp(`Reassigned to ${other.name}`));
  assert.equal((await call(desk3, 'GET', `/api/students/${s.id}`)).status, 403, 'the previous owner can no longer open it');
});

test('the front desk sees only its own walk-ins of today, with no number or record id, and can add an unlisted course', async () => {
  const desk = await newDevice();
  const code = (await call(desk1, 'POST', '/api/admin/codes', { label: 'Front desk 1' })).json.code;
  desk.id = (await call(null, 'POST', '/api/gate/enrol', { code, label: 'Front desk 1', publicKey: desk.jwk })).json.deviceId;
  assert.equal((await signIn(desk, 'frontdesk@educrm.test')).status, 200);
  const known = db.get<any>('SELECT course FROM students WHERE course IS NOT NULL LIMIT 1').course;
  const visitor = (course: string, phone: string) => call(desk, 'POST', '/api/students', { name: 'Walk In Visitor', phone, course, source: 'Walk-in', consent: true, channels: ['call'] });
  const a = await visitor(known.toLowerCase(), '5550012345');
  const b = await visitor('Hotel  Management', '5550012346');
  assert.equal(db.get<any>('SELECT course FROM students WHERE id=?', a.json.id).course, known, 'a typed course keeps the spelling on file');
  assert.equal(db.get<any>('SELECT course FROM students WHERE id=?', b.json.id).course, 'Hotel Management');
  const today = await call(desk, 'GET', '/api/frontdesk/today');
  assert.equal(today.status, 200);
  assert.deepEqual(today.json.rows.slice(0, 2).map((r: any) => r.course), ['Hotel Management', known]);
  assert.ok(today.json.courses.includes('Hotel Management'));
  assert.ok(!/\d{3}/.test(today.json.rows.map((r: any) => JSON.stringify({ ...r, at: 0, id: '' })).join('')) && !today.text.includes(a.json.id), 'no number, masked or not, and no record id leaves the server');
  assert.equal((await call(desk, 'GET', `/api/students/${a.json.id}`)).status, 403, 'the front desk still cannot open a record');
  assert.equal((await call(desk3, 'GET', '/api/frontdesk/today')).status, 403);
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
