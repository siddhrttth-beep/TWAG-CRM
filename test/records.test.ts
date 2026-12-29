// Student records and everything done on one: no half-saved edits, no doubled writes, no value that breaks a row,
// calls that can always be ended, a timeline that opens in pages and overview figures that add up.
// The server runs in this process against a throwaway database; requests are signed the way the browser signs them.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-records-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';

const OFFICE = '10.1.1.5';
const DAY = 86_400_000;
let base = '';
let server: import('node:http').Server;
let db: typeof import('../server/db.ts');
let auditLog: typeof import('../server/audit.ts');
let cfg: typeof import('../server/config.ts');
let students: typeof import('../server/students.ts');
let crypto: typeof import('../server/crypto.ts');

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string };
const subtle = globalThis.crypto.subtle;
async function newDevice(): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '' };
}
/** The headers a registered device sends: its id, a timestamp, a one-time nonce and a signature over the request. */
async function sign(d: Device | null, method: string, path: string, raw = '') {
  const headers: Record<string, string> = { 'x-test-ip': OFFICE };
  if (raw) headers['content-type'] = 'application/json';
  if (d?.id) {
    const ts = String(Date.now());
    const nonce = randomUUID();
    const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  if (d?.cookie) headers.cookie = d.cookie;
  return headers;
}
async function call(d: Device | null, method: string, path: string, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const res = await fetch(base + path, { method, headers: await sign(d, method, path, raw), body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set && d) d.cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}

const desk = await newDevice(); // the counsellor, Vikram Singh (u_c1, team North)
const boss = await newDevice(); // the manager
const lead = await newDevice(); // the team lead of North

let serial = 0;
const nextPhone = () => `61${String(++serial).padStart(8, '0')}`;
/** A new student of the counsellor's, with a number on file and consent for every channel. The office lets one person
 *  add 30 entries in ten minutes, and this file stays under that: a test that needs many should add them as the lead. */
async function student(extra: Record<string, unknown> = {}): Promise<string> {
  const r = await call(desk, 'POST', '/api/students', { name: `Records Check ${String.fromCharCode(65 + (serial % 26))}`, phone: nextPhone(), consent: true, ...extra });
  assert.equal(r.status, 200, r.text);
  return r.json.id;
}
const stored = (id: string) => db.get<any>('SELECT * FROM students WHERE id=?', id);
const logged = (id: string, action: string) => db.all<any>('SELECT * FROM audit WHERE target_id=? AND action=? ORDER BY seq', id, action);
const entries = (id: string, where = '1=1') => db.all<any>(`SELECT * FROM interactions WHERE student_id=? AND ${where} ORDER BY at, rowid`, id);
const key = () => randomUUID();
const soon = (ms = 80) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  auditLog = await import('../server/audit.ts');
  students = await import('../server/students.ts');
  crypto = await import('../server/crypto.ts');
  server = (await import('../server/index.ts')).server;
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  for (const [d, label, email] of [[desk, 'Desk 03', 'counsellor@educrm.test'], [boss, 'Desk 01', 'manager@educrm.test'], [lead, 'Desk 07', 'lead@educrm.test']] as const) {
    d.id = (await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label, publicKey: d.jwk })).json.deviceId;
    assert.equal((await call(d, 'POST', '/api/auth/login', { email, password: cfg.config.demoPassword })).status, 200);
  }
});
after(() => server.close());

test('a time that could never be read back is refused, and the record stays readable', async () => {
  const id = await student();
  const far = Date.now() + 6 * 366 * DAY;
  for (const nextDueAt of [9007199254740993, 1e17, -1e17, 1.5, 'tomorrow', { length: 1 }, [1], true, 0, far]) {
    const r = await call(desk, 'PATCH', `/api/students/${id}`, { nextStep: 'Call back', nextDueAt });
    assert.deepEqual([r.status, r.json.error, r.json.field], [400, 'bad_time', 'nextDueAt'], `nextDueAt ${JSON.stringify(nextDueAt)}`);
  }
  assert.equal(stored(id).next_step, null, 'a refused step is not half saved');
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).status, 200);

  // Left out, the step is due tomorrow, as before. A time a little in the past is a time: an overdue step can be recorded.
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { nextStep: 'Call back' })).status, 200);
  assert.ok(Math.abs(stored(id).next_due_at - (Date.now() + DAY)) < 5000);
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { nextStep: 'Call back', nextDueAt: null })).status, 200);
  const past = Date.now() - 1000;
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { nextStep: 'Call back', nextDueAt: past })).status, 200);
  assert.equal(stored(id).next_due_at, past);

  // Moving the due date of the step that is there follows the same rule.
  for (const nextDueAt of [1e17, 9007199254740993, { length: 1 }]) assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { nextDueAt })).json.error, 'bad_time');
  assert.equal(stored(id).next_due_at, past);
  const later = Date.now() + 2 * DAY;
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { nextDueAt: String(later) })).status, 200, 'a whole number sent as text is a number');
  assert.equal(stored(id).next_due_at, later);
  assert.equal(db.get<any>('SELECT typeof(next_due_at) t FROM students WHERE id=?', id).t, 'integer');
  for (const who of [desk, boss]) assert.equal((await call(who, 'GET', `/api/students/${id}`)).status, 200);
  assert.equal((await call(desk, 'GET', '/api/today')).status, 200);

  // A booking with a time no calendar reaches is left out of "upcoming" rather than read: the record still opens.
  const at = Date.now() + DAY;
  for (const [apt, startAt] of [['apt_records_soon', at], ['apt_records_never', Date.now() + 6 * 366 * DAY]] as const) db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES(?,?,'u_c1','call',?,30,'booked')", apt, id, startAt);
  const record = await call(desk, 'GET', `/api/students/${id}`);
  db.run("DELETE FROM appointments WHERE id='apt_records_never'");
  assert.deepEqual([record.status, record.json.upcoming.map((a: any) => a.id)], [200, ['apt_records_soon']]);
});

