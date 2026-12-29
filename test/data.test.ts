// The database layer, the access log's integrity, escalations, staff administration and the booking page's server side.
// The server runs in this process against a throwaway database; requests are signed the way the browser signs them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-data-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';
process.env.EDUCRM_AUDIT_RECHECK_SECONDS = '1'; // the rest between two complete readings of the access log; 60 when not set

const ROOT = join(import.meta.dirname, '..');
const FILE = join(process.env.EDUCRM_DATA_DIR, 'educrm.db');
const OFFICE = '10.1.1.5';
const DAY = 86_400_000;
let base = '';
let server: import('node:http').Server;
let db: typeof import('../server/db.ts');
let auditLog: typeof import('../server/audit.ts');
let cfg: typeof import('../server/config.ts');
let allocate: typeof import('../server/allocate.ts');
let escalate: typeof import('../server/escalate.ts');

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string };
const subtle = globalThis.crypto.subtle;
async function newDevice(): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '' };
}
/** The headers a registered device sends: its id, a timestamp, a one-time nonce and a signature over the request. */
async function sign(d: Device | null, method: string, path: string, raw = '', ip = OFFICE) {
  const headers: Record<string, string> = { 'x-test-ip': ip };
  if (raw) headers['content-type'] = 'application/json';
  if (d && d.id) {
    const ts = String(Date.now());
    const nonce = randomUUID();
    const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  if (d?.cookie) headers.cookie = d.cookie;
  return headers;
}
async function call(d: Device | null, method: string, path: string, body?: unknown, ip = OFFICE) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const res = await fetch(base + path, { method, headers: await sign(d, method, path, raw, ip), body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set && d) d.cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}
const signIn = (d: Device, email: string) => call(d, 'POST', '/api/auth/login', { email, password: cfg.config.demoPassword });

const manager = await newDevice();
let lead: Device; // Anita Kapoor, team lead of North
let c1: Device; // Vikram Singh, counsellor in North
let c2: Device; // Rahul Bose, counsellor in North

/** Registers one more office device with a manager's one-time code and signs someone in on it. */
async function deskFor(email: string, label: string): Promise<Device> {
  const d = await newDevice();
  const code = (await call(manager, 'POST', '/api/admin/codes', { label })).json.code;
  d.id = (await call(null, 'POST', '/api/gate/enrol', { code, label, publicKey: d.jwk })).json.deviceId;
  assert.equal((await signIn(d, email)).status, 200, `${email} signs in`);
  return d;
}
/** Opens someone's live stream and collects what arrives. */
async function listen(d: Device) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: await sign(d, 'GET', '/api/events'), signal: stop.signal });
  assert.equal(res.status, 200);
  const got = { text: '', stop: () => stop.abort(), count: (event: string, has = '') => got.text.split('\n\n').filter((f) => f.startsWith(`event: ${event}\n`) && f.includes(has)).length };
  const reader = res.body!.getReader();
  (async () => { try { for (;;) { const { done, value } = await reader.read(); if (done) break; got.text += Buffer.from(value).toString('utf8'); } } catch { /* stopped by the test */ } })();
  return got;
}
const soon = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const key = () => `once-${randomUUID()}`;
const n = (sql: string, ...p: (string | number)[]) => db.get<{ n: number }>(sql, ...p)!.n;
const lastAudit = () => db.get<any>('SELECT * FROM audit ORDER BY seq DESC LIMIT 1');
const SERVER = { ip: 'test', office: true, device: null, user: null };
/** Leaves an account as the viewing rule leaves it: paused, signed out, with an alert waiting for review. */
function pause(id: string) {
  db.run("UPDATE users SET status='paused', paused_at=? WHERE id=?", Date.now(), id);
  db.run('DELETE FROM sessions WHERE user_id=?', id);
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES(?,'paused',?,'The account is paused','Opened 41 student records in 10 minutes.',?)", `alt_${randomUUID()}`, id, Date.now());
}
const refused = (code: string) => (e: any) => e.status === 400 && e.code === code;

/** Changes the access log behind the server's back, as someone with the database file could: the triggers that keep it append-only are lifted for one statement. */
function behindTheBack(sql: string, ...p: (string | number | null)[]) {
  const raw = new DatabaseSync(FILE);
  raw.exec('DROP TRIGGER audit_no_update; DROP TRIGGER audit_no_delete;');
  try { raw.prepare(sql).run(...p); } finally {
    raw.exec(`CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
              CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;`);
    raw.close();
  }
}

/** Runs `fn` and records how its writes reached the disk: the statements of each transaction, and the writes made outside one, each of which is a commit of its own. */
async function writes(fn: () => unknown) {
  const exec = DatabaseSync.prototype.exec;
  const run = StatementSync.prototype.run;
  const seen = { txs: [] as string[][], loose: [] as string[] };
  let open: string[] | null = null;
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (this === db.db && sql.startsWith('BEGIN')) open = [];
    if (this === db.db && sql === 'COMMIT' && open) { seen.txs.push(open); open = null; }
    if (this === db.db && sql === 'ROLLBACK') open = null;
    return exec.call(this, sql);
  };
  StatementSync.prototype.run = function (this: StatementSync, ...p: any[]) {
    const inside = db.db.isTransaction;
    const r = run.apply(this, p as Parameters<typeof run>);
    if (inside) open?.push(this.sourceSQL); else if (r.changes) seen.loose.push(this.sourceSQL);
    return r;
  } as typeof run;
  try { await fn(); } finally { DatabaseSync.prototype.exec = exec; StatementSync.prototype.run = run; }
  return seen;
}
/** Everything the action wrote to these tables went to the disk as one commit. */
function oneCommit(w: Awaited<ReturnType<typeof writes>>, tables: RegExp, what: string) {
  assert.deepEqual(w.loose.filter((sql) => tables.test(sql)), [], `${what}: no write commits on its own`);
  assert.equal(w.txs.filter((t) => t.some((sql) => tables.test(sql))).length, 1, `${what}: one transaction holds it all`);
}

/** Runs a few lines in a new process with its own data folder and returns the JSON they print. */
function elsewhere(code: string, env: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), 'educrm-data-child-'))) {
  const vars: Record<string, string | undefined> = { ...process.env, EDUCRM_DATA_DIR: dir, ...env };
  if (!('EDUCRM_DEMO' in env)) delete vars.EDUCRM_DEMO;
  const out = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { cwd: ROOT, env: vars, encoding: 'utf8', timeout: 60_000 });
  assert.equal(out.status, 0, out.stderr);
  return JSON.parse(out.stdout.trim().split('\n').at(-1)!);
}

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  auditLog = await import('../server/audit.ts');
  allocate = await import('../server/allocate.ts');
  escalate = await import('../server/escalate.ts');
  server = (await import('../server/index.ts')).server;
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  manager.id = (await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: 'Desk 01', publicKey: manager.jwk })).json.deviceId;
  assert.equal((await signIn(manager, 'manager@educrm.test')).status, 200);
  lead = await deskFor('lead@educrm.test', 'Desk 07');
  c1 = await deskFor('counsellor@educrm.test', 'Desk 03');
  c2 = await deskFor('rahul@educrm.test', 'Desk 11');
});
after(() => { server.closeAllConnections(); server.close(); });

// ── The database guard ─────────────────────────────────────────────────────────────────────────────────────────────
test('a number the database could not hand back is refused before it is stored, wherever it comes from', async () => {
  const s = db.get<any>("SELECT id, next_due_at FROM students WHERE owner_id='u_c1' AND lost_at IS NULL LIMIT 1");
  for (const v of [1e17, 2 ** 53, 9007199254740993, -1e17, NaN, Infinity, -Infinity, 2n ** 60n, -(2n ** 60n)]) {
    assert.throws(() => db.run('UPDATE students SET next_due_at=? WHERE id=?', v, s.id), refused('bad_time'), `${v} is refused on a write`);
    assert.throws(() => db.all('SELECT id FROM students WHERE next_due_at>?', v), refused('bad_time'), `${v} is refused in a search`);
  }
  assert.equal(db.get<any>('SELECT next_due_at FROM students WHERE id=?', s.id).next_due_at, s.next_due_at, 'nothing was stored');
  // What reads back exactly as written still passes: the largest whole number, a fraction, a negative, and the usual stand-ins.
  for (const v of [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, 0, 1767225600000.5, 0.1, 2n ** 53n - 1n]) {
    db.run('UPDATE students SET next_due_at=? WHERE id=?', v, s.id);
    assert.equal(db.get<any>('SELECT next_due_at FROM students WHERE id=?', s.id).next_due_at, Number(v));
  }
  db.run('UPDATE students SET next_due_at=? WHERE id=?', true, s.id);
  assert.equal(db.get<any>('SELECT next_due_at FROM students WHERE id=?', s.id).next_due_at, 1);
  db.run('UPDATE students SET next_due_at=? WHERE id=?', undefined, s.id);
  assert.equal(db.get<any>('SELECT next_due_at FROM students WHERE id=?', s.id).next_due_at, null);
  db.run('UPDATE students SET next_due_at=? WHERE id=?', s.next_due_at, s.id);

  // The two requests that used to store such a value and leave the record unreadable are now turned away.
  const patch = await call(c1, 'PATCH', `/api/students/${s.id}`, { nextStep: 'Call back', nextDueAt: 9007199254740993 });
  assert.deepEqual([patch.status, patch.json.error], [400, 'bad_time']);
  const book = await call(c1, 'POST', '/api/appointments', { studentId: s.id, kind: 'call', startAt: 1e17, minutes: 30 });
  assert.deepEqual([book.status, book.json.error], [400, 'bad_time']);
  assert.equal((await call(c1, 'GET', `/api/students/${s.id}`)).status, 200, 'the record still opens');
  assert.equal((await call(manager, 'GET', '/api/students')).status, 200);
});