test('amounts and lengths that are objects, lists or nonsense are refused or set aside, never a server error', async () => {
  const id = await student();
  for (const feeQuoted of [{ length: 1 }, [5], 'lots', -1, 50_000_001, true]) {
    const r = await call(desk, 'PATCH', `/api/students/${id}`, { feeQuoted });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_amount'], `feeQuoted ${JSON.stringify(feeQuoted)}`);
  }
  for (const amount of [{ length: 1 }, [5], 'lots', 0, -20, 50_000_001, null, true]) {
    const r = await call(desk, 'POST', `/api/students/${id}/payments`, { amount });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_amount'], `amount ${JSON.stringify(amount)}`);
  }
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 0);

  // How long a visit took is a detail, not a reason to refuse the visit: nonsense is kept as "not recorded".
  for (const [minutes, kept] of [[{ length: 1 }, 0], [[30], 0], ['45', 45], [1e9, 1440], [-5, 0], [30.4, 30]] as const) {
    const r = await call(desk, 'POST', `/api/students/${id}/visit`, { purpose: 'Saw the labs', minutes });
    assert.equal(r.status, 200, `minutes ${JSON.stringify(minutes)}`);
    assert.equal(JSON.parse(db.get<any>('SELECT meta FROM interactions WHERE id=?', r.json.id).meta).minutes, kept);
  }

  // Keys named like parts of every object, and whole fields sent as objects, are just values that match nothing.
  const odd = { __proto__: { stage: 'Enrolled' }, constructor: 'x', stage: { length: 1 }, lost: { reason: { length: 1 }, note: ['x'] }, course: { a: 1 }, done: {}, nextStep: ['x'] };
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, JSON.parse(JSON.stringify(odd)))).status, 200);
  assert.deepEqual([stored(id).stage, stored(id).lost_reason], ['New', 'Other'], 'an unknown reason is recorded as Other, and the stage is untouched');
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { reopen: true })).status, 200);
  for (const [path, body] of [['send', { channel: 'constructor', body: { length: 1 } }], ['send', { channel: 'whatsapp', body: ['hello'] }], ['note', { body: { length: 1 } }], ['consent', { channels: { length: 3 } }], ['reveal', { field: [], reason: {} }]] as const) {
    const r = await call(desk, 'POST', `/api/students/${id}/${path}`, body);
    assert.ok(r.status >= 200 && r.status < 500, `${path} ${JSON.stringify(body)} answered ${r.status}`);
  }
  assert.equal((await call(desk, 'POST', '/api/students', { name: { length: 1 }, consent: true })).json.error, 'name_required');
  assert.equal((await call(desk, 'POST', '/api/students', [1, 2, 3])).status, 400);

  // The list page number is a whole number between 1 and 400, whatever is asked for.
  for (const [asked, page] of [['1.5', 1], ['abc', 1], ['-3', 1], ['1e99', 400], ['2', 2]] as const) {
    const r = await call(boss, 'GET', `/api/students?page=${asked}`);
    assert.deepEqual([r.status, r.json.page], [200, page], `page=${asked}`);
  }
});

test('a time handed to the timeline that no calendar can show becomes now', async () => {
  const id = await student();
  for (const at of [1e17, -1e17, 9007199254740993, Number.NaN]) students.addInteraction({ studentId: id, channel: 'note', direction: 'internal', kind: 'note', body: 'From a provider', at, quiet: true });
  const rows = entries(id, "kind='note'");
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r: any) => Math.abs(r.at - Date.now()) < 5000));
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).status, 200);
});

test('an edit that is refused changes nothing, and the same edit corrected is saved whole and logged', async () => {
  const id = await student();
  const edit = { stage: 'Contacted', nextStep: 'Send the brochure', intake: 'July 2027', marks: '88%, CBSE', collegeAdvised: 'Thar School of Business' };
  const refused = await call(desk, 'PATCH', `/api/students/${id}`, { ...edit, feeQuoted: 99_999_999 });
  assert.deepEqual([refused.status, refused.json.error], [400, 'bad_amount']);
  const s = stored(id);
  assert.deepEqual([s.stage, s.next_step, s.next_due_at, s.intake, s.marks, s.college_advised, s.fee_quoted], ['New', null, null, null, null, null, null], 'no part of a refused edit is stored');
  assert.equal(entries(id).length, 0, 'and nothing is written on the timeline');
  assert.equal(logged(id, 'student.edit').length + logged(id, 'student.stage').length, 0);

  const saved = await call(desk, 'PATCH', `/api/students/${id}`, { ...edit, feeQuoted: 85_000 });
  assert.equal(saved.status, 200);
  const t = stored(id);
  assert.deepEqual([t.stage, t.next_step, t.intake, t.marks, t.college_advised, t.fee_quoted], ['Contacted', 'Send the brochure', 'July 2027', '88%, CBSE', 'Thar School of Business', 85_000]);
  assert.deepEqual(logged(id, 'student.stage').map((a: any) => a.detail), ['New → Contacted']);
  assert.deepEqual(logged(id, 'student.edit').map((a: any) => a.detail), ['Changed: next step, intake, marks, college advised, fee quoted']);
  assert.deepEqual(entries(id).map((i: any) => i.body), ['Moved to Contacted', 'Advised Thar School of Business']);

  // A field that is too long is named, with its limit, and the rest of that save is not kept either.
  const long = await call(desk, 'PATCH', `/api/students/${id}`, { city: 'Jaipur', nextStep: 'x'.repeat(161) });
  assert.deepEqual([long.status, long.json.error, long.json.field, long.json.max], [400, 'too_long', 'nextStep', 160]);
  assert.equal(stored(id).city, null);
  const closing = await call(desk, 'PATCH', `/api/students/${id}`, { city: 'Jaipur', lost: { reason: 'Fees too high', note: 'n'.repeat(201) } });
  assert.deepEqual([closing.json.error, closing.json.field, closing.json.max], ['too_long', 'note', 200]);
  assert.deepEqual([stored(id).city, stored(id).lost_at], [null, null]);

  // The form sends every field back. A value already on the record is never the reason a save is refused.
  const old = 'A course name that reached the record through a channel with no limit on its length';
  db.run('UPDATE students SET course=? WHERE id=?', old, id);
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { course: old, city: 'Jaipur' })).status, 200);
  assert.deepEqual([stored(id).course, stored(id).city], [old, 'Jaipur']);
  assert.equal(logged(id, 'student.edit').at(-1).detail, 'Changed: city');
  assert.equal(auditLog.verifyChain().ok, true);
});