test('a value of that kind already in the database can be read, and the record can be put right', async () => {
  const s = db.get<any>("SELECT id FROM students WHERE owner_id='u_c2' AND lost_at IS NULL AND stage<>'Enrolled' LIMIT 1");
  const apt = (await call(c2, 'POST', '/api/appointments', { studentId: s.id, kind: 'call', startAt: Date.now() + 30 * DAY + 3_600_000, minutes: 30 })).json.id;
  assert.ok(apt);
  const raw = new DatabaseSync(FILE);
  raw.prepare('UPDATE students SET next_due_at=9007199254740993 WHERE id=?').run(s.id);
  raw.prepare('UPDATE appointments SET start_at=100000000000000000 WHERE id=?').run(apt);
  raw.close();
  assert.equal(db.get<any>('SELECT * FROM students WHERE id=?', s.id).next_due_at, 9007199254740992, 'read as the nearest number, not thrown');
  assert.ok(db.all<any>('SELECT id, next_due_at FROM students').some((r) => r.id === s.id));
  assert.equal(db.get<any>('SELECT id FROM students WHERE id=?', 'nobody'), undefined);
  // Reading again is only for reading. A statement that writes and hands the row back has written once by the time the
  // read fails; it is not carried out a second time, and the database takes writes again straight afterwards.
  const fee = db.get<any>('SELECT fee_quoted FROM students WHERE id=?', s.id).fee_quoted;
  db.run('UPDATE students SET fee_quoted=100 WHERE id=?', s.id);
  for (const sql of ['UPDATE students SET fee_quoted=fee_quoted+1 WHERE id=? RETURNING next_due_at', 'WITH one AS (SELECT 1 n) UPDATE students SET fee_quoted=fee_quoted+(SELECT n FROM one) WHERE id=? RETURNING next_due_at']) {
    assert.throws(() => db.get(sql, s.id), (e: any) => e.code === 'ERR_OUT_OF_RANGE', 'the caller hears of the failed read');
    assert.throws(() => db.all(sql, s.id), (e: any) => e.code === 'ERR_OUT_OF_RANGE');
  }
  assert.equal(db.get<any>('SELECT fee_quoted FROM students WHERE id=?', s.id).fee_quoted, 104, 'four statements, four writes: none was run twice');
  assert.equal((db.db.prepare('PRAGMA query_only').get() as any).query_only, 0);
  db.run('UPDATE students SET fee_quoted=? WHERE id=?', fee, s.id);
  for (const [d, path] of [[c2, `/api/students/${s.id}`], [manager, `/api/students/${s.id}`], [c2, '/api/pipeline'], [c2, '/api/today'], [c2, '/api/students?filter=mine'], [manager, '/api/students'], [c2, '/api/calendar']] as const) {
    assert.equal((await call(d, 'GET', path)).status, 200, `${path} answers`);
  }
  const due = Date.now() + DAY;
  assert.equal((await call(manager, 'PATCH', `/api/students/${s.id}`, { nextStep: 'Call back', nextDueAt: due })).status, 200, 'the manager repairs the date');
  assert.equal((await call(c2, 'PATCH', `/api/appointments/${apt}`, { status: 'cancelled', startAt: due })).status, 200, 'and the session');
  assert.deepEqual([db.get<any>('SELECT next_due_at FROM students WHERE id=?', s.id).next_due_at, db.get<any>('SELECT start_at FROM appointments WHERE id=?', apt).start_at], [due, due]);
});

// ── Indexes ────────────────────────────────────────────────────────────────────────────────────────────────────────
const WANTED = ['students_load', 'students_phone', 'students_email', 'students_stage', 'students_recent', 'students_waiting', 'interactions_student', 'interactions_at_channel',
  'interactions_walkin', 'interactions_ref', 'appointments_owner', 'appointments_student', 'audit_actor', 'audit_target', 'audit_at', 'payments_student', 'notices_user',
  'staff_messages_pair', 'escalations_open'];
const RETIRED = ['students_owner', 'interactions_at'];
const LIST_INDEXES = `const { db } = await import('./server/db.ts');
  console.log(JSON.stringify({ indexes: db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name), sync: db.prepare('PRAGMA synchronous').get().synchronous }));`;

test('the busy statements are answered from an index, not by reading the whole table', () => {
  const have = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name);
  for (const name of WANTED) assert.ok(have.includes(name), `${name} exists`);
  for (const name of RETIRED) assert.ok(!have.includes(name), `${name} is gone`);
  const plan = (sql: string, ...p: (string | number)[]) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...p).map((r) => r.detail).join(' | ');
  const now = Date.now();
  const cases: [string, RegExp, string, ...(string | number)[]][] = [
    ['open students per person (allocation, staff list, summary)', /USING COVERING INDEX students_load/, "SELECT u.id, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) load FROM users u"],
    ['one person\'s open students', /USING INDEX students_load/, "SELECT * FROM students WHERE owner_id=? AND stage<>'Enrolled' AND lost_at IS NULL", 'u_c1'],
    ['the list in its usual order', /USING INDEX students_recent/, 'SELECT * FROM students ORDER BY COALESCE(last_contact_at, created_at) DESC LIMIT 50'],
    ['a stage of the pipeline', /USING COVERING INDEX students_stage/, 'SELECT COUNT(*) n FROM students WHERE stage=? AND lost_at IS NULL', 'New'],
    ['who is waiting for a reply', /USING INDEX students_waiting/, 'SELECT owner_id, waiting_since FROM students WHERE waiting_since IS NOT NULL AND lost_at IS NULL'],
    ['the week by channel', /USING COVERING INDEX interactions_at_channel/, "SELECT channel, COUNT(*) n FROM interactions WHERE at>=? AND channel<>'system' GROUP BY channel", now - 7 * DAY],
    ['the week\'s walk-ins', /USING COVERING INDEX interactions_walkin/, "SELECT COUNT(DISTINCT student_id) n FROM interactions WHERE channel='walkin' AND kind='visit' AND at>=?", now - 7 * DAY],
    ['the access log by date', /USING COVERING INDEX audit_at/, 'SELECT COUNT(*) n FROM audit a WHERE a.at>?', now - DAY],
    ['one person\'s recent views', /USING (COVERING )?INDEX audit_actor/, "SELECT COUNT(*) n FROM audit WHERE actor_id=? AND action='student.view' AND at>?", 'u_c1', now - DAY],
    ['a student\'s session at a given time', /USING INDEX appointments_student/, "SELECT kind FROM appointments WHERE student_id=? AND start_at=? AND status<>'cancelled' ORDER BY rowid LIMIT 1", 'x', now],
    ['the next slice of the access log', /USING INTEGER PRIMARY KEY/, 'SELECT * FROM audit WHERE seq>? ORDER BY seq LIMIT ?', 0, 250],
  ];
  for (const [what, want, sql, ...p] of cases) {
    const got = plan(sql, ...p);
    assert.match(got, want, `${what}: ${got}`);
    assert.doesNotMatch(got, /TEMP B-TREE FOR ORDER BY/, `${what} is not sorted afterwards: ${got}`);
  }
});

test('a database from an earlier version gains the indexes at its next start; a real office keeps every commit on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'educrm-data-old-'));
  const first = elsewhere(LIST_INDEXES, { EDUCRM_DEMO: '1' }, dir);
  assert.equal(first.sync, 1, 'demo: a commit waits for the journal only, because the disk is thrown away at every restart');
  // Put the file back to how an earlier version left it: none of the newer indexes, and the two that were since widened.
  const raw = new DatabaseSync(join(dir, 'educrm.db'));
  for (const name of WANTED.filter((x) => !['students_phone', 'students_email', 'interactions_student', 'interactions_ref', 'appointments_owner', 'audit_actor', 'audit_target'].includes(x))) raw.exec(`DROP INDEX ${name}`);
  raw.exec('CREATE INDEX students_owner ON students(owner_id); CREATE INDEX interactions_at ON interactions(at);');
  raw.close();
  const again = elsewhere(LIST_INDEXES, {}, dir); // started this time as a real office
  for (const name of WANTED) assert.ok(again.indexes.includes(name), `${name} was added`);
  for (const name of RETIRED) assert.ok(!again.indexes.includes(name), `${name} was dropped`);
  assert.equal(again.sync, 2, 'a real office: every commit is on the disk before the answer goes out');
  assert.equal(db.get<any>('PRAGMA synchronous').synchronous, 1);
});

// ── The access log ─────────────────────────────────────────────────────────────────────────────────────────────────
test('awkward text never makes the access log read as altered', async () => {
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  const half = 'a'.repeat(59) + '\u{1F600}'; // cut to 60 characters by the search, which leaves half of the emoji
  const calls: [Device | null, string, string, unknown?][] = [
    [c1, 'GET', `/api/students?q=${encodeURIComponent(half)}`],
    [c1, 'GET', '/api/students?q=%00'],
    [c1, 'GET', '/api/students?q=ab%00cd'],
    [c1, 'POST', '/api/auth/login', { email: 'a\u0000b@example.com', password: 'x' }],
    [manager, 'POST', '/api/staff', { name: 'Nul\u0000 Name\ud83d', email: 'nul.name@educrm.test', role: 'counsellor', team: 'South' }],
    [c1, 'POST', '/api/client-event', { type: 'copy', detail: 'b'.repeat(159) + '\u{1F600}' }],
  ];
  for (const [d, method, path, body] of calls) {
    await call(d, method, path, body);
    const v = auditLog.verifyChain();
    assert.deepEqual([v.ok, v.brokenAt], [true, null], `${method} ${path.slice(0, 30)}`);
  }
  // Written straight to the log: every kind of character that the database would not hand back as it was given.
  const seq = auditLog.audit(SERVER, 'test.text', { id: 42 as any, name: 'tab\tnewline\nnul\u0000bell\u0007del\u007fc1\u0085', detail: `lone \ud83d high, lone \ude00 low, whole \u{1F600}`, actor: 'Te\u0000st' });
  const row = db.get<any>('SELECT * FROM audit WHERE seq=?', seq);
  assert.deepEqual([row.target_id, row.target_name, row.detail, row.actor_name], ['42', 'tab newline nul bell del c1 ', 'lone \ufffd high, lone \ufffd low, whole \u{1F600}', 'Te st'], 'stored in the form that was hashed');
  assert.equal(await call(c1, 'GET', '/api/students?q=%00').then((r) => r.status), 200);
  for (const r of db.all<any>('SELECT * FROM audit')) for (const k of Object.keys(r)) if (typeof r[k] === 'string') assert.ok(r[k].isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/.test(r[k]), `${k} of entry ${r.seq}`);
  assert.deepEqual(auditLog.verifyChain(), { ok: true, entries: n('SELECT COUNT(*) n FROM audit'), brokenAt: null, pending: 0 });
  const whole = await auditLog.verifyWholeChain();
  assert.deepEqual([whole.ok, whole.entries], [true, n('SELECT COUNT(*) n FROM audit')]);
});

test('entries written by an earlier version, control characters and all, still verify', async () => {
  const before = auditLog.verifyChain();
  let prev = lastAudit().hash;
  const raw = new DatabaseSync(FILE);
  const add = raw.prepare('INSERT INTO audit(at,actor_id,actor_name,role,device_id,device_label,ip,network,action,target_type,target_id,target_name,detail,result,prev_hash,hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const detail of ['Admission enquiry\n\nPlease share the fees.', 'tab\there \u0085 and a whole \u{1F600}', null]) {
    // The earlier version hashed each value exactly as it was given. These are ones the database stores unchanged.
    const row = [Date.now(), 'u_manager', 'Priya Menon', 'manager', null, 'Desk 01', '10.1.1.5', 'office', 'student.note', 'student', 'stu_old', 'An\told name', detail, 'allowed'];
    const hash = createHmac('sha256', cfg.config.auditKey).update(prev + '\n' + JSON.stringify(row)).digest('hex');
    add.run(...row, prev, hash);
    prev = hash;
  }
  raw.close();
  const v = auditLog.verifyChain();
  assert.deepEqual([v.ok, v.entries, v.pending], [true, before.entries + 3, 0]);
  auditLog.audit(SERVER, 'test.after', { detail: 'the chain carries on from an old entry' });
  assert.equal(auditLog.verifyChain().ok, true);
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
});

test('checking the access log reads a slice at a time, and a request checks only what is new', async () => {
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  const start = auditLog.verifyChain().entries;
  for (let i = 0; i < 2600; i++) auditLog.audit(SERVER, 'test.fill', { detail: `row ${i}` });
  const t0 = performance.now();
  const first = auditLog.verifyChain();
  const took = performance.now() - t0;
  assert.deepEqual([first.ok, first.entries, first.pending], [true, start + 250, 2350], 'one call checks one slice of the new entries and says how many wait');
  // A complete reading gives way to everything else between slices: work queued for each turn of the event loop keeps
  // running, once for every slice, and never waits longer than one slice takes.
  let worst = 0;
  let turns = 0;
  let last = performance.now();
  let watching = true;
  const turn = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; turns++; if (watching) setImmediate(turn); };
  setImmediate(turn);
  const [a, b] = await Promise.all([auditLog.verifyWholeChain(), auditLog.verifyWholeChain()]);
  watching = false;
  assert.equal(a, b, 'two people asking at once share one reading');
  assert.deepEqual([a.ok, a.entries, a.pending], [true, start + 2600, 0]);
  assert.ok(turns >= 10, `other work ran ${turns} times during the reading, once between every two slices`);
  assert.ok(worst < 250 && took < 250, `nothing waited long: ${worst.toFixed(1)} ms at most during the reading, ${took.toFixed(1)} ms for the request's own check`);
  assert.deepEqual(auditLog.verifyChain(), { ok: true, entries: start + 2600, brokenAt: null, pending: 0 });
});

test('an altered entry is caught: the newest at once, an old one within the stated time, and it stays reported until the log reads whole again', async () => {
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  const entries = auditLog.verifyChain().entries;
  // An old entry, checked long ago. The request's own check does not read that far back; the background reading does.
  const old = db.get<any>('SELECT seq, detail FROM audit WHERE seq=40');
  behindTheBack('UPDATE audit SET detail=? WHERE seq=?', 'Nothing to see here', old.seq);
  assert.equal(auditLog.verifyChain().ok, true, 'not yet: only new entries are checked on the request');
  // The stated bound: one rest between readings (a second in this test) plus one reading, which pauses a tenth of a
  // second after each 250 entries. On top, 50 ms for the work of each slice and a second and a half for a busy machine.
  const bound = 1000 + Math.ceil(entries / 250) * (100 + 50) + 1500;
  const t0 = Date.now();
  while (auditLog.verifyChain().ok) {
    assert.ok(Date.now() - t0 < bound, `found within ${bound} ms`);
    await soon(20);
  }
  assert.deepEqual([auditLog.verifyChain().ok, auditLog.verifyChain().brokenAt], [false, old.seq]);
  // It stays reported while ordinary work goes on, and the Verify button says so.
  auditLog.audit(SERVER, 'test.after', { detail: 'life goes on' });
  assert.equal((await call(c1, 'GET', '/api/notices')).status, 200);
  assert.deepEqual([auditLog.verifyChain().ok, auditLog.verifyChain().brokenAt], [false, old.seq]);
  const button = await call(manager, 'POST', '/api/audit/verify');
  assert.deepEqual([button.status, button.json.ok, button.json.brokenAt], [200, false, old.seq]);
  await soon(1300); // a further background reading comes to the same answer
  assert.equal(auditLog.verifyChain().brokenAt, old.seq);
  assert.deepEqual(await auditLog.verifyWholeChain().then((v) => [v.ok, v.brokenAt]), [false, old.seq]);
  // Only a complete reading that finds every entry in order clears it.
  behindTheBack('UPDATE audit SET detail=? WHERE seq=?', old.detail, old.seq);
  assert.equal(auditLog.verifyChain().ok, false, 'the request alone does not clear it');
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  assert.equal(auditLog.verifyChain().ok, true);

  // Asked to read everything, it finds an old change without waiting for the background.
  const second = db.get<any>('SELECT actor_name, result FROM audit WHERE seq=41');
  behindTheBack("UPDATE audit SET actor_name='Somebody else', result=? WHERE seq=41", second.result === 'allowed' ? 'blocked' : 'allowed');
  assert.deepEqual(await auditLog.verifyWholeChain().then((v) => [v.ok, v.brokenAt]), [false, 41]);
  behindTheBack('UPDATE audit SET actor_name=?, result=? WHERE seq=41', second.actor_name, second.result);
  assert.equal((await auditLog.verifyWholeChain()).ok, true);

  // The newest entry, and one added by someone who does not hold the key: both show on the very next request. The
  // newest entry is read again each time, so it shows whether its hash was replaced, its words were changed with the
  // hash left alone, or it was tied to a different entry before it.
  const tip = lastAudit();
  for (const [column, forged] of [['hash', 'f'.repeat(64)], ['detail', 'Reworded, hash untouched'], ['actor_name', 'Somebody else'], ['at', tip.at + 1], ['prev_hash', 'e'.repeat(64)]] as const) {
    behindTheBack(`UPDATE audit SET ${column}=? WHERE seq=?`, forged, tip.seq);
    assert.deepEqual([auditLog.verifyChain().ok, auditLog.verifyChain().brokenAt], [false, tip.seq], `the newest entry with another ${column}`);
    behindTheBack(`UPDATE audit SET ${column}=? WHERE seq=?`, tip[column], tip.seq);
    assert.equal((await auditLog.verifyWholeChain()).ok, true);
    assert.equal(auditLog.verifyChain().ok, true);
  }
  const forged = createHash('sha256').update(tip.hash + '\n' + JSON.stringify([1, null, 'Nobody', null, null, null, 'x', 'office', 'forged', null, null, null, null, 'allowed'])).digest('hex');
  behindTheBack("INSERT INTO audit(at,actor_name,ip,network,action,result,prev_hash,hash) VALUES(1,'Nobody','x','office','forged','allowed',?,?)", tip.hash, forged);
  assert.deepEqual([auditLog.verifyChain().ok, auditLog.verifyChain().brokenAt], [false, tip.seq + 1], 'a plain hash anyone could compute is not accepted after keyed entries');
  behindTheBack('DELETE FROM audit WHERE seq=?', tip.seq + 1);
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  assert.equal(auditLog.verifyChain().ok, true);
});