test('a save is one transaction: if any part of it fails, none of it is kept', async () => {
  const id = await student();
  // Stand-in for a fault half way through a save: the access log refuses this one kind of row.
  db.db.exec("CREATE TEMP TRIGGER refuse_edit BEFORE INSERT ON main.audit WHEN NEW.action='student.edit' BEGIN SELECT RAISE(ABORT, 'refused for the test'); END");
  const keep = console.error;
  console.error = () => {}; // the server reports the fault it was handed; that report is not this test's result
  try {
    const r = await call(desk, 'PATCH', `/api/students/${id}`, { stage: 'Counselled', done: true, city: 'Udaipur', lost: { reason: 'Fees too high' } });
    assert.equal(r.status, 500);
  } finally {
    console.error = keep;
    db.db.exec('DROP TRIGGER refuse_edit');
  }
  const s = stored(id);
  assert.deepEqual([s.stage, s.city, s.lost_at], ['New', null, null], 'the stage move that came before the failing row was undone with it');
  assert.equal(entries(id).length, 0);
  assert.equal(logged(id, 'student.stage').length, 0);
  assert.equal((await call(desk, 'PATCH', `/api/students/${id}`, { stage: 'Counselled', city: 'Udaipur' })).status, 200);
  assert.deepEqual([stored(id).stage, stored(id).city], ['Counselled', 'Udaipur']);
  assert.equal(auditLog.verifyChain().ok, true);
});

test('a write sent twice with the same key is carried out once; the same write without a key is two writes', async () => {
  const id = await student();
  const twice = async (who: Device, method: string, path: string, body: Record<string, unknown>) => {
    const once = key();
    const [a, b] = [await call(who, method, path, { ...body, once }), await call(who, method, path, { ...body, once })];
    assert.deepEqual([a.status, b.status], [200, 200], `${method} ${path}: ${a.text} ${b.text}`);
    assert.deepEqual(b.json, a.json, `${method} ${path}: the repeat gets the first answer`);
    return a.json;
  };

  // Payments. A double click records one; a real second instalment of the same sum, by the same hand, is recorded.
  const pay = { amount: 12_345, kind: 'Seat booking', mode: 'UPI' };
  const paid = await twice(desk, 'POST', `/api/students/${id}/payments`, pay);
  assert.deepEqual(db.all<any>('SELECT id FROM payments WHERE student_id=?', id).map((p: any) => p.id), [paid.id]);
  assert.equal(logged(id, 'payment.record').length, 1);
  assert.equal((await call(desk, 'POST', `/api/students/${id}/payments`, pay)).status, 200);
  assert.equal((await call(desk, 'POST', `/api/students/${id}/payments`, pay)).status, 200);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 3, 'identical payments without a key are all kept');
  // The key belongs to the person who sent it: the same key from someone else is their own write.
  const shared = key();
  await call(desk, 'POST', `/api/students/${id}/payments`, { ...pay, once: shared });
  await call(boss, 'POST', `/api/students/${id}/payments`, { ...pay, once: shared });
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 5);
  // Too short to be a key: treated as no key at all.
  await call(desk, 'POST', `/api/students/${id}/payments`, { ...pay, once: 'abc' });
  await call(desk, 'POST', `/api/students/${id}/payments`, { ...pay, once: 'abc' });
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 7);
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).json.fees.received, 7 * 12_345);
  // The same record spelt with an escape in the address is the same address: the repeat is still seen.
  const spelt = key();
  const plain = await call(desk, 'POST', `/api/students/${id}/payments`, { ...pay, once: spelt });
  const escaped = await call(desk, 'POST', `/api/students/${id.replace('_', '%5F')}/payments`, { ...pay, once: spelt });
  assert.deepEqual([plain.status, escaped.status, escaped.json], [200, 200, plain.json]);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 8);

  // A manager voids one entry; a second click on Void gets the first answer, not "not found".
  await twice(boss, 'POST', `/api/payments/${paid.id}/void`, { reason: 'Entered twice' });
  assert.equal(logged(id, 'payment.void').length, 1);

  await twice(desk, 'POST', `/api/students/${id}/note`, { body: 'Father will decide by Friday' });
  assert.equal(entries(id, "kind='note'").length, 1);
  assert.equal(logged(id, 'note.add').length, 1);

  await twice(desk, 'POST', `/api/students/${id}/visit`, { purpose: 'Toured the hostel', minutes: 30 });
  assert.equal(entries(id, "kind='visit'").length, 1);

  const sent = await twice(desk, 'POST', `/api/students/${id}/send`, { channel: 'whatsapp', body: 'The brochure is on its way.' });
  assert.deepEqual(entries(id, "kind='message'").map((i: any) => i.id), [sent.id]);
  assert.equal(logged(id, 'message.send').length, 1);

  const video = await twice(desk, 'POST', `/api/students/${id}/video`, {});
  assert.match(video.room, /^https:\/\//);
  assert.equal(entries(id, "kind='session'").length, 1);

  await twice(desk, 'PATCH', `/api/students/${id}`, { nextStep: 'Call the father', nextDueAt: Date.now() + DAY });
  assert.deepEqual(logged(id, 'student.edit').map((a: any) => a.detail), ['Changed: next step']);
  await twice(desk, 'PATCH', `/api/students/${id}`, { done: true });
  assert.deepEqual(entries(id).map((i: any) => i.body).filter((b: string) => b.startsWith('Done:')), ['Done: Call the father']);

  // A new student: one record, one log row, however many times the form arrives.
  const before = db.get<any>('SELECT COUNT(*) n FROM students').n;
  const made = await twice(desk, 'POST', '/api/students', { name: 'Twice Clicked', phone: nextPhone(), consent: true, source: 'Walk-in', purpose: 'Asked about fees' });
  assert.equal(made.existing, false);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM students').n, before + 1);
  assert.equal(logged(made.id, 'student.create').length, 1);
  assert.equal(entries(made.id, "kind='visit'").length, 1);
});