test('the Verify button reads every entry again before it answers: an old entry changed a moment ago is reported on the very next press', async () => {
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  const had = n('SELECT COUNT(*) n FROM audit');
  const before = await call(manager, 'POST', '/api/audit/verify', {});
  assert.deepEqual([before.status, before.json.ok, before.json.brokenAt, before.json.pending], [200, true, null, 0]);
  assert.ok(before.json.entries >= had && before.json.entries <= n('SELECT COUNT(*) n FROM audit'), 'every entry was read');
  assert.ok(Math.abs(before.json.checkedAt - Date.now()) < 5000);
  // The background reading comes round once a second in this file, so it is often in the middle of the log, past the
  // entry about to be changed, when the button is pressed. The answer must not come from that reading.
  for (const seq of [60, 3, 1400]) {
    const old = db.get<any>('SELECT seq, detail FROM audit WHERE seq=?', seq);
    behindTheBack('UPDATE audit SET detail=? WHERE seq=?', 'Changed behind the server', old.seq);
    const pressed = await call(lead, 'POST', '/api/audit/verify', {});
    assert.deepEqual([pressed.status, pressed.json.ok, pressed.json.brokenAt], [200, false, old.seq], `entry ${seq}: reported at once, with no wait for the background`);
    const page = await call(manager, 'GET', '/api/audit');
    assert.deepEqual([page.status, page.json.chain.ok, page.json.chain.brokenAt], [200, false, old.seq], 'and the page says the same');
    // Put right, it is the button's own complete reading that clears it.
    behindTheBack('UPDATE audit SET detail=? WHERE seq=?', old.detail, old.seq);
    assert.equal(auditLog.verifyChain().ok, false);
    const cleared = seq === 60 ? (await call(manager, 'POST', '/api/audit/verify', {})).json : await auditLog.verifyWholeChain();
    assert.deepEqual([cleared.ok, cleared.brokenAt], [true, null]);
    assert.equal((await call(manager, 'GET', '/api/audit')).json.chain.ok, true);
  }
});

test('a complete reading is never answered from one that had already begun: whoever asks later shares the next one', async () => {
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
  assert.ok(auditLog.verifyChain().entries > 2500, 'a log of more than ten slices, so a reading lasts a while');
  // A reading begins, and gets past the first entries.
  const first = auditLog.verifyWholeChain();
  assert.equal(auditLog.verifyWholeChain(), first, 'asked again before it has read anything, the same reading answers both');
  let over = false;
  first.then(() => { over = true; });
  await soon(40);
  assert.equal(over, false, 'the first reading is still under way');
  // Entry 5 is changed behind it. Two more people ask for a complete reading.
  const old = db.get<any>('SELECT seq, detail FROM audit WHERE seq=5');
  behindTheBack('UPDATE audit SET detail=? WHERE seq=?', 'Changed behind the reading', old.seq);
  const second = auditLog.verifyWholeChain();
  const third = auditLog.verifyWholeChain();
  assert.notEqual(second, first, 'not the reading that is already past entry 5');
  assert.equal(third, second, 'the two who asked while it ran share the next reading');
  assert.equal((await first).ok, true, 'the first reading had read entry 5 before it was changed, which is why it cannot answer them');
  assert.deepEqual(await second.then((v) => [v.ok, v.brokenAt]), [false, old.seq]);
  assert.deepEqual([auditLog.verifyChain().ok, auditLog.verifyChain().brokenAt], [false, old.seq]);
  behindTheBack('UPDATE audit SET detail=? WHERE seq=?', old.detail, old.seq);
  assert.equal((await auditLog.verifyWholeChain()).ok, true);
});

test('a log cut short is reported at once, and writing on after the cut does not hide it', () => {
  const out = elsewhere(`
    const a = await import('./server/audit.ts');
    const { db } = await import('./server/db.ts');
    const ctx = { ip: 'test', office: true, device: null, user: null };
    for (let i = 0; i < 12; i++) a.audit(ctx, 'test.row', { detail: 'row ' + i });
    const whole = a.verifyChain();
    db.exec('DROP TRIGGER audit_no_delete; DELETE FROM audit WHERE seq>8;');
    const cut = a.verifyChain();
    const read = await a.verifyWholeChain();
    a.audit(ctx, 'test.row', { detail: 'written after the cut' });
    const after = await a.verifyWholeChain();
    console.log(JSON.stringify({ whole, cut, read, after, request: a.verifyChain(), rows: db.prepare('SELECT COUNT(*) n FROM audit').get().n }));`);
  assert.deepEqual(out.whole, { ok: true, entries: 12, brokenAt: null, pending: 0 });
  assert.deepEqual([out.cut.ok, out.cut.brokenAt], [false, 12], 'the newest entry it had checked is gone');
  assert.deepEqual([out.read.ok, out.read.brokenAt], [false, 9], 'a complete reading names the first one missing');
  assert.equal(out.rows, 9);
  assert.deepEqual([out.after.ok, out.request.ok], [false, false], 'the nine entries left chain correctly, and it is still reported');
});

// ── Staff: paused accounts ─────────────────────────────────────────────────────────────────────────────────────────
test('a paused account is shown as paused and can be let back in by a manager or by its own team lead, with the password untouched', async () => {
  const before = db.get<any>("SELECT * FROM users WHERE id='u_c5'");
  assert.equal(before.status, 'paused');
  const rows = (await call(manager, 'GET', '/api/staff')).json.rows;
  const karan = rows.find((r: any) => r.id === 'u_c5');
  assert.deepEqual([karan.status, karan.pausedAt, karan.canResume, karan.presence], ['paused', before.paused_at, true, 'away'], 'paused since a known time, resumable, and not listed as available');
  const anita = rows.find((r: any) => r.id === 'u_lead');
  assert.deepEqual([anita.status, anita.pausedAt, anita.canResume, anita.presence], ['active', null, false, 'available']);

  assert.equal((await call(c1, 'POST', '/api/staff/u_c5/resume', {})).status, 403, 'a counsellor cannot');
  assert.equal((await call(lead, 'POST', '/api/staff/u_nobody/resume', {})).status, 404);
  assert.equal(db.get<any>("SELECT status FROM users WHERE id='u_c5'").status, 'paused');

  // Keep paused on the alert, then change of mind: the team lead resumes from the row.
  const alert = (await call(lead, 'GET', '/api/team')).json.alerts.find((a: any) => a.userId === 'u_c5');
  assert.equal((await call(lead, 'POST', `/api/alerts/${alert.id}/resolve`, {})).status, 200);
  assert.equal((await call(lead, 'GET', '/api/team')).json.counsellors.find((p: any) => p.id === 'u_c5').status, 'paused', 'reviewed, and still paused');
  const stream = await listen(manager);
  const done = await writes(() => call(lead, 'POST', '/api/staff/u_c5/resume', {}).then((r) => assert.deepEqual([r.status, r.json], [200, { ok: true, status: 'active', resumed: true }])));
  oneCommit(done, /users|alerts|audit/, 'resume');
  const after = db.get<any>("SELECT * FROM users WHERE id='u_c5'");
  assert.deepEqual([after.status, after.paused_at, after.pass_hash], ['active', null, before.pass_hash]);
  const logged = lastAudit();
  assert.deepEqual([logged.action, logged.actor_id, logged.target_id, logged.detail, logged.result], ['staff.change', 'u_lead', 'u_c5', 'Account resumed after a pause · password unchanged', 'allowed']);
  await soon();
  assert.deepEqual([stream.count('queue'), stream.count('alert')], [1, 1], 'open Team and Staff screens reload');
  stream.stop();
  assert.equal((await deskFor('karan@educrm.test', 'Desk 12')).cookie !== '', true, 'the same password signs in');

  // A second click changes nothing and writes nothing.
  const rowsBefore = n('SELECT COUNT(*) n FROM audit');
  assert.deepEqual((await call(lead, 'POST', '/api/staff/u_c5/resume', {})).json, { ok: true, status: 'active', resumed: false });
  assert.deepEqual((await call(manager, 'POST', '/api/staff/u_c5/resume', {})).json, { ok: true, status: 'active', resumed: false });
  assert.equal(n('SELECT COUNT(*) n FROM audit'), rowsBefore);
});

test('a team lead resumes only their own team and nobody above them; resuming clears the open alert; the sample accounts can be resumed too', async () => {
  // Someone in another team, paused by the viewing rule.
  const south = (await call(manager, 'POST', '/api/staff', { name: 'Meera South', email: 'meera.south@educrm.test', role: 'counsellor', team: 'South' })).json;
  pause(south.id);
  assert.equal((await call(lead, 'POST', `/api/staff/${south.id}/resume`, {})).status, 404, 'another team does not exist as far as this lead is concerned');
  assert.equal(db.get<any>('SELECT status FROM users WHERE id=?', south.id).status, 'paused');
  assert.equal(n('SELECT COUNT(*) n FROM alerts WHERE user_id=? AND resolved_at IS NULL', south.id), 1);
  const ok = await call(manager, 'POST', `/api/staff/${south.id}/resume`, {});
  assert.deepEqual([ok.status, ok.json.resumed], [200, true]);
  assert.equal(n('SELECT COUNT(*) n FROM alerts WHERE user_id=? AND resolved_at IS NULL', south.id), 0, 'the alert card does not linger');
  assert.equal(db.get<any>('SELECT resolved_by FROM alerts WHERE user_id=?', south.id).resolved_by, 'u_manager');

  // A manager who happens to sit in the lead's team is above the lead.
  db.run("INSERT INTO users(id,name,email,role,team,pass_hash,status,paused_at,created_at) VALUES('u_m2','Second Manager','second@educrm.test','manager','North','x','paused',?,?)", Date.now(), Date.now());
  const above = await call(lead, 'POST', '/api/staff/u_m2/resume', {});
  assert.deepEqual([above.status, above.json.error], [403, 'rank']);
  assert.equal((await call(manager, 'GET', '/api/staff')).json.rows.find((r: any) => r.id === 'u_m2').canResume, true);
  assert.equal((await call(manager, 'POST', '/api/staff/u_m2/resume', {})).json.resumed, true);
  db.run("UPDATE users SET status='off' WHERE id='u_m2'");
  assert.deepEqual((await call(manager, 'POST', '/api/staff/u_m2/resume', {})).json, { ok: true, status: 'off', resumed: false }, 'an account that is switched off is not switched on this way');

  // In the demo the three sample accounts are locked against changes of role, password and status, but a pause can be lifted.
  pause('u_c1');
  const vikram = (await call(manager, 'GET', '/api/staff')).json.rows.find((r: any) => r.id === 'u_c1');
  assert.deepEqual([vikram.sample, vikram.canManage, vikram.canResume], [true, false, true]);
  assert.equal((await call(manager, 'PATCH', '/api/staff/u_c1', { status: 'active' })).json.error, 'demo_account', 'the other way back, with a new password, stays closed for a sample account');
  assert.equal((await call(lead, 'POST', '/api/staff/u_c1/resume', {})).json.resumed, true);
  assert.equal((await signIn(c1, 'counsellor@educrm.test')).status, 200, 'the shared password still works');
});

// ── Staff and setup: repeats and crafted values ────────────────────────────────────────────────────────────────────
test('adding a person, changing one and issuing a password are each one commit, and a repeat with the same key gets the first answer', async () => {
  const once = key();
  const form = { name: 'Divya Rao', email: 'divya.rao@educrm.test', role: 'counsellor', team: 'North', desk: 'Desk 21', courses: 'BBA, B.Com', once };
  let first: any;
  oneCommit(await writes(async () => { first = (await call(manager, 'POST', '/api/staff', form)).json; }), /users|audit/, 'add a person');
  const again = (await call(manager, 'POST', '/api/staff', form)).json;
  assert.ok(first.id && first.password);
  assert.deepEqual(again, first, 'the double click gets the same account and the same password');
  assert.deepEqual([n("SELECT COUNT(*) n FROM users WHERE email='divya.rao@educrm.test'"), n("SELECT COUNT(*) n FROM audit WHERE action='staff.add' AND target_id=?", first.id)], [1, 1]);
  assert.equal((await call(manager, 'POST', '/api/staff', { ...form, once: undefined })).json.error, 'email_in_use', 'without a key a second add is a second request');
  assert.equal((await call(manager, 'POST', '/api/staff', { ...form, email: 'divya.second@educrm.test' })).status, 200, 'the same key on another person is another write');

  // One change of several fields: one commit, one log row saying all of it.
  const change = { name: 'Divya R. Rao', team: 'South', desk: 'Desk 22', courses: ['MBA'], role: 'lead' };
  const w = await writes(async () => assert.deepEqual((await call(manager, 'PATCH', `/api/staff/${first.id}`, change)).json.changed, ['name', 'team', 'desk', 'courses', 'role counsellor → lead']));
  oneCommit(w, /users|sessions|audit/, 'change a person');
  assert.equal(lastAudit().detail, 'name · team · desk · courses · role counsellor → lead');
  // A change that is refused changes nothing, including the parts that would have been allowed.
  const refusedChange = await call(manager, 'PATCH', `/api/staff/${first.id}`, { name: 'Changed Anyway', role: 'manager' });
  assert.deepEqual([refusedChange.status, refusedChange.json.error], [403, 'rank']);
  assert.equal(db.get<any>('SELECT name FROM users WHERE id=?', first.id).name, 'Divya R. Rao');
  // A value of the wrong kind is left alone, not crashed on.
  for (const courses of [{ length: 1 }, 7, null, true]) {
    const r = await call(manager, 'PATCH', `/api/staff/${first.id}`, { courses });
    assert.deepEqual([r.status, r.json.changed], [200, []]);
  }
  assert.equal(db.get<any>('SELECT courses FROM users WHERE id=?', first.id).courses, '["MBA"]');
  assert.equal((await call(manager, 'POST', '/api/staff', { name: 'Odd Courses', email: 'odd.courses@educrm.test', role: 'counsellor', courses: { length: 1 } })).status, 200);
  assert.deepEqual(await call(manager, 'PATCH', `/api/staff/${first.id}`, { courses: { toString: 1 } }).then((r) => [r.status, r.json.error]), [400, 'bad_json'], 'a key that changes how a value behaves is refused before the route');

  // Switched off, then on: the double click on "switch on" shows one temporary password, the one that works.
  const off = await writes(async () => assert.equal((await call(manager, 'PATCH', `/api/staff/${first.id}`, { status: 'off' })).status, 200));
  oneCommit(off, /users|sessions|students|alerts|audit/, 'switch off');
  const onKey = key();
  const on1 = (await call(manager, 'PATCH', `/api/staff/${first.id}`, { status: 'active', once: onKey })).json;
  const on2 = (await call(manager, 'PATCH', `/api/staff/${first.id}`, { status: 'active', once: onKey })).json;
  assert.ok(on1.password);
  assert.deepEqual(on2, on1);
  const resetKey = key();
  let p1: any;
  oneCommit(await writes(async () => { p1 = (await call(manager, 'POST', `/api/staff/${first.id}/password`, { once: resetKey })).json; }), /users|sessions|audit/, 'issue a password');
  const p2 = (await call(manager, 'POST', `/api/staff/${first.id}/password`, { once: resetKey })).json;
  assert.deepEqual(p2, p1);
  assert.equal(n("SELECT COUNT(*) n FROM audit WHERE action='staff.password' AND target_id=?", first.id), 1);
  const d = await newDevice();
  const code = (await call(manager, 'POST', '/api/admin/codes', { label: 'Desk 22' })).json.code;
  d.id = (await call(null, 'POST', '/api/gate/enrol', { code, label: 'Desk 22', publicKey: d.jwk })).json.deviceId;
  assert.equal((await call(d, 'POST', '/api/auth/login', { email: 'divya.rao@educrm.test', password: p1.password })).status, 200, 'the password shown is the one stored');
});