test('marking a booked visitor as arrived twice adds one visit and says it was already done', async () => {
  const id = await student();
  const at = new Date(); at.setHours(12, 0, 0, 0);
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_records_visit',?,'u_c1','visit',?,30,'booked')", id, at.getTime());
  const first = await call(desk, 'POST', '/api/walkins/arrive/apt_records_visit', {});
  assert.deepEqual([first.status, first.json], [200, { ok: true, arrived: true, already: false }]);
  // The second click, and a colleague at the other desk a moment later.
  for (const who of [desk, lead]) assert.deepEqual((await call(who, 'POST', '/api/walkins/arrive/apt_records_visit', {})).json, { ok: true, arrived: true, already: true });
  assert.deepEqual(entries(id, "channel='walkin'").map((i: any) => i.body), ['Arrived for the booked campus visit']);
  assert.equal(logged(id, 'walkin.arrive').length, 1);
  assert.equal((await call(desk, 'GET', '/api/walkins/today')).json.expected.find((e: any) => e.id === 'apt_records_visit').arrived, true);
  // With a key, the repeat gets the first answer.
  const other = await student();
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_records_keyed',?,'u_c1','visit',?,30,'booked')", other, at.getTime());
  const once = key();
  for (let i = 0; i < 2; i++) assert.deepEqual((await call(desk, 'POST', '/api/walkins/arrive/apt_records_keyed', { once })).json, { ok: true, arrived: true, already: false });
  assert.equal(entries(other, "channel='walkin'").length, 1);
});

test('bookings that start at the same time are listed in the order they were made, whichever index finds them', async () => {
  // Three of the counsellor's students, booked for a visit at the same moment. They are booked in the opposite order
  // to the one an index by owner and stage reads students in, so a list that followed the students would show it.
  const three = db.all<any>("SELECT id FROM students WHERE owner_id='u_c1' AND lost_at IS NULL ORDER BY stage DESC, rowid DESC LIMIT 3").map((s: any) => s.id);
  const at = Date.now();
  const booked = three.map((_: string, i: number) => `apt_records_tie_${i}`);
  three.forEach((id: string, i: number) => db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES(?,?,'u_c1','visit',?,30,'booked')", booked[i], id, at));
  const mine = (rows: any[]) => rows.map((r) => r.id).filter((id) => booked.includes(id));
  const listed = async () => {
    const lists: string[][] = [];
    for (const who of [desk, lead, boss]) lists.push(mine((await call(who, 'GET', '/api/walkins/today')).json.expected));
    for (const who of [desk, boss]) lists.push(mine((await call(who, 'GET', '/api/today')).json.schedule));
    return lists;
  };
  assert.deepEqual(await listed(), Array(5).fill(booked));
  // With an index on students by owner and one on bookings by student, SQLite would rather walk the students. The
  // lists must not follow it: the same rows, in the same order.
  db.run('CREATE INDEX IF NOT EXISTS students_load ON students(owner_id, stage, lost_at)');
  db.run('CREATE INDEX IF NOT EXISTS appointments_student ON appointments(student_id, start_at)');
  assert.deepEqual(await listed(), Array(5).fill(booked));
});

test('reveals are never treated as repeats, and the time on screen follows the manager\'s setting', async () => {
  const id = await student();
  const ask = { field: 'phone', reason: 'Parent asked for a call back today', once: key() };
  for (let i = 0; i < 3; i++) assert.equal((await call(boss, 'POST', `/api/students/${id}/reveal`, ask)).status, 200);
  assert.equal(logged(id, 'contact.reveal').length, 3, 'each look is its own entry in the access log, key or no key');
  const left = [];
  for (let i = 0; i < 2; i++) left.push((await call(lead, 'POST', `/api/students/${id}/reveal`, ask)).json.left);
  assert.equal(left[0] - left[1], 1, 'and each look by a team lead counts against the day');

  for (const seconds of [10, 45, 20]) {
    assert.equal((await call(boss, 'POST', '/api/admin/limits', { revealSeconds: seconds })).status, 200);
    assert.equal((await call(boss, 'GET', `/api/students/${id}`)).json.reveal.seconds, seconds);
    assert.equal((await call(boss, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'Checking the screen timer' })).json.hideAfterMs, seconds * 1000);
  }

  // A counsellor's attempt is logged as blocked whatever else is wrong with it; a reason that is too long is said to be.
  const blocked = await call(desk, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'r'.repeat(300) });
  assert.equal(blocked.status, 403);
  assert.equal(logged(id, 'contact.reveal').at(-1).result, 'blocked');
  const long = await call(boss, 'POST', `/api/students/${id}/reveal`, { field: 'phone', reason: 'r'.repeat(201) });
  assert.deepEqual([long.status, long.json.error, long.json.field, long.json.max], [400, 'too_long', 'reason', 200]);
});

test('a mobile number that was typed but is not one is refused; no number at all is still allowed', async () => {
  const count = () => db.get<any>('SELECT COUNT(*) n FROM students').n;
  const n = count();
  for (const phone of ['98765 4321', '----------', '98765-43210-1', '555001234567', '+91 12345', 'call me', { length: 1 }, [9876543210], true]) {
    const r = await call(lead, 'POST', '/api/students', { name: 'Mistyped Number', phone, consent: true });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_phone'], `phone ${JSON.stringify(phone)}`);
  }
  const mail = await call(lead, 'POST', '/api/students', { name: 'Mistyped Address', email: 'asha.example.com', consent: true });
  assert.deepEqual([mail.status, mail.json.error], [400, 'bad_email']);
  assert.equal(count(), n, 'nothing was created');

  // The ways people write a real number all come to the same ten digits.
  for (const [typed, digits] of [['+91 61900 00001', '6190000001'], ['061900-00002', '6190000002'], ['0091 6190000003', '6190000003'], ['(61900) 00004', '6190000004'], [6190000005, '6190000005']] as const) {
    const r = await call(lead, 'POST', '/api/students', { name: 'Typed With Care', phone: typed, consent: true });
    assert.equal(r.status, 200, `${typed}: ${r.text}`);
    assert.equal(crypto.unseal(stored(r.json.id).phone_enc), digits);
  }
  // Found again by the number however it is typed, so the same person is not entered twice.
  assert.equal((await call(lead, 'POST', '/api/students', { name: 'Typed With Care', phone: '+91-61900-00001', consent: true })).json.existing, true);
  for (const body of [{ name: 'No Number Given', consent: true }, { name: 'No Number Given', phone: '', email: '', consent: true }, { name: 'No Number Given', phone: '   ', consent: true }, { name: 'Only An Address', email: ' Asha@Example.com ', consent: true }]) {
    const r = await call(lead, 'POST', '/api/students', body);
    assert.equal(r.status, 200, r.text);
    assert.equal(stored(r.json.id).phone_enc, null);
  }

  // Correcting today's walk-in follows the same rule, and a correction that is refused changes nothing.
  const walkin = await call(desk, 'POST', '/api/students', { name: 'Walk In Records', phone: nextPhone(), consent: true, source: 'Walk-in', purpose: 'Asked about the hostel' });
  const visit = (await call(desk, 'GET', '/api/walkins/today')).json.rows.find((r: any) => r.studentId === walkin.json.id);
  const was = stored(walkin.json.id);
  for (const phone of ['98765 4321', '----------', { length: 1 }]) {
    const r = await call(desk, 'PATCH', `/api/walkins/visits/${visit.id}`, { purpose: 'Came for the form', name: 'Renamed Visitor', course: 'B.Tech', phone });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_phone'], `phone ${JSON.stringify(phone)}`);
  }
  const taken = await call(desk, 'PATCH', `/api/walkins/visits/${visit.id}`, { purpose: 'Came for the form', name: 'Renamed Visitor', phone: '6190000001' });
  assert.deepEqual([taken.status, taken.json.error], [409, 'phone_on_file']);
  const long = await call(desk, 'PATCH', `/api/walkins/visits/${visit.id}`, { name: 'Renamed Visitor', purpose: 'p'.repeat(501) });
  assert.deepEqual([long.json.error, long.json.field, long.json.max], ['too_long', 'purpose', 500]);
  const now = stored(walkin.json.id);
  assert.deepEqual([now.name, now.course, now.phone_mask], [was.name, was.course, was.phone_mask], 'the name sent with a refused number was not saved on its own');
  assert.equal(db.get<any>('SELECT body FROM interactions WHERE id=?', visit.id).body, 'Asked about the hostel');
  assert.equal(logged(walkin.json.id, 'walkin.edit').length, 0);
  const fixed = await call(desk, 'PATCH', `/api/walkins/visits/${visit.id}`, { purpose: 'Came for the form', name: 'Renamed Visitor', phone: '+91 61900 00099' });
  assert.deepEqual(fixed.json.changed, ['reason', 'name', 'mobile number']);
  assert.equal(crypto.unseal(stored(walkin.json.id).phone_enc), '6190000099');
  assert.deepEqual(logged(walkin.json.id, 'walkin.edit').map((a: any) => a.detail), ['Corrected the reason, name, mobile number']);
});