test('setup: taking away something already gone is not an error and writes nothing; an unknown channel name is refused', async () => {
  const rows = () => n("SELECT COUNT(*) n FROM audit WHERE action='settings.change'");
  const once = key();
  const added = await call(manager, 'POST', '/api/admin/colleges', { name: 'Aravalli Institute', once });
  assert.equal(added.status, 200);
  assert.deepEqual((await call(manager, 'POST', '/api/admin/colleges', { name: 'Aravalli Institute', once })).json, added.json, 'the double click on Add');
  assert.equal((await call(manager, 'POST', '/api/admin/colleges', { name: 'aravalli institute' })).json.error, 'college_exists', 'a second add without the key is still a duplicate');
  const afterAdd = rows();
  const gone = await call(manager, 'POST', '/api/admin/colleges', { name: 'Aravalli Institute', remove: true });
  assert.ok(gone.status === 200 && !gone.json.offered.includes('Aravalli Institute'));
  const goneAgain = await call(manager, 'POST', '/api/admin/colleges', { name: 'Aravalli Institute', remove: true });
  assert.deepEqual([goneAgain.status, goneAgain.json], [200, gone.json]);
  assert.equal(rows(), afterAdd + 1, 'one log row for the removal');

  const chKey = key();
  const ch = await call(manager, 'POST', '/api/admin/channels', { label: 'Telegram', provider: 'Bot API', once: chKey });
  assert.deepEqual([ch.status, ch.json], [200, { id: 'x-telegram', label: 'Telegram' }]);
  assert.deepEqual((await call(manager, 'POST', '/api/admin/channels', { label: 'Telegram', provider: 'Bot API', once: chKey })).json, ch.json);
  assert.equal((await call(manager, 'POST', '/api/admin/channels', { label: 'Telegram' })).json.error, 'channel_exists');
  const before = rows();
  assert.deepEqual((await call(manager, 'POST', '/api/admin/channels', { remove: true, id: 'x-telegram' })).json, { removed: 'x-telegram' });
  assert.deepEqual((await call(manager, 'POST', '/api/admin/channels', { remove: true, id: 'x-telegram' })).json, { removed: 'x-telegram' });
  assert.equal(rows(), before + 1);

  for (const channel of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'walkin', '']) {
    for (const body of [{ channel, values: {} }, { channel, disconnect: true }]) {
      const r = await call(manager, 'POST', '/api/admin/channels/connect', body);
      assert.deepEqual([r.status, r.json.error], [400, 'cannot_connect_channel'], JSON.stringify(body));
    }
  }
  assert.equal(rows(), before + 1, 'none of those was logged as a change');
  const connected = await writes(async () => assert.equal((await call(manager, 'POST', '/api/admin/channels/connect', { channel: 'sms', values: { sid: 'AC123', token: 'secret-token-1234', from: '+15550001111' } })).status, 200));
  oneCommit(connected, /settings|audit/, 'connect a channel');
  assert.equal((await call(manager, 'POST', '/api/admin/channels/connect', { channel: 'sms', disconnect: true })).status, 200);
  assert.equal(auditLog.verifyChain().ok, true);
});

// ── Escalations ────────────────────────────────────────────────────────────────────────────────────────────────────
const NOTE = 'The family asks for the fee in three parts.';
test('raising, passing up and settling an escalation each reach whoever has that record open, and nobody else', async () => {
  const s = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c1' AND lost_at IS NULL AND id NOT IN (SELECT student_id FROM escalations) LIMIT 1");
  const streams = { owner: await listen(c1), lead: await listen(lead), manager: await listen(manager), other: await listen(c2) };
  // Events that follow one another inside a second reach a screen together, so each step waits that long.
  const heard = async () => { await soon(1200); return Object.values(streams).map((x) => x.count('interaction', s.id)); };
  const queues = () => Object.values(streams).map((x) => x.count('queue'));

  let raised: any;
  oneCommit(await writes(async () => { raised = await call(c1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Fee waiver or discount', note: NOTE }); }), /escalations|interactions|audit|notices/, 'raise');
  assert.deepEqual([raised.status, raised.json.level], [200, 'lead']);
  assert.deepEqual(await heard(), [1, 1, 1, 0], 'the owner, the team lead and the manager hear it; a counsellor who cannot open the record does not');
  assert.deepEqual(queues(), [1, 1, 1, 1], 'the lists still reload as before');

  let passed: any;
  oneCommit(await writes(async () => { passed = await call(lead, 'POST', `/api/escalations/${raised.json.id}/pass`, { note: 'Above my limit' }); }), /escalations|interactions|audit|notices/, 'pass up');
  assert.deepEqual([passed.status, passed.json], [200, { ok: true, level: 'manager', already: false }]);
  assert.deepEqual(await heard(), [2, 2, 2, 0]);

  let settled: any;
  oneCommit(await writes(async () => { settled = await call(manager, 'POST', `/api/escalations/${raised.json.id}/settle`, { note: 'Approved: three parts, first on admission.' }); }), /escalations|interactions|audit|notices/, 'settle');
  assert.deepEqual([settled.status, settled.json], [200, { ok: true, status: 'resolved', resolution: 'Approved: three parts, first on admission.', already: false }]);
  assert.deepEqual(await heard(), [3, 3, 3, 0]);
  assert.deepEqual(queues(), [3, 3, 3, 3]);
  const record = (await call(c1, 'GET', `/api/students/${s.id}`)).json;
  assert.equal(record.escalation.last.resolution, 'Approved: three parts, first on admission.', 'what the reloaded record shows');
  // What is logged is what was logged before: one row a step, in order.
  assert.deepEqual(db.all<any>("SELECT action, detail FROM audit WHERE target_id=? AND action IN('student.escalate','escalation.settle') ORDER BY seq", s.id).map((a) => `${a.action}: ${a.detail}`),
    ['student.escalate: To the team lead · Fee waiver or discount', 'student.escalate: To the manager · Above my limit', 'escalation.settle: Approved: three parts, first on admission.']);
  for (const x of Object.values(streams)) x.stop();
});

test('a second click on an escalation is answered with how things stand and does nothing twice', async () => {
  const s = db.get<any>("SELECT id, name FROM students WHERE owner_id='u_c1' AND lost_at IS NULL AND id NOT IN (SELECT student_id FROM escalations) LIMIT 1");
  const count = () => ({
    escalations: n('SELECT COUNT(*) n FROM escalations WHERE student_id=?', s.id), lines: n("SELECT COUNT(*) n FROM interactions WHERE student_id=? AND body LIKE 'Escalat%'", s.id),
    log: n("SELECT COUNT(*) n FROM audit WHERE target_id=? AND action IN('student.escalate','escalation.settle')", s.id), notices: n('SELECT COUNT(*) n FROM notices WHERE link=?', `/student/${s.id}`),
  });
  const once = key();
  const first = await call(c1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: NOTE, once });
  const after = count();
  assert.deepEqual([first.status, after.escalations, after.lines, after.log], [200, 1, 1, 1]);
  assert.deepEqual((await call(c1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: NOTE, once })).json, first.json, 'the same key');
  const noKey = await call(c1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: NOTE });
  assert.deepEqual([noKey.status, noKey.json], [200, first.json], 'the same escalation sent again without a key is the one that stands');
  assert.deepEqual(count(), after, 'no second row, timeline line, log row or notice');
  assert.equal((await call(c1, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: 'A different question while the first is open.' })).json.error, 'already_escalated');
  assert.equal((await call(lead, 'POST', `/api/students/${s.id}/escalate`, { reason: 'Complaint', note: NOTE })).json.error, 'already_escalated', 'someone else raising the same words is a second escalation');

  const id = first.json.id;
  assert.deepEqual((await call(lead, 'POST', `/api/escalations/${id}/pass`, {})).json, { ok: true, level: 'manager', already: false });
  const passed = count();
  assert.deepEqual((await call(lead, 'POST', `/api/escalations/${id}/pass`, {})).json, { ok: true, level: 'manager', already: true });
  assert.deepEqual(count(), passed, 'passing twice moves it once');
  assert.equal(escalate.moveUp({ ...SERVER }, escalate.findEscalation(id)!, 'Not settled within 4 hours'), false, 'the clock finds it already moved and writes nothing');
  assert.deepEqual(count(), passed);
  assert.equal((await call(lead, 'POST', `/api/escalations/${id}/settle`, { note: 'Too late for me.' })).status, 403, 'with the manager now, the lead cannot settle it');
  assert.equal((await call(c1, 'POST', `/api/escalations/${id}/pass`, {})).status, 403, 'only a team lead passes one up');

  const decided = await call(manager, 'POST', `/api/escalations/${id}/settle`, { note: 'Offer a campus visit this week.' });
  assert.equal(decided.status, 200);
  const settled = count();
  const again = await call(manager, 'POST', `/api/escalations/${id}/settle`, { note: 'A different decision typed on the second click.' });
  assert.deepEqual([again.status, again.json], [200, { ok: true, status: 'resolved', resolution: 'Offer a campus visit this week.', already: true }], 'the first decision stands');
  assert.deepEqual(count(), settled);
  assert.equal(escalate.settle({ ...SERVER, user: db.get<any>("SELECT * FROM users WHERE id='u_manager'") }, escalate.findEscalation(id)!, 'Once more'), false);
  assert.equal(escalate.findEscalation(id)!.resolution, 'Offer a campus visit this week.');
  assert.equal((await call(lead, 'POST', `/api/escalations/${id}/settle`, { note: 'Settled by someone else already.' })).status, 403, 'a decision by someone else is not theirs to repeat');
  assert.equal((await call(lead, 'POST', `/api/escalations/${id}/pass`, {})).status, 403, 'and a settled one cannot be passed up');
  assert.equal((await call(c2, 'POST', `/api/escalations/${id}/settle`, { note: 'Not mine to see.' })).status, 403);
  assert.equal((await call(lead, 'POST', '/api/escalations/esc_nothing/settle', { note: 'No such thing.' })).status, 404);
});