test('a call in progress comes back with the record, is the same call when Call is pressed again, and can always be ended', async () => {
  const id = await student();
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).json.call, null);
  const started = await call(desk, 'POST', `/api/students/${id}/call`, {});
  assert.equal(started.status, 200);
  assert.deepEqual(Object.keys(started.json).sort(), ['id', 'started', 'state']);
  assert.equal(started.json.state, 'ringing');
  assert.ok(Math.abs(started.json.started - Date.now()) < 5000);

  // After a reload the caller's screen is told about the call. Someone else looking at the record is not: it is not theirs to end.
  assert.deepEqual((await call(desk, 'GET', `/api/students/${id}`)).json.call, started.json);
  assert.equal((await call(boss, 'GET', `/api/students/${id}`)).json.call, null);

  // Call pressed again, with a key or without: the same call, and one row.
  assert.deepEqual((await call(desk, 'POST', `/api/students/${id}/call`, {})).json, started.json);
  assert.deepEqual((await call(desk, 'POST', `/api/students/${id}/call`, { once: key() })).json, started.json);
  assert.equal(entries(id, "kind='call'").length, 1);
  assert.equal(logged(id, 'call.start').length, 1);
  // The manager ringing the same student is a different call.
  const theirs = await call(boss, 'POST', `/api/students/${id}/call`, {});
  assert.notEqual(theirs.json.id, started.json.id);
  assert.equal((await call(desk, 'POST', `/api/calls/${theirs.json.id}/end`, { seconds: 5 })).status, 404, 'only the caller ends a call');
  assert.equal((await call(boss, 'POST', `/api/calls/${theirs.json.id}/end`, { seconds: { length: 1 }, notes: ['x'] })).status, 200, 'a length that is not a number ends the call as not answered');
  assert.equal(db.get<any>('SELECT status FROM interactions WHERE id=?', theirs.json.id).status, 'no-answer');

  // Notes that are too long are refused before the call is closed, so they can be shortened and sent again.
  const long = await call(desk, 'POST', `/api/calls/${started.json.id}/end`, { seconds: 65, notes: 'n'.repeat(2001) });
  assert.deepEqual([long.status, long.json.error, long.json.field, long.json.max], [400, 'too_long', 'notes', 2000]);
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).json.call.id, started.json.id);
  const once = key();
  for (let i = 0; i < 2; i++) assert.equal((await call(desk, 'POST', `/api/calls/${started.json.id}/end`, { seconds: 65, notes: 'Spoke to the father', once })).status, 200, 'a second click on End gets the first answer');
  const row = db.get<any>('SELECT status, body, meta FROM interactions WHERE id=?', started.json.id);
  assert.deepEqual([row.status, row.body, JSON.parse(row.meta).durationSec], ['completed', 'Spoke to the father', 65]);
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).json.call, null);
  assert.equal((await call(desk, 'POST', `/api/calls/${started.json.id}/end`, { seconds: 65 })).status, 404, 'without a key, a call that is over cannot be ended again');

  // Call pressed after that one ended is a new call, even from a page that sends the key it sent before.
  const again = key();
  const next = (await call(desk, 'POST', `/api/students/${id}/call`, { once: again })).json;
  assert.notEqual(next.id, started.json.id);
  assert.equal((await call(desk, 'POST', `/api/calls/${next.id}/end`, { seconds: 10 })).status, 200);
  const third = (await call(desk, 'POST', `/api/students/${id}/call`, { once: again })).json;
  assert.ok(third.id !== next.id && third.state === 'ringing', 'never an answer that names a call already over');
  assert.equal((await call(desk, 'POST', `/api/calls/${third.id}/end`, { seconds: 0 })).status, 200);

  // A student with no number, or who has not agreed to calls, is not rung, and the refusal is in the access log.
  const silent = (await call(desk, 'POST', '/api/students', { name: 'No Number Here', consent: true })).json.id;
  assert.deepEqual([(await call(desk, 'POST', `/api/students/${silent}/call`, {})).status, (await call(desk, 'GET', `/api/students/${silent}`)).json.call], [409, null]);
  assert.equal((await call(desk, 'POST', `/api/students/${id}/consent`, { channels: ['whatsapp'] })).status, 200);
  const refused = await call(desk, 'POST', `/api/students/${id}/call`, { once: key() });
  assert.deepEqual([refused.status, refused.json.error], [409, 'no_consent']);
  assert.equal(logged(id, 'call.start').at(-1).result, 'blocked');
});

test('two people signed in to one account each ring and end their own call', async () => {
  const id = await student();
  // A second visitor on the public demo: their own browser, so their own device, signed in to the same sample account.
  const other = await newDevice();
  other.id = (await call(null, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: 'Visitor two', publicKey: other.jwk })).json.deviceId;
  assert.equal((await call(other, 'POST', '/api/auth/login', { email: 'counsellor@educrm.test', password: cfg.config.demoPassword })).status, 200);
  const open = async (who: Device) => (await call(who, 'GET', `/api/students/${id}`)).json;

  const mine = (await call(desk, 'POST', `/api/students/${id}/call`, {})).json;
  assert.equal((await open(other)).call, null, 'a call placed on another screen is not offered on this one');
  const theirs = (await call(other, 'POST', `/api/students/${id}/call`, {})).json;
  assert.equal(theirs.state, 'ringing');
  assert.notEqual(theirs.id, mine.id, 'the second person gets a call of their own');
  assert.deepEqual([(await open(desk)).call, (await open(other)).call], [mine, theirs], 'each screen is told about its own call');
  // Call pressed again on either screen is still that screen's call.
  assert.deepEqual((await call(desk, 'POST', `/api/students/${id}/call`, {})).json, mine);
  assert.deepEqual((await call(other, 'POST', `/api/students/${id}/call`, {})).json, theirs);
  assert.equal(entries(id, "kind='call'").length, 2);
  assert.equal(logged(id, 'call.start').length, 2);

  // Which screen placed a call is kept on the server: both calls are on the timeline, neither with a device on it.
  const seen = await call(other, 'GET', `/api/students/${id}`);
  const shown = seen.json.timeline.filter((i: any) => i.kind === 'call');
  assert.deepEqual(shown.map((i: any) => [i.status, i.meta]), [['ringing', { durationSec: 0 }], ['ringing', { durationSec: 0 }]]);
  assert.ok(!seen.text.includes(desk.id) && !seen.text.includes(other.id));

  // Each ends their own call, the second caller first, and both sets of notes are kept.
  assert.equal((await call(other, 'POST', `/api/calls/${theirs.id}/end`, { seconds: 12, notes: 'Asked about hostel fees' })).status, 200);
  assert.deepEqual([(await open(desk)).call, (await open(other)).call], [mine, null], 'ending one call leaves the other in progress');
  assert.equal((await call(desk, 'POST', `/api/calls/${mine.id}/end`, { seconds: 40, notes: 'Wants a campus visit on Friday' })).status, 200);
  assert.deepEqual(entries(id, "kind='call'").map((i: any) => [i.id, i.status, i.body]),
    [[mine.id, 'completed', 'Wants a campus visit on Friday'], [theirs.id, 'completed', 'Asked about hostel fees']]);
  assert.equal((await open(desk)).call, null);
});
test('a call nobody ended is closed as not answered once it is older than any call can be', async () => {
  const id = await student();
  const left = (await call(desk, 'POST', `/api/students/${id}/call`, {})).json;
  assert.equal(students.endStaleCalls(), 0, 'a call that may still be going on is left alone');
  assert.equal(students.endStaleCalls(Date.now() + students.CALL_MAX_MS - 60_000), 0);
  db.run('UPDATE interactions SET at=? WHERE id=?', Date.now() - students.CALL_MAX_MS - 60_000, left.id);

  // Before the next sweep it is already not "in progress": the record does not offer it and Call starts a new one.
  assert.equal((await call(desk, 'GET', `/api/students/${id}`)).json.call, null);
  const fresh = (await call(desk, 'POST', `/api/students/${id}/call`, {})).json;
  assert.notEqual(fresh.id, left.id);

  const stream = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: await sign(desk, 'GET', '/api/events'), signal: stream.signal });
  let heard = '';
  const reading = (async () => { try { for await (const chunk of res.body!) heard += Buffer.from(chunk).toString('utf8'); } catch { /* stopped below */ } })();
  await soon();
  assert.equal(students.endStaleCalls(), 1);
  await soon();
  stream.abort();
  await reading;
  assert.ok(heard.includes(id), 'screens showing that record are told, so "Calling" goes away');
  assert.deepEqual(entries(id, "kind='call'").map((i: any) => [i.id, i.status]), [[left.id, 'no-answer'], [fresh.id, 'ringing']]);
  assert.equal((await call(desk, 'POST', `/api/calls/${fresh.id}/end`, { seconds: 30 })).status, 200);
});

test('each field says how long it may be, with its name and its limit', async () => {
  const id = await student();
  const cases: [string, string, Record<string, unknown>, string, number][] = [
    ['POST', `/api/students/${id}/send`, { channel: 'whatsapp', body: 'm'.repeat(4001) }, 'body', 4000],
    ['POST', `/api/students/${id}/send`, { channel: 'email', body: 'Hello', subject: 's'.repeat(161) }, 'subject', 160],
    ['POST', `/api/students/${id}/note`, { body: 'n'.repeat(2001) }, 'body', 2000],
    ['POST', `/api/students/${id}/visit`, { purpose: 'p'.repeat(501) }, 'purpose', 500],
    ['POST', `/api/students/${id}/payments`, { amount: 500, note: 'r'.repeat(81) }, 'note', 80],
    ['POST', '/api/students', { name: 'n'.repeat(81), consent: true }, 'name', 80],
    ['POST', '/api/students', { name: 'Long Details', consent: true, course: 'c'.repeat(61) }, 'course', 60],
    ['POST', '/api/students', { name: 'Long Details', consent: true, source: 'Walk-in', purpose: 'p'.repeat(501) }, 'purpose', 500],
    ['PATCH', `/api/students/${id}`, { marks: 'm'.repeat(61) }, 'marks', 60],
    ['PATCH', `/api/students/${id}`, { bestTime: 'b'.repeat(61) }, 'bestTime', 60],
  ];
  const n = entries(id).length;
  for (const [method, path, body, field, max] of cases) {
    const r = await call(desk, method, path, body);
    assert.deepEqual([r.status, r.json.error, r.json.field, r.json.max], [400, 'too_long', field, max], `${method} ${path} ${field}`);
  }
  assert.equal(entries(id).length, n, 'nothing was recorded');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM payments WHERE student_id=?', id).n, 0);
  // Exactly at the limit is fine, and spaces around the text do not count.
  assert.equal((await call(desk, 'POST', `/api/students/${id}/send`, { channel: 'whatsapp', body: `  ${'m'.repeat(4000)}  ` })).status, 200);
  assert.equal((await call(desk, 'POST', `/api/students/${id}/note`, { body: 'n'.repeat(2000) })).status, 200);
});