test('a message to a colleague sent twice with the same key is posted once; without a key every send counts', async () => {
  const sent = () => n("SELECT COUNT(*) n FROM staff_messages WHERE from_id='u_c2' AND to_id='u_lead'");
  const start = sent();
  const once = key();
  const w = await writes(async () => assert.equal((await call(c2, 'POST', '/api/chat/u_lead', { body: 'Can you look at the fee question? My number is 98765 43210.', once })).json.masked, true));
  oneCommit(w, /staff_messages|staff_seen|audit/, 'send a message');
  assert.deepEqual((await call(c2, 'POST', '/api/chat/u_lead', { body: 'Can you look at the fee question? My number is 98765 43210.', once })).json, { masked: true });
  assert.equal(sent(), start + 1, 'Enter pressed twice');
  assert.equal((await call(c2, 'POST', '/api/chat/u_lead', { body: 'A second message from the same open thread.', once })).status, 200);
  assert.equal(sent(), start + 2, 'a different message under the same key is still sent');
  await call(c2, 'POST', '/api/chat/u_lead', { body: 'ok' });
  await call(c2, 'POST', '/api/chat/u_lead', { body: 'ok' });
  assert.equal(sent(), start + 4, 'two identical messages without a key are two messages');
});

// ── Allocation ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('handing a student over is one commit; clearing the queue is one commit and one live event; a suggestion reads the candidates once', async () => {
  const boss = { ...SERVER, user: db.get<any>("SELECT * FROM users WHERE id='u_manager'") };
  const s = db.get<any>("SELECT * FROM students WHERE owner_id='u_c2' AND lost_at IS NULL AND stage<>'Enrolled' LIMIT 1");
  const to = db.get<any>("SELECT * FROM users WHERE id='u_c3'");
  const w = await writes(() => allocate.assign(boss, s, to, 'Reassigned'));
  oneCommit(w, /students|appointments|interactions|audit|notices/, 'hand over');
  assert.deepEqual([db.get<any>('SELECT owner_id FROM students WHERE id=?', s.id).owner_id, lastAudit().action, lastAudit().detail], ['u_c3', 'student.assign', 'Reassigned to Sneha Nair']);

  for (const team of [null, 'North']) {
    const pool = allocate.candidates(team);
    assert.ok(pool.length >= 2 && pool.every((p) => p.status === 'active' && p.presence !== 'away' && typeof p.load === 'number'));
    for (const course of ['MBA', 'B.Tech', 'B.Com', null]) assert.deepEqual(allocate.suggest(course, team, pool), allocate.suggest(course, team), `${course} in ${team}`);
  }
  assert.equal(allocate.suggest('MBA', null, []), null);

  const waiting = db.all<any>("SELECT id FROM students WHERE owner_id='u_c4' AND lost_at IS NULL AND stage<>'Enrolled' LIMIT 3").map((r) => r.id);
  for (const id of waiting) db.run('UPDATE students SET owner_id=NULL WHERE id=?', id);
  const queued = n('SELECT COUNT(*) n FROM students WHERE owner_id IS NULL AND lost_at IS NULL'); // with the few the sample data leaves unassigned
  assert.ok(queued >= 3);
  const stream = await listen(manager);
  const logged = n("SELECT COUNT(*) n FROM audit WHERE action='student.assign'");
  let done = 0;
  const all = await writes(() => { done = allocate.assignWaiting(boss); });
  assert.equal(done, queued);
  oneCommit(all, /students|appointments|interactions|audit|notices/, 'clear the queue');
  assert.equal(n("SELECT COUNT(*) n FROM audit WHERE action='student.assign'"), logged + queued, 'each hand-over is still logged on its own');
  assert.equal(n('SELECT COUNT(*) n FROM students WHERE owner_id IS NULL AND lost_at IS NULL'), 0);
  await soon();
  assert.equal(stream.count('queue'), 1);
  stream.stop();
});

// ── The public booking page ────────────────────────────────────────────────────────────────────────────────────────
const inZone = (t: number, zone: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(t).map((x) => [x.type, x.value]));
  return { weekday: p.weekday, date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
};
/** What the booking page must be offered: half-hour starts from 10:00 to 16:30, Monday to Saturday, at least two hours away, by the clock of `zone`. */
function assertOfficeHours(days: { day: number; slots: number[] }[], zone: string) {
  assert.ok(days.length >= 1 && days.length <= 6);
  const now = Date.now();
  for (const d of days) {
    const start = inZone(d.day, zone);
    assert.deepEqual([start.hour, start.minute], [0, 0], 'a day starts at midnight at the office');
    assert.notEqual(start.weekday, 'Sun');
    assert.ok(d.slots.length >= 1);
    for (const t of d.slots) {
      const at = inZone(t, zone);
      assert.equal(at.date, start.date, 'a time belongs to its day');
      assert.ok(at.hour >= 10 && at.hour <= 16 && (at.minute === 0 || at.minute === 30), `${at.hour}:${at.minute} is within office hours`);
      assert.ok(t > now + 2 * 3_600_000 - 5000, 'still ahead, with two hours\' notice');
    }
    assert.deepEqual(d.slots, [...new Set(d.slots)].sort((a, b) => a - b));
  }
  assert.deepEqual(days.map((d) => d.day), [...new Set(days.map((d) => d.day))].sort((a, b) => a - b));
}

test('the booking page is offered only times still ahead, by the office\'s own clock, and is told the office\'s time zone', async () => {
  const open = await call(null, 'GET', '/public/book/options', undefined, '49.36.20.1');
  assert.equal(open.status, 200);
  assert.deepEqual(Object.keys(open.json).sort(), ['colleges', 'courses', 'days', 'zone']);
  assert.equal(open.json.zone, cfg.config.zone);
  assert.equal(open.json.zone, 'Asia/Kolkata');
  assertOfficeHours(open.json.days, 'Asia/Kolkata');
  // The machine's own clock set somewhere else entirely: the same days and the same times are offered. (Times within
  // five minutes of the two-hour notice are left out of the comparison: one may drop off the list while the test runs.)
  const settled = Date.now() + 2 * 3_600_000 + 5 * 60_000;
  const offered = (days: { day: number; slots: number[] }[]) => days.map((d) => [d.day, d.slots.filter((t) => t > settled)]).filter(([, slots]) => (slots as number[]).length);
  const home = process.env.TZ;
  try {
    for (const tz of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC']) {
      process.env.TZ = tz;
      assert.notEqual(new Date(open.json.days[0].slots[0]).getHours(), inZone(open.json.days[0].slots[0], 'Asia/Kolkata').hour, 'this machine now reads another hour');
      assert.deepEqual(offered((await call(null, 'GET', '/public/book/options', undefined, '49.36.20.1')).json.days), offered(open.json.days), tz);
    }
  } finally { process.env.TZ = home; }
});