test('a long timeline opens on its newest hundred entries and pages back to the first', async () => {
  const id = await student();
  const short = (await call(desk, 'GET', `/api/students/${id}`)).json;
  assert.deepEqual([short.timeline, short.earlier], [[], null], 'a record with little on it looks as it always did');
  // 250 entries; several share a millisecond, also across the edges of a page, so the order has to hold there too.
  const t0 = Date.now() - 400 * 60_000;
  db.tx(() => { for (let i = 0; i < 250; i++) db.run("INSERT INTO interactions(id,student_id,channel,direction,kind,body,meta,status,actor_id,at) VALUES(?,?,'whatsapp',?,'message',?,'{}','delivered','u_c1',?)", `int_rec_${String(i).padStart(3, '0')}`, id, i % 2 ? 'in' : 'out', `Message ${i}`, t0 + Math.floor(i / 7) * 60_000); });
  const all = entries(id).map((i: any) => i.id);
  assert.equal(all.length, 250);

  const first = (await call(desk, 'GET', `/api/students/${id}`)).json;
  assert.equal(first.timeline.length, students.TIMELINE_PAGE);
  assert.deepEqual(first.timeline.map((i: any) => i.id), all.slice(150), 'the newest hundred, oldest first');
  assert.equal(first.earlier, all[150]);
  assert.ok(first.student && first.fees && first.reveal, 'with everything else the record screen reads');

  const second = await call(desk, 'GET', `/api/students/${id}?before=${first.earlier}`);
  assert.deepEqual(Object.keys(second.json).sort(), ['earlier', 'timeline'], 'an earlier page is the entries and the next cursor, nothing more');
  assert.deepEqual(second.json.timeline.map((i: any) => i.id), all.slice(50, 150));
  const third = (await call(desk, 'GET', `/api/students/${id}?before=${second.json.earlier}`)).json;
  assert.deepEqual(third.timeline.map((i: any) => i.id), all.slice(0, 50));
  assert.equal(third.earlier, null, 'the first entry has been reached');
  assert.ok(third.timeline.every((i: any) => i.meta && !('to' in i.meta) && typeof i.body === 'string'));

  assert.equal((await call(desk, 'GET', `/api/students/${id}?before=int_nothing_here`)).status, 404);
  const other = await student();
  assert.equal((await call(desk, 'GET', `/api/students/${other}?before=${first.earlier}`)).status, 404, 'a cursor belongs to its own record');
  // Paging is still reading the record: someone who may not open it gets nothing.
  const theirs = db.get<any>("SELECT s.id, i.id entry FROM students s JOIN interactions i ON i.student_id=s.id WHERE s.owner_id='u_c2' LIMIT 1");
  assert.equal((await call(desk, 'GET', `/api/students/${theirs.id}?before=${theirs.entry}`)).status, 403);
});

test('the overview figures match the same counts made one at a time, for each role', async () => {
  const now = Date.now();
  const d = new Date(); d.setHours(0, 0, 0, 0);
  const today = d.getTime();
  const month = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const scopes: [Device, string, string, string[]][] = [
    [desk, 'counsellor', 's.owner_id=?', ['u_c1']],
    [lead, 'lead', '(s.owner_id IS NULL OR s.owner_id IN (SELECT id FROM users WHERE team=?))', ['North']],
    [boss, 'manager', '1=1', []],
  ];
  for (const [who, role, scope, p] of scopes) {
    const r = await call(who, 'GET', '/api/overview');
    assert.equal(r.status, 200);
    const o = r.json;
    const count = (where: string, ...more: number[]) => db.get<any>(`SELECT COUNT(*) n FROM students s WHERE ${scope} AND ${where}`, ...p, ...more).n;
    const due = "s.waiting_since IS NULL AND s.next_due_at<? AND s.stage<>'Enrolled' AND s.lost_at IS NULL";
    assert.deepEqual([o.role, o.zone], [role, cfg.config.zone]);
    assert.equal(o.waiting, count('s.waiting_since IS NOT NULL AND s.lost_at IS NULL'), `${role}: waiting`);
    const oldest = db.get<any>(`SELECT MIN(s.waiting_since) t FROM students s WHERE ${scope} AND s.waiting_since IS NOT NULL AND s.lost_at IS NULL`, ...p).t;
    assert.ok(oldest ? Math.abs(o.oldestWaitMs - (now - oldest)) < 5000 : o.oldestWaitMs === null, `${role}: oldest wait`);
    assert.equal(o.dueToday, count(due, today + DAY), `${role}: due today`);
    assert.equal(o.overdue, count(due, today), `${role}: overdue`);
    assert.equal(o.open, count("s.stage<>'Enrolled' AND s.lost_at IS NULL"), `${role}: open`);
    assert.equal(o.enrolled, count('s.enrolled_at>=?', month), `${role}: enrolled`);
    assert.equal(o.new7, count('s.created_at>=?', now - 7 * DAY), `${role}: new in 7 days`);
    assert.equal(o.prev7, count('s.created_at>=? AND s.created_at<?', now - 14 * DAY, now - 7 * DAY), `${role}: the 7 days before`);
    assert.deepEqual(o.stages, ['New', 'Contacted', 'Counselled', 'Applied', 'Offer', 'Enrolled'].map((stage) => ({ stage, n: db.get<any>(`SELECT COUNT(*) n FROM students s WHERE ${scope} AND s.lost_at IS NULL AND s.stage=?`, ...p, stage).n })), `${role}: stages`);
    assert.deepEqual(o.days, Array.from({ length: 14 }, (_, i) => { const day = today - (13 - i) * DAY; return { day, n: count('s.created_at>=? AND s.created_at<?', day, day + DAY) }; }), `${role}: the 14 days`);
    const channels = new Map(db.all<any>(`SELECT i.channel, COUNT(*) n FROM interactions i JOIN students s ON s.id=i.student_id WHERE ${scope} AND i.at>=? AND i.direction<>'internal' AND i.kind<>'system' GROUP BY i.channel`, ...p, now - 7 * DAY).map((c: any) => [c.channel, c.n]));
    assert.deepEqual(o.channels.map((c: any) => c.n), o.channels.map((c: any) => channels.get(c.channel) || 0), `${role}: channels`);
    assert.ok(o.days.some((x: any) => x.n > 0) && o.stages.some((x: any) => x.n > 0) && o.channels.some((x: any) => x.n > 0), `${role}: the figures are not all zero`);
    if (role === 'counsellor') { assert.equal(o.security, undefined); continue; }
    assert.equal(o.unassigned, count('s.owner_id IS NULL AND s.lost_at IS NULL'), `${role}: unassigned`);
    const team = role === 'lead' ? "AND (a.actor_id IS NULL OR a.role='manager' OR a.actor_id IN (SELECT id FROM users WHERE team='North'))" : '';
    const log = (where: string) => db.get<any>(`SELECT COUNT(*) n FROM audit a WHERE a.at>=? AND ${where} ${team}`, today).n;
    assert.deepEqual([o.security.blocked, o.security.reveals], [log("a.result='blocked'"), log("a.action='contact.reveal' AND a.result='allowed'")], `${role}: today's log counts`);
    assert.ok(o.security.blocked > 0 && o.security.reveals > 0, 'earlier tests left both kinds of row');
  }
  // The week's walk-ins on the walk-in screen are counted the same way for each role.
  for (const [who, role, scope, p] of scopes) {
    const week = db.get<any>(`SELECT COUNT(*) n FROM interactions i JOIN students s ON s.id=i.student_id WHERE i.channel='walkin' AND i.kind='visit' AND i.at>=? AND ${scope}`, today - 6 * DAY, ...p).n;
    assert.equal((await call(who, 'GET', '/api/walkins/today')).json.week, week, `${role}: walk-ins this week`);
    assert.ok(week > 0);
  }
});