test('an office in a zone whose clocks change, on a machine set to another zone, still offers 10:00 to 16:30 its own time', () => {
  for (const [office, machine] of [['America/New_York', 'Asia/Tokyo'], ['Pacific/Auckland', 'America/Los_Angeles'], ['Europe/London', 'Asia/Kolkata']]) {
    const out = elsewhere(`
      const { config } = await import('./server/config.ts');
      process.env.TZ = ${JSON.stringify(machine)};
      process.env.PORT = '0';
      const { server } = await import('./server/index.ts');
      await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
      const got = await (await fetch('http://127.0.0.1:' + server.address().port + '/public/book/options')).json();
      console.log(JSON.stringify({ zone: config.zone, got }));
      process.exit(0);`, { EDUCRM_DEMO: '1', EDUCRM_TZ: office, TZ: '' });
    assert.deepEqual([out.zone, out.got.zone], [office, office]);
    assertOfficeHours(out.got.days, office);
  }
});

test('a booking sent twice is one booking; a mistyped number, a time that is not a time and a time not on offer each get their own answer', async () => {
  const IP = '49.36.20.2';
  const open = (await call(null, 'GET', '/public/book/options', undefined, IP)).json;
  const [startAt, later] = open.days.at(-1).slots;
  const once = key();
  const form = { name: 'Twice Booked', phone: '55500 77001', course: 'MBA', kind: 'visit', startAt, consent: true, once };
  const state = () => {
    const s = db.get<any>("SELECT id FROM students WHERE name='Twice Booked'");
    return s ? {
      appointments: n("SELECT COUNT(*) n FROM appointments WHERE student_id=? AND status<>'cancelled'", s.id), lines: n("SELECT COUNT(*) n FROM interactions WHERE student_id=? AND body LIKE '%booked for%'", s.id),
      log: n("SELECT COUNT(*) n FROM audit WHERE action='booking.create' AND target_id=?", s.id), students: n("SELECT COUNT(*) n FROM students WHERE name='Twice Booked'"),
    } : null;
  };
  let first: any;
  oneCommit(await writes(async () => { first = await call(null, 'POST', '/public/book', form, IP); }), /students|appointments|interactions|audit/, 'book');
  assert.deepEqual([first.status, first.json], [200, { ok: true, kind: 'visit', startAt }]);
  assert.deepEqual(Object.keys(first.json).sort(), ['kind', 'ok', 'startAt'], 'nothing about the student or the counsellor goes back');
  const one = { appointments: 1, lines: 1, log: 1, students: 1 };
  assert.deepEqual(state(), one);
  assert.deepEqual((await call(null, 'POST', '/public/book', form, IP)).json, first.json, 'the double click');
  // A second tab, or a retry after the answer was lost: no key, or another one, and even another kind of session.
  const tab = await call(null, 'POST', '/public/book', { ...form, once: key(), kind: 'call', phone: '+91 5550077001' }, IP);
  assert.deepEqual([tab.status, tab.json], [200, { ok: true, kind: 'visit', startAt }], 'answered with the booking that exists');
  const both = await Promise.all([1, 2].map(() => call(null, 'POST', '/public/book', { ...form, once: undefined, startAt: String(startAt) }, IP)));
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.deepEqual(state(), one, 'still one session, one timeline line, one log row');
  // The same person asking for another time is a second booking, and a real one.
  const IP2 = '49.36.20.3';
  assert.equal((await call(null, 'POST', '/public/book', { ...form, once: key(), startAt: later }, IP2)).status, 200);
  assert.deepEqual(state(), { appointments: 2, lines: 2, log: 2, students: 1 });

  // Each of the refusals below comes from an address of its own, so the limit of six in ten minutes is not what answers.
  let host = 10;
  const wrong = async (change: Record<string, unknown>) => { const r = await call(null, 'POST', '/public/book', { ...form, name: 'Never Booked', phone: '5550077002', once: undefined, ...change }, `49.36.21.${host++}`); return [r.status, r.json.error]; };
  assert.deepEqual(await wrong({ phone: '55500 7700' }), [400, 'bad_phone'], 'nine digits');
  assert.deepEqual(await wrong({ phone: 'call me' }), [400, 'bad_phone']);
  assert.deepEqual(await wrong({ phone: '' }), [400, 'bad_form'], 'no number at all is an unfinished form');
  assert.deepEqual(await wrong({ name: 'N' }), [400, 'bad_form']);
  assert.deepEqual(await wrong({ consent: false }), [400, 'consent_required']);
  for (const t of [1e17, 9007199254740993, startAt + 0.5, 'tomorrow', '', null, { length: 1 }, [startAt]]) assert.deepEqual(await wrong({ startAt: t }), [400, 'bad_time'], JSON.stringify(t));
  for (const t of [startAt + 7 * 60_000, startAt - 30 * DAY, Date.now() + 60_000, 0, -5]) assert.deepEqual(await wrong({ startAt: t }), [409, 'slot_taken'], String(t));
  assert.equal(n("SELECT COUNT(*) n FROM students WHERE name='Never Booked'"), 0);
  assert.equal(auditLog.verifyChain().ok, true);
});

test('the booking page says nothing about a session it could not have handed out: one gone by, one off the half-hour, one far ahead', async () => {
  let host = 10;
  const ask = async (phone: string, startAt: number, kind = 'call') => { const r = await call(null, 'POST', '/public/book', { name: 'Xx', phone, kind, startAt, consent: true }, `49.36.22.${host++}`); return [r.status, r.json.error ?? r.json.kind]; };
  const open = (await call(null, 'GET', '/public/book/options', undefined, '49.36.22.1')).json;
  const booked = open.days.at(-1).slots[3];
  assert.deepEqual(await ask('55500 77011', booked, 'video'), [200, 'video'], 'someone books a session on the page');
  const s = db.get<any>("SELECT id, owner_id FROM students WHERE name='Xx'");
  // Their counsellor adds three more by hand: a quarter past the hour, the same hour two weeks ago, and four weeks on.
  const byStaff = [booked + 15 * 60_000, booked - 14 * DAY, booked + 28 * DAY];
  for (const t of byStaff) db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES(?,?,?,'visit',?,30,'booked')", `apt_${randomUUID()}`, s.id, s.owner_id, t);
  const count = () => [n('SELECT COUNT(*) n FROM appointments WHERE student_id=?', s.id), n("SELECT COUNT(*) n FROM students WHERE name='Xx'"), n('SELECT COUNT(*) n FROM audit')];
  const before = count();
  for (const t of byStaff) {
    assert.deepEqual(await ask('5550077011', t), [409, 'slot_taken'], `the number that has a session at ${new Date(t).toISOString()}`);
    assert.deepEqual(await ask('5550077012', t), [409, 'slot_taken'], 'a number that has none: the same answer');
  }
  assert.deepEqual(count(), before, 'nothing was written');
  // The session the page did hand out is still given back to whoever sends that form again.
  assert.deepEqual(await ask('5550077011', booked), [200, 'video']);
  assert.deepEqual(count(), before);
});

test('a real office\'s booking page takes six bookings and sixty looks at the times in ten minutes from one address; the demo, shown to a room, takes more', async () => {
  const post = async (ip: string, change = {}) => { const r = await call(null, 'POST', '/public/book', { name: 'Limit Test', phone: '5550077009', kind: 'visit', consent: true, startAt: 5, ...change }, ip); return r.status; };
  const { config } = await import('../server/config.ts');
  config.demo = false;
  try {
    const IP = '49.36.20.6';
    for (let i = 0; i < 9; i++) assert.equal(await post(IP, { phone: '1' }), 400, 'a mistyped number uses up nothing');
    const posts: number[] = [];
    for (let i = 0; i < 7; i++) posts.push(await post(IP));
    assert.deepEqual(posts, [409, 409, 409, 409, 409, 409, 429]);
    const looks: number[] = [];
    for (let i = 0; i < 61; i++) looks.push((await call(null, 'GET', '/public/book/options', undefined, IP)).status);
    assert.deepEqual([looks.filter((x) => x === 200).length, looks.at(-1)], [60, 429]);
  } finally { config.demo = true; }
  const room: number[] = [];
  for (let i = 0; i < 20; i++) room.push(await post('49.36.20.7'));
  assert.ok(room.every((x) => x === 409), 'the twentieth visitor on one network is not turned away');
});