test('the record names the office time zone, and a change can also be told to one person who can no longer see it', async () => {
  const id = await student();
  const r = (await call(desk, 'GET', `/api/students/${id}`)).json;
  assert.equal(r.zone, cfg.config.zone);
  assert.deepEqual([r.call, r.earlier], [null, null]);

  const theirs = db.get<any>("SELECT id FROM students WHERE owner_id='u_c2' LIMIT 1").id; // not the counsellor's to open
  const stream = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: await sign(desk, 'GET', '/api/events'), signal: stream.signal });
  let heard = '';
  const reading = (async () => { try { for await (const chunk of res.body!) heard += Buffer.from(chunk).toString('utf8'); } catch { /* stopped below */ } })();
  await soon();
  students.tellStudent(theirs);
  await soon();
  assert.ok(!heard.includes(theirs), 'someone who may not open a record does not hear its id');
  students.tellStudent(theirs, 'u_lead');
  await soon();
  assert.ok(!heard.includes(theirs), 'nor when somebody else is the one named');
  students.tellStudent(theirs, 'u_c1');
  await soon();
  stream.abort();
  await reading;
  assert.match(heard, new RegExp(`event: interaction\\ndata: [^\\n]*${theirs}`), 'the previous owner named by the caller is told once more, so their screen lets go of it');
});

// ── What each screen is told ────────────────────────────────────────────────────────────────────────────────
test('a student is found by their full number however it is typed, and part of a number finds nobody', async () => {
  const phone = nextPhone();
  const id = await student({ phone });
  const found = async (q: string) => (await call(desk, 'GET', `/api/students?q=${encodeURIComponent(q)}`)).json.rows.map((r: any) => r.id);
  for (const q of [phone, `+91 ${phone}`, `91${phone}`, `0091${phone}`, `0${phone}`, `${phone.slice(0, 5)} ${phone.slice(5)}`, `(+91) ${phone.slice(0, 5)}-${phone.slice(5)}`]) assert.deepEqual(await found(q), [id], q);
  for (const q of [phone.slice(0, 9), phone.slice(4), `${phone}9`]) assert.deepEqual(await found(q), [], q);
});

test('a video session says how the link was sent, or that it was not', async () => {
  const video = async (channels: string[]) => {
    const id = await student();
    assert.equal((await call(desk, 'POST', `/api/students/${id}/consent`, { channels })).status, 200);
    const r = await call(desk, 'POST', `/api/students/${id}/video`, {});
    assert.equal(r.status, 200, r.text);
    assert.match(r.json.room, /^https:/);
    return { via: r.json.sentVia, messages: entries(id, "kind='message'").length };
  };
  const sent = await video(['sms']);
  assert.ok(sent.via && sent.messages === 1, JSON.stringify(sent));
  assert.deepEqual(await video(['call', 'email']), { via: null, messages: 0 }, 'with no consent for either channel nothing goes out, and the screen is told so');
});

test('a walk-in registered by a team lead says whether a counsellor has it', async () => {
  const walkIn = async () => (await call(lead, 'POST', '/api/students', { name: 'Asked At The Desk', phone: nextPhone(), consent: true, source: 'Walk-in' })).json;
  assert.equal((await call(boss, 'POST', '/api/team/auto-assign', { on: false })).status, 200);
  const waiting = await walkIn();
  assert.deepEqual([waiting.assigned, stored(waiting.id).owner_id], [false, null]);
  assert.equal((await call(boss, 'POST', '/api/team/auto-assign', { on: true })).status, 200);
  const given = await walkIn();
  assert.equal(given.assigned, !!stored(given.id).owner_id);
  assert.equal(given.assigned, true);
});

test('a screen that failed is written to the access log as itself, not as a blocked copy', async () => {
  const detail = `The today screen stopped: ${key()}`;
  assert.equal((await call(desk, 'POST', '/api/client-event', { type: 'error', detail })).status, 200);
  const row = db.get<any>("SELECT * FROM audit WHERE action='screen.error' ORDER BY seq DESC LIMIT 1");
  assert.deepEqual([row?.detail, row?.result], [detail, 'allowed']);
});

test('ending a call again after its answer was lost gives the same answer and keeps one set of notes', async () => {
  const id = await student();
  const rung = (await call(desk, 'POST', `/api/students/${id}/call`, {})).json;
  const body = { seconds: 40, notes: 'Wants the fee in two parts.', once: key() };
  for (let i = 0; i < 2; i++) assert.equal((await call(desk, 'POST', `/api/calls/${rung.id}/end`, body)).status, 200);
  assert.deepEqual(entries(id, "kind='call'").map((i: any) => [i.status, i.body]), [['completed', body.notes]]);
});
