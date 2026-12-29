// Who is let in and who is locked out: registration, sign-in, the viewing limits that pause someone, the hosted demo's
// gentler rules for its shared sample sign-ins, and the daily rebuild of the demo data.
// The server runs in this process against a throwaway database; requests are signed the way the browser signs them.
// `hosted(true)` turns on the switch that only the public demo sets (EDUCRM_DEMO_ROAMING); every rule is checked with
// it on and with it off, because a real office must keep the strict behaviour.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';

process.env.EDUCRM_DEMO = '1';
delete process.env.EDUCRM_DEMO_ROAMING;
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-policy-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';

let base = '';
let server: import('node:http').Server;
let db: typeof import('../server/db.ts');
let cfg: typeof import('../server/config.ts');
let pol: typeof import('../server/policy.ts');
let perimeter: typeof import('../server/perimeter.ts');
let seed: typeof import('../server/seed.ts');
let secrets: typeof import('../server/crypto.ts');
let net: typeof import('../server/net.ts');
let core: typeof import('../server/routes-core.ts');
let types: typeof import('../server/types.ts');

const hosted = (on: boolean) => { cfg.config.demoRoaming = on; };
const MIN = 60_000, HOUR = 3_600_000, DAY = 24 * HOUR;

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string; ip: string };
const subtle = globalThis.crypto.subtle;
type Opts = { ip?: string; cookie?: string };
/** The headers a registered device sends: its id, a timestamp, a one-time nonce and a signature over the request. */
async function sign(d: Device | null, method: string, path: string, raw = '', o: Opts = {}) {
  const headers: Record<string, string> = { 'x-test-ip': o.ip || d?.ip || '10.1.1.5' };
  if (raw) headers['content-type'] = 'application/json';
  if (d && d.id) {
    const ts = String(Date.now());
    const nonce = randomUUID();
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
  const res = await fetch(base + path, { method, headers: await sign(d, method, path, raw, o), body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set && d) d.cookie = set.split(';')[0];
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}
let addresses = 0;
/** An address nothing else in this file has used, so every count starts from nothing. */
const freshIp = () => { addresses++; return `10.${40 + Math.floor(addresses / 250)}.7.${(addresses % 250) + 1}`; };
const enrol = (d: Device | null, ip: string, body: unknown) => call(d, 'POST', '/api/gate/enrol', body, { ip });
/** A new browser: a key pair, registered from `ip` with the reviewer code. */
async function browser(ip = freshIp(), label = 'Laptop'): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const d: Device = { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '', ip };
  const r = await enrol(null, ip, { code: cfg.config.demoEnrolCode, label, publicKey: d.jwk });
  assert.equal(r.status, 200, `registers from ${ip}: ${r.text}`);
  d.id = r.json.deviceId;
  return d;
}
const signIn = (d: Device, email: string, password = cfg.config.demoPassword) => call(d, 'POST', '/api/auth/login', { email, password });
async function signedIn(email: string, ip = freshIp(), label = 'Laptop') {
  const d = await browser(ip, label);
  assert.equal((await signIn(d, email)).status, 200, `${email} signs in`);
  return d;
}
/** Opens a live stream and collects what arrives. `ended` settles when the server closes it. */
async function listen(d: Device) {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: await sign(d, 'GET', '/api/events'), signal: stop.signal });
  const got = { status: res.status, text: '', closed: false, stop: () => stop.abort(), ended: Promise.resolve() };
  if (res.status !== 200) { await res.body?.cancel(); return got; }
  const reader = res.body!.getReader();
  got.ended = (async () => {
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; got.text += Buffer.from(value).toString('utf8'); } got.closed = true; } catch { /* stopped by the test */ }
  })();
  return got;
}
const soon = (ms = 60) => new Promise((r) => setTimeout(r, ms));
/** Waits until something is true, for as long as a held-back live update can take to arrive. */
async function until(check: () => boolean, ms = 3000) { for (const end = performance.now() + ms; !check() && performance.now() < end;) await soon(20); return check(); }
const within = (p: Promise<unknown>, ms = 2000) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
const status = (userId: string) => db.get<any>('SELECT status FROM users WHERE id=?', userId).status;
const rows = (deviceId: string, action: string, result = 'allowed') => db.get<any>('SELECT COUNT(*) n FROM audit WHERE device_id=? AND action=? AND result=?', deviceId, action, result).n;
const counted = (deviceId: string) => rows(deviceId, 'students.list') + rows(deviceId, 'students.search');
const mine = () => db.all<any>("SELECT id FROM students WHERE owner_id='u_c1' ORDER BY id").map((r) => r.id as string);
/** Opens records one after another; returns how many opened and the answer that stopped it, if one did. */
async function open(d: Device, ids: string[]) {
  let opened = 0;
  for (const id of ids) {
    const r = await call(d, 'GET', `/api/students/${id}`);
    if (r.status !== 200) return { opened, stopped: r };
    opened++;
  }
  return { opened, stopped: null };
}
/** Asks for list pages one after another, starting at `from`. */
async function page(d: Device, from: number, to: number) {
  for (let p = from; p <= to; p++) {
    const r = await call(d, 'GET', `/api/students?page=${p}`);
    if (r.status !== 200) return { last: p, stopped: r };
  }
  return { last: to, stopped: null };
}
const search = (d: Device, q: string) => call(d, 'GET', `/api/students?${new URLSearchParams({ q })}`); // encoded as the browser encodes it

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  pol = await import('../server/policy.ts');
  perimeter = await import('../server/perimeter.ts');
  seed = await import('../server/seed.ts');
  secrets = await import('../server/crypto.ts');
  net = await import('../server/net.ts');
  types = await import('../server/types.ts');
  server = (await import('../server/index.ts')).server;
  core = await import('../server/routes-core.ts');
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(() => { mock.timers.reset(); server.close(); server.closeAllConnections(); });

// ── Registering a device ─────────────────────────────────────────────────────────────────────────────────────────

test('a correct code is never refused because other people at the same address registered', async () => {
  hosted(false);
  const room = freshIp();
  const first = await browser(room, 'Judge 1');
  for (let i = 2; i <= 12; i++) await browser(room, `Judge ${i}`); // twelve browsers behind one address; the eleventh used to get 429
  // A browser that is already registered asking again changes nothing and counts for nothing.
  for (let i = 0; i < 15; i++) assert.equal((await enrol(first, room, { code: cfg.config.demoEnrolCode, publicKey: first.jwk })).status, 200);
  await browser(room, 'One more');
});

test('ten wrong codes from one address and it is refused before the code is looked at', async () => {
  hosted(false);
  const ip = freshIp();
  const probe = await browser(freshIp()); // only for its public key
  for (let i = 0; i < 10; i++) {
    const r = await enrol(null, ip, { code: `GUESS-${i}`, publicKey: probe.jwk });
    assert.deepEqual([r.status, r.json.error], [403, 'bad_code'], `wrong code ${i + 1} is answered as wrong`);
  }
  const guess = await enrol(null, ip, { code: 'GUESS-11', publicKey: probe.jwk });
  assert.deepEqual([guess.status, guess.json.error], [429, 'slow_down']);
  // In an office the right code is refused as well until the window ends: a guesser must not learn that it guessed right.
  const right = await enrol(null, ip, { code: cfg.config.demoEnrolCode, publicKey: probe.jwk });
  assert.deepEqual([right.status, right.json.error], [429, 'slow_down']);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE ip=? AND action='device.enrol' AND result='blocked'", ip).n, 10, 'refused tries past the limit are not written to the log');
  await browser(freshIp()); // another address is not affected
});

test('hosted demo: one visitor sending wrong codes does not stop the room from registering', async () => {
  hosted(true);
  const manager = await signedIn('manager@educrm.test');
  const oneTime = (await call(manager, 'POST', '/api/admin/codes', { label: 'Front desk' })).json.code;
  const room = freshIp();
  const probe = await browser(freshIp());
  for (let i = 0; i < 10; i++) assert.equal((await enrol(null, room, { code: `GUESS-${i}`, publicKey: probe.jwk })).status, 403);
  await browser(room, 'Another visitor'); // the code printed on the sign-in screen is public: there is nothing to guess
  assert.equal((await enrol(null, room, { code: 'GUESS-11', publicKey: probe.jwk })).status, 429, 'more guesses are still refused');
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const secret = await enrol(null, room, { code: oneTime, publicKey: await subtle.exportKey('jwk', keys.publicKey) });
  assert.equal(secret.status, 429, 'a code that is not public is not looked at either');
  hosted(false);
});

test('accepted registrations from one address have a ceiling, so the device list cannot be flooded', async () => {
  hosted(false);
  const ip = freshIp();
  for (let i = 0; i < 60; i++) await browser(ip, `Flood ${i}`);
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const r = await enrol(null, ip, { code: cfg.config.demoEnrolCode, publicKey: await subtle.exportKey('jwk', keys.publicKey) });
  assert.deepEqual([r.status, r.json.error], [429, 'slow_down']);
  await browser(freshIp()); // someone elsewhere still registers
});

test('hosted demo: a device not seen for a day is removed, never one with a live session; an office keeps its devices', async () => {
  const gone = await browser();
  const working = await signedIn('counsellor@educrm.test');
  const recent = await browser();
  const old = Date.now() - 2 * DAY;
  db.run('UPDATE devices SET last_seen_at=?, enrolled_at=? WHERE id IN(?,?)', old, old, gone.id, working.id);
  const left = () => db.all<any>('SELECT id FROM devices WHERE id IN(?,?,?)', gone.id, working.id, recent.id).map((r) => r.id).sort();
  hosted(false);
  assert.deepEqual(perimeter.tidyHostedDemo(), { networks: 0, devices: 0 });
  assert.equal(left().length, 3, 'an office keeps every device until a manager removes it');
  hosted(true);
  assert.equal(perimeter.tidyHostedDemo().devices, 1);
  assert.deepEqual(left(), [working.id, recent.id].sort());
  assert.equal((await call(working, 'GET', '/api/me')).status, 200, 'the browser with a live session still works');
  assert.equal((await call(gone, 'GET', '/api/me')).status, 403, 'the removed one has to register again');
  hosted(false);
});

// ── Sign-in ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('office rule: five wrong passwords lock that email for the whole address, right password included', async () => {
  hosted(false);
  const ip = freshIp();
  const [x, y] = [await browser(ip), await browser(ip)];
  for (let i = 0; i < 5; i++) assert.equal((await signIn(x, 'lead@educrm.test', 'wrong')).status, 401);
  assert.deepEqual([(await signIn(x, 'lead@educrm.test')).status, (await signIn(y, 'lead@educrm.test')).status], [429, 429]);
  assert.equal((await signIn(y, 'manager@educrm.test')).status, 200, 'another email is not locked');
});

test('hosted demo: wrong passwords on a sample sign-in lock that browser only; any other account keeps the office rule', async () => {
  hosted(true);
  const ip = freshIp();
  const [x, y] = [await browser(ip), await browser(ip)];
  for (let i = 0; i < 5; i++) assert.equal((await signIn(x, 'lead@educrm.test', 'wrong')).status, 401);
  const locked = await signIn(x, 'lead@educrm.test');
  assert.deepEqual([locked.status, locked.json.error], [429, 'slow_down']);
  assert.equal((await signIn(y, 'lead@educrm.test')).status, 200, 'the next visitor in the room signs in');
  // rahul@educrm.test is a seeded colleague, not one of the three published sign-ins: address and email, as in an office.
  for (let i = 0; i < 5; i++) assert.equal((await signIn(x, 'rahul@educrm.test', 'wrong')).status, 401);
  assert.equal((await signIn(y, 'rahul@educrm.test')).status, 429);
  hosted(false);
});

test('one browser cannot keep failing by trying a new email each time', async () => {
  hosted(false);
  const ip = freshIp();
  const [x, y] = [await browser(ip), await browser(ip)];
  for (let i = 0; i < 20; i++) assert.equal((await signIn(x, `nobody${i}@educrm.test`, 'wrong')).status, 401);
  const r = await signIn(x, 'nobody-else@educrm.test', 'wrong');
  assert.deepEqual([r.status, r.json.error], [429, 'slow_down']);
  assert.equal((await signIn(y, 'manager@educrm.test')).status, 200, 'another browser at the same address is not held back');
  // Successful sign-ins are not counted: a visitor switching between the sample accounts never reaches the limit.
  for (let i = 0; i < 25; i++) assert.equal((await signIn(y, i % 2 ? 'manager@educrm.test' : 'lead@educrm.test')).status, 200);
});

test('the counters behind the limits stay inside their bounds; a ceiling for everyone and a count of wrong guesses are never pushed out by a flood', async () => {
  hosted(false);
  // Someone has used up their wrong codes, and a browser its failed sign-ins.
  const guesser = freshIp();
  const probe = await browser();
  for (let i = 0; i < 10; i++) assert.equal((await enrol(null, guesser, { code: `GUESS-${i}`, publicKey: probe.jwk })).status, 403);
  for (let i = 0; i < 20; i++) assert.equal((await signIn(probe, `nobody${i}@educrm.test`, 'wrong')).status, 401);

  // Then a flood of keys of the kind a public page makes for each new address: more than that map remembers.
  pol.rateLimit('probe:all', 1, 10 * MIN);
  for (let i = 0; i <= 20_000; i++) pol.rateLimit(`flood:10.0.0.${i}`, 1, 10 * MIN);
  assert.throws(() => pol.rateLimit('flood:10.0.0.20000', 1, 10 * MIN), /slow_down/, 'the newest key is still counted');
  assert.throws(() => pol.rateLimit('probe:all', 1, 10 * MIN), /slow_down/, 'the ceiling across all clients survived the flood');
  assert.doesNotThrow(() => pol.rateLimit('flood:10.0.0.0', 1, 10 * MIN), 'the oldest key was dropped to make room');
  // Guesses are counted apart, so the flood let nobody start guessing again.
  const again = await enrol(null, guesser, { code: 'GUESS-AGAIN', publicKey: probe.jwk });
  assert.deepEqual([again.status, again.json.error], [429, 'slow_down'], 'the address is still refused before its code is looked at');
  assert.equal((await signIn(probe, 'nobody-else@educrm.test', 'wrong')).status, 429, 'and the browser is still held back');
  // That count has a bound of its own, which only other wrong codes and failed sign-ins can fill.
  assert.throws(() => pol.enrolTry(guesser, 'GUESS'), /slow_down/);
  for (let i = 0; i < 10_000; i++) pol.enrolRefused(`172.21.${Math.floor(i / 250)}.${(i % 250) + 1}`);
  assert.doesNotThrow(() => pol.enrolTry(guesser, 'GUESS'), 'ten thousand other addresses with wrong codes made room');
  assert.throws(() => { pol.enrolRefused('172.21.39.250'); pol.enrolRefused('172.21.39.250'); for (let i = 0; i < 9; i++) pol.enrolRefused('172.21.39.250'); }, /slow_down/, 'the newest is still counted');

  for (let i = 0; i < 5; i++) pol.loginFailed('first|someone@example.com');
  assert.equal(pol.loginAllowed('first|someone@example.com'), false);
  for (let i = 0; i < 10_000; i++) pol.loginFailed(`addr${i}|x@example.com`);
  for (let i = 0; i < 5; i++) pol.loginFailed('last|someone@example.com');
  assert.equal(pol.loginAllowed('last|someone@example.com'), false, 'a recent lock holds');
  assert.equal(pol.loginAllowed('first|someone@example.com'), true, 'the oldest entry made room');

  // Only a wrong password leaves something behind. Tries that end any other way (here: the server was too busy to
  // check them) cost the sender nothing, so they must not be able to fill the map and push a lock out of it.
  const from = (ip: string, deviceId: string) => ({ ip, office: true, device: { id: deviceId, label: 'Probe' }, user: null }) as any;
  for (let i = 0; i < 5; i++) pol.signInTry(from('10.99.0.1', 'dev_guesser'), 'victim@example.com', undefined).checked(false);
  assert.throws(() => pol.signInTry(from('10.99.0.1', 'dev_other'), 'victim@example.com', undefined), /slow_down/, 'locked for that address');
  for (let i = 0; i <= 10_000; i++) pol.signInTry(from('10.99.0.2', 'dev_flood'), `someone${i}@example.com`, undefined).checked();
  pol.signInTry(from('10.99.0.3', 'dev_third'), 'someone@example.com', undefined).checked(false); // a wrong password elsewhere: the one thing that makes room for itself
  assert.throws(() => pol.signInTry(from('10.99.0.1', 'dev_other'), 'victim@example.com', undefined), /slow_down/, 'and still locked');
});

test('password hashing runs off the main thread, two at a time with a short line, and keeps the stored format', async () => {
  const stored = await secrets.hashPasswordAsync('Correct-Horse-9');
  assert.match(stored, /^scrypt\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/);
  assert.equal(secrets.checkPassword('Correct-Horse-9', stored), true, 'the start-up check reads a hash made while serving');
  assert.equal(await secrets.checkPasswordAsync('Correct-Horse-9', secrets.hashPassword('Correct-Horse-9')), true, 'and the other way round');
  assert.equal(await secrets.checkPasswordAsync('wrong', stored), false);
  assert.equal(await secrets.checkPasswordAsync('anything', secrets.decoyHash()), false);
  assert.equal(await secrets.checkPasswordAsync('x', 'not-a-hash'), false);

  // Forty at once: two run, thirty wait, the rest are told "busy" at once. Meanwhile the health check is answered.
  let done = 0;
  const burst = Array.from({ length: 40 }, () => secrets.checkPasswordAsync('Correct-Horse-9', stored).then((ok) => { done++; return ok; }, (e) => e));
  const health = await fetch(`${base}/public/time`);
  const doneAtHealth = done;
  const results = await Promise.all(burst);
  assert.equal(health.status, 200);
  assert.ok(doneAtHealth < 16, `the health check was answered while hashes were still running (${doneAtHealth} of 32 done)`);
  assert.equal(results.filter((r) => r === true).length, 32);
  const busy = results.filter((r) => r instanceof types.HttpError);
  assert.equal(busy.length, 8);
  assert.deepEqual([busy[0].status, busy[0].code], [503, 'busy']);
  assert.equal(await secrets.checkPasswordAsync('Correct-Horse-9', stored), true, 'the line is free again afterwards');
});

test('sign-ins that arrive together all get in; one that finds the line full is told "busy" and is not a failed try', async () => {
  hosted(false);
  const people = await Promise.all(Array.from({ length: 8 }, () => browser()));
  assert.deepEqual((await Promise.all(people.map((d) => signIn(d, 'counsellor@educrm.test')))).map((r) => r.status), Array(8).fill(200));

  const d = await browser();
  const stored = secrets.hashPassword('x');
  const line = Array.from({ length: 32 }, () => secrets.checkPasswordAsync('x', stored)); // fills both places and the whole line
  const refused = await signIn(d, 'manager@educrm.test');
  assert.deepEqual([refused.status, refused.json], [503, { error: 'busy' }]);
  await Promise.all(line);
  for (let i = 0; i < 4; i++) assert.equal((await signIn(d, 'manager@educrm.test', 'wrong')).status, 401);
  assert.equal((await signIn(d, 'manager@educrm.test')).status, 200, 'the busy answer did not use up a try: this is the fifth');
});

test('sign-ins to one account that arrive together from one address: none is told "too many tries", and wrong ones still cannot pass five', async () => {
  hosted(false);
  const ip = freshIp();
  const room = await Promise.all(Array.from({ length: 8 }, () => browser(ip)));
  // Eight people press "Sign in" at the same moment with the right password. Five are checked at once; a try that
  // finds five under way is told "busy", which costs it nothing, and gets in a moment later.
  const together = await Promise.all(room.map((d) => signIn(d, 'rahul@educrm.test')));
  for (const r of together) assert.ok(r.status === 200 || (r.status === 503 && r.json.error === 'busy'), `${r.status} ${r.text}`);
  assert.ok(together.filter((r) => r.status === 200).length >= 5);
  for (const [i, r] of together.entries()) if (r.status !== 200) assert.equal((await signIn(room[i], 'rahul@educrm.test')).status, 200, 'in at the next try');
  // One browser sending the same right sign-in eight times at once is the same case.
  const one = await Promise.all(Array.from({ length: 8 }, () => signIn(room[0], 'rahul@educrm.test')));
  assert.deepEqual(one.map((r) => r.status).filter((x) => x !== 200 && x !== 503), []);
  assert.equal((await signIn(room[0], 'rahul@educrm.test')).status, 200);

  // Twenty wrong passwords at the same moment: five are checked and refused, the others never reach a check, and
  // then the email is locked for that address, right password included.
  const [x, y] = [await browser(ip), await browser(ip)];
  const wrong = await Promise.all(Array.from({ length: 20 }, (_, i) => signIn(i % 2 ? x : y, 'lead@educrm.test', 'wrong')));
  assert.equal(wrong.filter((r) => r.status === 401).length, 5);
  assert.deepEqual(wrong.map((r) => r.status).filter((s) => s !== 401 && s !== 503 && s !== 429), []);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE device_id IN(?,?) AND action='auth.signin' AND result='blocked'", x.id, y.id).n, 5);
  const locked = await signIn(x, 'lead@educrm.test');
  assert.deepEqual([locked.status, locked.json.error], [429, 'slow_down']);

  // On the hosted demo each browser has its own count for a sample sign-in, so a room signing in together all get in.
  hosted(true);
  assert.deepEqual((await Promise.all(room.map((d) => signIn(d, 'counsellor@educrm.test')))).map((r) => r.status), Array(8).fill(200));
  hosted(false);
});

test('an unknown email is checked with the same hash as a known one, so the answer time does not say which emails exist', async () => {
  hosted(false);
  const [known, unknown] = [await browser(), await browser()];
  // With every place taken, both are told "busy": the unknown email was on its way to the same hash, not answered early.
  const stored = secrets.hashPassword('x');
  const line = Array.from({ length: 32 }, () => secrets.checkPasswordAsync('x', stored));
  const answers = await Promise.all([signIn(known, 'manager@educrm.test', 'wrong'), signIn(unknown, 'nobody-here@educrm.test', 'wrong')]);
  assert.deepEqual(answers.map((r) => [r.status, r.json.error]), [[503, 'busy'], [503, 'busy']]);
  await Promise.all(line);
  const after = await Promise.all([signIn(known, 'manager@educrm.test', 'wrong'), signIn(unknown, 'nobody-here@educrm.test', 'wrong')]);
  assert.deepEqual(after.map((r) => [r.status, r.json]), [[401, { error: 'bad_credentials' }], [401, { error: 'bad_credentials' }]], 'and the two answers are the same');
  // What it is checked against has the stored format and matches nothing; making it hashes nothing.
  assert.match(secrets.decoyHash(), /^scrypt\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/);
  assert.notEqual(secrets.decoyHash(), secrets.decoyHash());
});

// ── Malformed input ──────────────────────────────────────────────────────────────────────────────────────────────

test('a damaged cookie or a body with the wrong shapes is refused, never a server fault', async () => {
  hosted(false);
  const d = await signedIn('counsellor@educrm.test');
  for (const cookie of ['sid=%E0%A4%A', 'sid=%', 'sid=%%%', 'theme=%E0%A4%A; sid=%']) {
    const r = await call(d, 'GET', '/api/me', undefined, { cookie });
    assert.deepEqual([r.status, r.json.error], [401, 'signed_out'], cookie);
  }
  assert.equal((await call(d, 'GET', '/api/me')).status, 200, 'the real cookie still works');

  const fresh = await browser();
  const odd = [{}, [], ['a'], 7, true, null, { length: 3 }, 'x'.repeat(5000)];
  for (const v of odd) {
    const r = await call(await browser(), 'POST', '/api/auth/login', { email: v, password: v }); // a browser and an address each, so no lock gets in the way
    assert.deepEqual([r.status, r.json.error], [401, 'bad_credentials'], JSON.stringify(v).slice(0, 40));
  }
  const raw = async (path: string, body: string, who: Device | null, ip?: string) => {
    const res = await fetch(base + path, { method: 'POST', headers: await sign(who, 'POST', path, body, { ip }), body });
    return { status: res.status, json: await res.json() };
  };
  // Keys named like the members every object has are refused before any route runs. JSON.stringify drops "__proto__",
  // so these go out as written.
  const names = '{"__proto__":{"email":"manager@educrm.test","password":"Nova-Demo-2026"},"constructor":1,"toString":2,"hasOwnProperty":3,"valueOf":{}}';
  assert.deepEqual(await raw('/api/auth/login', names, await browser()), { status: 400, json: { error: 'bad_json' } });
  assert.deepEqual(await raw('/api/auth/login', '{"constructor":1,"hasOwnProperty":3}', await browser()), { status: 401, json: { error: 'bad_credentials' } });
  assert.deepEqual(await raw('/api/auth/login', '[]', await browser()), { status: 401, json: { error: 'bad_credentials' } });

  const ip = freshIp();
  for (const publicKey of [undefined, 'x', 7, [], { kty: 'EC' }, { kty: 'EC', crv: 'P-256', x: {}, y: [] }, { kty: 'EC', crv: 'P-256', x: '__proto__', y: 'constructor' }, { ...fresh.jwk, x: { length: 1 } }]) {
    const r = await enrol(null, ip, { code: cfg.config.demoEnrolCode, label: {}, publicKey });
    assert.deepEqual([r.status, r.json.error], [400, 'bad_key'], JSON.stringify(publicKey));
  }
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', keys.publicKey);
  for (const code of [{}, [], 7, { length: 1 }, null]) {
    const r = await enrol(null, ip, { code, label: ['x'], publicKey: jwk });
    assert.deepEqual([r.status, r.json.error], [403, 'bad_code'], JSON.stringify(code));
  }
  assert.deepEqual(await raw('/api/gate/enrol', `{"__proto__":{"code":"${cfg.config.demoEnrolCode}"},"publicKey":${JSON.stringify(jwk)}}`, null, ip), { status: 400, json: { error: 'bad_json' } });

  for (const presence of [{ length: 1 }, ['away'], '__proto__', 9]) assert.equal((await call(d, 'POST', '/api/me/presence', { presence })).status, 200);
  assert.equal(db.get<any>("SELECT presence FROM users WHERE id='u_c1'").presence, 'available', 'anything but the two known values means available');
  for (const q of ['__proto__', 'constructor', "' OR 1=1 --", '%', '\u0000']) assert.equal((await search(d, q)).status, 200, q);
  assert.equal((await call(d, 'GET', '/api/students?q=%E0%A4%A')).status, 200, 'a broken escape in a search is a search for nothing');
});

// ── Sign-out ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('signing out ends that browser\'s live streams and no one else\'s', async () => {
  hosted(false);
  const [mineD, other] = [await signedIn('lead@educrm.test'), await signedIn('lead@educrm.test')];
  const [a, b, c] = [await listen(mineD), await listen(mineD), await listen(other)];
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
  assert.equal((await call(mineD, 'POST', '/api/auth/logout', {})).status, 200);
  assert.ok(await within(Promise.all([a.ended, b.ended])), 'both of its streams were closed by the server');
  assert.ok(a.closed && b.closed);
  const out = await call(mineD, 'GET', '/api/me');
  assert.deepEqual([out.status, out.json.error], [401, 'signed_out']);
  await call(other, 'POST', '/api/me/presence', { presence: 'available' }); // publishes an event to open screens
  assert.ok(await until(() => /event: queue/.test(c.text)), 'the same person on another browser keeps theirs');
  assert.equal(c.closed, false);
  assert.doesNotMatch(a.text, /event: queue/);
  c.stop();
});

// ── Viewing limits and the pause ─────────────────────────────────────────────────────────────────────────────────

test('hosted demo, sample sign-in: the limit stops the one browser that passed it and nobody else', async () => {
  hosted(true);
  const ids = mine();
  assert.ok(ids.length > 45, 'enough students to pass the limit');
  const [a, b] = [await signedIn('counsellor@educrm.test', freshIp(), 'Judge A'), await signedIn('counsellor@educrm.test', freshIp(), 'Judge B')];
  const [streamA, streamB] = [await listen(a), await listen(b)];

  // Views are counted for each browser: 30 here and 40 there is 70 on the account, and nobody is stopped.
  assert.equal((await open(b, ids.slice(10, 40))).opened, 30);
  const walk = await open(a, ids);
  assert.equal(walk.opened, 40, 'forty records open; the forty-first is refused');
  assert.deepEqual([walk.stopped!.status, walk.stopped!.json.error], [423, 'paused']);
  const liftsAt = walk.stopped!.json.liftsAt;
  assert.ok(liftsAt > Date.now() + 100 * 1000 && liftsAt <= Date.now() + 2 * MIN, 'the answer says when the pause lifts: about two minutes');

  // That browser is signed out and kept out of this account for the stated time.
  const me = await call(a, 'GET', '/api/me');
  assert.deepEqual([me.status, me.json.error], [401, 'signed_out']);
  const again = await signIn(a, 'counsellor@educrm.test');
  assert.deepEqual([again.status, again.json.error, again.json.liftsAt], [423, 'paused', liftsAt]);
  assert.ok(await within(streamA.ended), 'its live stream was ended');

  // Everyone else on the sample account carries on, and the account itself was never paused.
  assert.equal(status('u_c1'), 'active');
  assert.equal((await call(b, 'GET', '/api/me')).status, 200);
  assert.equal((await open(b, ids.slice(40, 45))).opened, 5);
  assert.equal(streamB.closed, false);
  const newcomer = await signedIn('counsellor@educrm.test');
  assert.equal((await open(newcomer, ids.slice(0, 5))).opened, 5);

  // The same access-log rows and the same alert as a whole-account pause.
  const blocked = db.get<any>("SELECT * FROM audit WHERE device_id=? AND action='student.view' AND result='blocked'", a.id);
  assert.equal(blocked.detail, 'Record 41 in 10 minutes');
  assert.equal(db.get<any>("SELECT detail FROM audit WHERE device_id=? AND action='auth.signin' AND result='blocked'", a.id).detail, 'Account is paused on this device');
  // The paused browser can use another sample sign-in at once, so its visitor can go and look at the alert as the team lead.
  assert.equal((await signIn(a, 'lead@educrm.test')).status, 200);
  const alerts = (await call(a, 'GET', '/api/team')).json.alerts.filter((x: any) => x.userId === 'u_c1');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'paused');
  assert.equal(alerts[0].title, "Vikram Singh's account is paused on one device");
  assert.equal(alerts[0].detail, 'Opened 41 student records in 10 minutes. Only the device "Judge A" is paused, for 2 minutes.');

  // Paging through the list is counted for each browser as well, and a second pause adds to the open alert.
  const c = await signedIn('counsellor@educrm.test', freshIp(), 'Judge C');
  const paging = await page(c, 1, 100);
  assert.deepEqual([paging.last, paging.stopped!.status, paging.stopped!.json.error], [81, 423, 'paused']);
  assert.ok(paging.stopped!.json.liftsAt > Date.now());
  assert.equal(db.get<any>("SELECT detail FROM audit WHERE device_id=? AND action='students.list' AND result='blocked'", c.id).detail, 'List page 81 in 10 minutes');
  assert.equal((await call(b, 'GET', '/api/students')).status, 200);
  const after = (await call(a, 'GET', '/api/team')).json.alerts.filter((x: any) => x.userId === 'u_c1');
  assert.deepEqual([after.length, after[0].id, after[0].detail], [1, alerts[0].id, 'Paged through the student list 81 times in 10 minutes. Only the device "Judge C" is paused, for 2 minutes.']);

  // "Resume account" on the alert lets the paused browsers back in at once, and back to work: the page and the
  // record that were refused open now.
  assert.equal((await call(a, 'POST', `/api/alerts/${after[0].id}/resolve`, { resume: true })).status, 200);
  assert.equal((await signIn(c, 'counsellor@educrm.test')).status, 200);
  assert.equal((await call(c, 'GET', '/api/students?page=81')).status, 200);
  assert.equal((await signIn(a, 'counsellor@educrm.test')).status, 200);
  assert.equal((await call(a, 'GET', `/api/students/${ids[40]}`)).status, 200);
  streamB.stop();
  hosted(false);
});

test('hosted demo, sample sign-in: the pause lifts by itself when its two minutes are over', async () => {
  hosted(true);
  const d = await signedIn('counsellor@educrm.test');
  const paging = await page(d, 1, 100);
  assert.equal(paging.stopped!.status, 423);
  assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 423);
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(2 * MIN - 1000);
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 423, 'still paused a second before');
    mock.timers.tick(1001);
    assert.ok(Date.now() >= paging.stopped!.json.liftsAt);
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
    assert.equal((await call(d, 'GET', '/api/me')).status, 200);
  } finally { mock.timers.reset(); hosted(false); }
});

test('hosted demo, sample sign-in: a pause answers the views before it, so the browser can work when it lifts; a new run is stopped again', async () => {
  hosted(true);
  const ids = mine();
  const [d, e] = [await signedIn('counsellor@educrm.test', freshIp(), 'Judge D'), await signedIn('counsellor@educrm.test', freshIp(), 'Judge E')];
  const first = await open(d, ids);
  assert.deepEqual([first.opened, first.stopped!.status], [40, 423]);
  const paging = await page(e, 1, 100);
  assert.deepEqual([paging.last, paging.stopped!.status], [81, 423]);
  const blocked = () => rows(d.id, 'student.view', 'blocked') + rows(e.id, 'students.list', 'blocked');
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.timers.tick(2 * MIN + 1000);
    // The stated two minutes are over. The record that was refused opens now, and so does one opened before.
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
    assert.deepEqual([(await call(d, 'GET', `/api/students/${ids[40]}`)).status, (await call(d, 'GET', `/api/students/${ids[3]}`)).status], [200, 200]);
    // The browser that paged through the list gets its Students screen back, a new page and a search included.
    assert.equal((await signIn(e, 'counsellor@educrm.test')).status, 200);
    assert.deepEqual([(await call(e, 'GET', '/api/students')).status, (await call(e, 'GET', '/api/students?page=95')).status, (await search(e, 'sharma')).status], [200, 200, 200]);
    assert.equal(blocked(), 2, 'each browser was refused once, not again each time it came back');

    // The limit itself is unchanged. The count began again with the pause: one record since, so thirty-nine more
    // open and the next is refused. (Five minutes on, so that a record opened before the pause is a new view.)
    mock.timers.tick(5 * MIN + 1000);
    const second = await open(d, ids);
    assert.deepEqual([second.opened, second.stopped!.status, second.stopped!.json], [39, 423, { error: 'paused', liftsAt: Date.now() + 2 * MIN }]);
    assert.equal(db.get<any>("SELECT detail FROM audit WHERE device_id=? AND action='student.view' AND result='blocked' ORDER BY seq DESC LIMIT 1", d.id).detail, 'Record 41 in 10 minutes');
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 423);
    // And for the list: two views since its pause, so seventy-eight more pages load and the next is refused.
    const more = await page(e, 101, 200);
    assert.deepEqual([more.last, more.stopped!.status], [179, 423]);
    assert.equal(blocked(), 4);
    assert.equal(status('u_c1'), 'active', 'the account itself was never paused');
  } finally { mock.timers.reset(); hosted(false); }
});

test('hosted demo: an account a manager created there is paused as a whole, like any account in an office', async () => {
  hosted(true);
  const manager = await signedIn('manager@educrm.test');
  const made = await call(manager, 'POST', '/api/staff', { name: 'Meera Joshi', email: 'meera@educrm.test', role: 'counsellor', team: 'North' });
  assert.equal(made.status, 200, made.text);
  const [x, y] = [await browser(), await browser()];
  for (const d of [x, y]) assert.equal((await signIn(d, 'meera@educrm.test', made.json.password)).status, 200);
  // The two browsers add up: forty pages each is eighty, and the next page pauses the account.
  assert.equal((await page(x, 1, 40)).stopped, null);
  const paging = await page(y, 41, 100);
  assert.deepEqual([paging.last, paging.stopped!.status, paging.stopped!.json], [81, 423, { error: 'paused' }]);
  assert.equal(status(made.json.id), 'paused');
  assert.deepEqual([(await call(x, 'GET', '/api/me')).status, (await call(y, 'GET', '/api/me')).status], [401, 401], 'every session of the account is ended');
  const again = await signIn(x, 'meera@educrm.test', made.json.password);
  assert.deepEqual([again.status, again.json], [423, { error: 'paused' }]);
  const alert = (await call(manager, 'GET', '/api/team')).json.alerts.find((a: any) => a.userId === made.json.id);
  assert.equal(alert.title, "Meera Joshi's account is paused");
  assert.equal((await call(manager, 'POST', `/api/alerts/${alert.id}/resolve`, { resume: true })).status, 200);
  assert.equal((await signIn(x, 'meera@educrm.test', made.json.password)).status, 200);
  hosted(false);
});

test('without the hosted-demo switch the same sample sign-in is paused as a whole', async () => {
  hosted(false);
  const [a, b] = [await signedIn('lead@educrm.test'), await signedIn('lead@educrm.test')];
  assert.equal((await page(a, 1, 40)).stopped, null);
  const paging = await page(b, 41, 100);
  assert.deepEqual([paging.last, paging.stopped!.status, paging.stopped!.json], [81, 423, { error: 'paused' }]);
  assert.equal(status('u_lead'), 'paused');
  assert.equal((await call(a, 'GET', '/api/me')).status, 401, 'the other browser on the account is signed out too');
  const again = await signIn(a, 'lead@educrm.test');
  assert.deepEqual([again.status, again.json], [423, { error: 'paused' }]);
  const manager = await signedIn('manager@educrm.test');
  const alert = (await call(manager, 'GET', '/api/team')).json.alerts.find((x: any) => x.userId === 'u_lead');
  assert.equal(alert.title, "Anita Kapoor's account is paused");
  assert.equal(alert.detail, 'Paged through the student list 81 times in 10 minutes.');
  assert.equal((await call(manager, 'POST', `/api/alerts/${alert.id}/resolve`, { resume: true })).status, 200);
  assert.equal((await signIn(a, 'lead@educrm.test')).status, 200);
  // The office rule as it stands: the count runs over the whole ten minutes whatever happened in between, so the
  // fresh start a paused browser gets on the hosted demo's sample sign-ins does not reach an account that is paused
  // as a whole. A page it has not seen is refused again, and the account is paused again.
  const next = await call(a, 'GET', '/api/students?page=90');
  assert.deepEqual([next.status, next.json], [423, { error: 'paused' }]);
  assert.equal(status('u_lead'), 'paused');
  const second = (await call(manager, 'GET', '/api/team')).json.alerts.find((x: any) => x.userId === 'u_lead');
  assert.equal((await call(manager, 'POST', `/api/alerts/${second.id}/resolve`, { resume: true })).status, 200);
});

// ── Searching ────────────────────────────────────────────────────────────────────────────────────────────────────

test('a name typed letter by letter is one counted search, and a list that reloads itself is counted once', async () => {
  hosted(true); // on the hosted demo each browser has its own count, so this browser starts from nothing
  const d = await signedIn('counsellor@educrm.test');
  for (let i = 0; i < 6; i++) assert.equal((await call(d, 'GET', '/api/students')).status, 200); // the screen reloading itself
  assert.equal(counted(d.id), 1);
  const names = ['priya sharma', 'rahul verma', 'ananya iyer', 'mohammed khan', 'sneha reddy', 'arjun mehta', 'kavya nair', 'rohan gupta', 'divya joshi', 'aditya singh'];
  let requests = 0;
  for (const name of names) {
    for (let n = 1; n <= name.length; n++) { requests++; assert.equal((await search(d, name.slice(0, n))).status, 200, `"${name.slice(0, n)}"`); }
    assert.equal((await call(d, 'GET', '/api/students')).status, 200); // the box is cleared between names
  }
  assert.equal(requests, 113, 'one request per key, as the search box sends them');
  assert.equal(rows(d.id, 'students.search'), 10, 'ten names, ten counted searches');
  assert.equal(counted(d.id), 11);
  // Every other term is in the log as a refinement: the log is not blind to what was typed, and it is not counted.
  // ("priya " and "priya" are one term, and a first letter already searched for an earlier name is not logged twice.)
  assert.equal(rows(d.id, 'students.refine'), 90);
  assert.match(db.get<any>("SELECT detail FROM audit WHERE device_id=? AND action='students.refine' ORDER BY seq DESC LIMIT 1", d.id).detail, /^".*" · \d+ results$/);
  // The same search again within the window adds nothing: neither a row nor a count.
  for (let i = 0; i < 5; i++) await search(d, 'aditya singh');
  assert.deepEqual([rows(d.id, 'students.search'), rows(d.id, 'students.refine')], [10, 90]);
  // Another visitor on the same sample account searching the same name is logged under their own browser.
  const other = await signedIn('counsellor@educrm.test');
  await search(other, 'priya sharma');
  assert.equal(rows(other.id, 'students.search'), 1);
  // Page two of a search is paging, and counts.
  await call(d, 'GET', '/api/students?q=a&page=2');
  assert.equal(rows(d.id, 'students.search'), 11);
  hosted(false);
});

test('walking the alphabet (a, ab, a, ac, …) is counted term by term and ends in the pause', async () => {
  hosted(true);
  const d = await signedIn('counsellor@educrm.test');
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  let pages = 0;
  let stopped: Awaited<ReturnType<typeof search>> | null = null;
  walk: for (const first of letters) {
    for (const second of letters) {
      for (const q of [first, first + second]) {
        const r = await search(d, q);
        if (r.status !== 200) { stopped = r; break walk; }
      }
      pages++;
    }
  }
  assert.ok(stopped, 'the walk was stopped');
  assert.deepEqual([stopped.status, stopped.json.error], [423, 'paused']);
  assert.equal(counted(d.id), 80);
  // Free refinements exist only directly after a counted search of the shorter term: one per first letter here.
  assert.ok(pages <= 80 + 4, `${pages} pages of results were read before the pause`);
  assert.equal(rows(d.id, 'students.refine'), Math.ceil(pages / 26));
  hosted(false);
});

test('in an office too: slow typing is not paging, the walk still is', async () => {
  hosted(false);
  const d = await signedIn('manager@educrm.test');
  const start = db.get<any>("SELECT COUNT(*) n FROM audit WHERE actor_id='u_manager' AND action IN('students.list','students.search') AND result='allowed'").n;
  const name = 'gurpreet sandhu';
  for (let n = 1; n <= name.length; n++) assert.equal((await search(d, name.slice(0, n))).status, 200);
  const now = () => db.get<any>("SELECT COUNT(*) n FROM audit WHERE actor_id='u_manager' AND action IN('students.list','students.search') AND result='allowed'").n;
  assert.equal(now() - start, 1);
  // Going back to a shorter term and out again is a new search each time.
  for (const q of ['gurpreet s', 'gurpreet sa', 'gurpreet', 'gurpreet k', 'gurpreet', 'gurpreet m']) await search(d, q);
  assert.equal(now() - start, 4, '"gurpreet s", "gurpreet" and "gurpreet m" are new searches; "gurpreet sa" and "gurpreet k" add letters to a counted one');
});

test('the memory of what was logged is bounded', () => {
  const ctx = { ip: '10.0.0.1', office: true, device: { id: 'dev_bound', label: 'Bound' }, user: { id: 'u_bound', name: 'Bound', role: 'counsellor' } } as any;
  assert.equal(core.auditOnce(ctx, 'queue.view', 'first'), true);
  assert.equal(core.auditOnce(ctx, 'queue.view', 'first'), false, 'remembered inside the window');
  for (let i = 0; i < 20_000; i++) core.auditOnce(ctx, 'queue.view', `k${i}`);
  assert.equal(core.auditOnce(ctx, 'queue.view', 'k19999'), false, 'the newest is still remembered');
  assert.equal(core.auditOnce(ctx, 'queue.view', 'first'), true, 'the oldest was dropped to make room');
});

// ── Networks ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('an office: a registered device on an unknown address is refused and nothing is added', async () => {
  hosted(false);
  const d = await signedIn('counsellor@educrm.test');
  const before = db.get<any>('SELECT COUNT(*) n FROM networks').n;
  const r = await call(d, 'GET', '/api/me', undefined, { ip: '49.36.200.9' });
  assert.deepEqual([r.status, r.json.error], [403, 'perimeter']);
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM networks').n, before);
});

test('hosted demo: the addresses reviewers roam to are listed up to a fixed number and dropped after a day', async () => {
  hosted(true);
  const d = await signedIn('counsellor@educrm.test');
  const reviewer = () => db.get<any>("SELECT COUNT(*) n FROM networks WHERE added_by='reviewer'").n;
  for (let i = 0; i < 230; i++) {
    const r = await call(d, 'GET', '/api/gate', undefined, { ip: i % 2 ? `49.37.${Math.floor(i / 200)}.${(i % 200) + 1}` : `2401:4900:${(i + 1).toString(16)}:1::${i + 1}` });
    assert.deepEqual([r.status, r.json.network, r.json.device], [200, true, true], 'a registered device is let in from any address, listed or not');
  }
  assert.equal(reviewer(), 200, 'the list stops at its bound');
  assert.equal((await call(d, 'GET', '/api/me', undefined, { ip: '49.38.1.1' })).status, 200, 'and the device still works from the next new address');

  // A day later the reviewer rows go; a network a manager added by hand stays however old it is.
  db.run("INSERT INTO networks(cidr,label,added_by,added_at) VALUES('198.51.100.0/24','Second site','u_manager',?)", Date.now() - 30 * DAY);
  db.run("UPDATE networks SET added_at=? WHERE added_by='reviewer' AND cidr LIKE '49.37.%'", Date.now() - DAY - MIN);
  const gone = perimeter.tidyHostedDemo().networks;
  assert.equal(gone, db.get<any>('SELECT 200 - COUNT(*) n FROM networks WHERE added_by=?', 'reviewer').n);
  assert.ok(gone > 50 && reviewer() === 200 - gone);
  assert.ok(db.get("SELECT 1 FROM networks WHERE cidr='198.51.100.0/24'"));
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='access.denied' AND device_id=?", d.id).n, 0);
  hosted(false);
});

test('the list of allowed networks matches addresses as before, now parsed once and not on every request', () => {
  db.run("INSERT OR IGNORE INTO networks(cidr,label,added_by,added_at) VALUES('203.0.113.0/28','Branch','u_manager',?),('2001:db8:aa:bb::/64','Branch line','u_manager',?),('192.0.2.77','One desk','u_manager',?)", 1, 1, 1);
  net.forgetCidrs();
  const cases: [string, boolean][] = [['203.0.113.1', true], ['203.0.113.15', true], ['203.0.113.16', false], ['::ffff:203.0.113.2', true], ['192.0.2.77', true], ['192.0.2.78', false],
    ['2001:db8:aa:bb::1', true], ['2001:db8:aa:bb:ffff:ffff:ffff:ffff', true], ['2001:db8:aa:bc::1', false], ['not-an-address', false], ['', false], ['203.0.113', false]];
  for (const [ip, inside] of cases) {
    assert.equal(net.onOfficeNetwork(ip), inside, ip);
    assert.equal(net.officeCidrs().some((c) => net.inCidr(ip, c)), inside, `${ip} agrees with the range check`);
  }
  assert.equal(net.clientKey('2401:4900:1c5a:9f00:8d1:22ff:fe33:4455'), net.clientKey('2401:4900:1c5a:9f00::1'), 'one IPv6 line is one client');
  assert.notEqual(net.clientKey('2401:4900:1c5a:9f00::1'), net.clientKey('2401:4900:1c5a:9f01::1'));
  assert.equal(net.clientKey('203.0.113.7'), '203.0.113.7');
  assert.equal(net.clientKey('::ffff:203.0.113.7'), '203.0.113.7');
});

// ── The sample data and its daily rebuild ────────────────────────────────────────────────────────────────────────

test('sample records have the same ids on every start from an empty disk; records made in the app do not', async () => {
  const here = db.all<any>('SELECT id, name FROM students ORDER BY id');
  assert.equal(here.length, 243);
  for (const s of here) assert.match(s.id, /^stu_[A-Za-z0-9_-]{12}$/, 'the same shape as every other id');
  assert.equal(new Set(here.map((s) => s.id)).size, 243);

  const fresh = mkdtempSync(join(tmpdir(), 'educrm-policy-fresh-'));
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/seed.ts'], { cwd: join(import.meta.dirname, '..'), env: { ...process.env, EDUCRM_DATA_DIR: fresh }, encoding: 'utf8' });
  assert.match(run.stdout, /Seeded synthetic data/);
  const other = new DatabaseSync(join(fresh, 'educrm.db'), { readOnly: true });
  const there = other.prepare('SELECT id, name FROM students ORDER BY id').all();
  other.close();
  assert.deepEqual(there.map((s: any) => [s.id, s.name]), here.map((s) => [s.id, s.name]), 'a link to a sample student works after a restart');

  // Outside the seed an id is random, as it always was.
  assert.notEqual(secrets.newId('stu'), secrets.newId('stu'));
  hosted(false);
  const d = await signedIn('counsellor@educrm.test');
  const made = await call(d, 'POST', '/api/students', { name: 'Typed By A Visitor', phone: '5550001234', consent: true, source: 'Phone call' });
  assert.equal(made.status, 200, made.text);
  assert.match(made.json.id, /^stu_[A-Za-z0-9_-]{12}$/);
  assert.ok(!here.some((s) => s.id === made.json.id));
});

test('the daily rebuild waits for a pause in the work, tells open screens, and keeps every sample link alive', async () => {
  hosted(true);
  const midnight = (t: number) => { const x = new Date(t); x.setHours(0, 0, 0, 0); return x.getTime(); };
  // The wait itself: five quiet minutes, or four in the morning office time, whichever comes first.
  const day = midnight(Date.now());
  assert.equal(seed.quietEnough(day + HOUR, day + HOUR - MIN), false);
  assert.equal(seed.quietEnough(day + HOUR, day + HOUR - 5 * MIN), true);
  assert.equal(seed.quietEnough(day + 4 * HOUR - 1, day + 4 * HOUR - 2), false);
  assert.equal(seed.quietEnough(day + 4 * HOUR, day + 4 * HOUR - 1), true);

  const d = await browser();
  const before = db.all<any>('SELECT id, name FROM students ORDER BY id');
  const typedIn = db.get<any>("SELECT id FROM students WHERE name='Typed By A Visitor'");
  assert.ok(typedIn && before.length === 244);
  assert.equal(seed.refreshDemoData(), false, 'nothing to do on the day it was made');

  mock.timers.enable({ apis: ['Date'], now: midnight(Date.now()) + DAY + HOUR }); // tomorrow, one in the morning office time
  try {
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
    const target = mine()[3];
    const record = await call(d, 'GET', `/api/students/${target}`);
    assert.equal(record.status, 200);
    const stream = await listen(d);
    assert.equal(seed.refreshDemoData(), false, 'someone is working: the rebuild waits');
    mock.timers.tick(4 * MIN);
    assert.equal((await call(d, 'GET', '/api/me')).status, 200);
    mock.timers.tick(4 * MIN);
    assert.equal(seed.refreshDemoData(), false, 'four minutes since the last request is not a pause yet');
    assert.doesNotMatch(stream.text, /event: reset/);
    mock.timers.tick(MIN);
    assert.equal(seed.refreshDemoData(), true, 'five quiet minutes: rebuilt');
    assert.ok(await until(() => /event: reset\ndata: \{\}/.test(stream.text)), 'open screens are told to start again');

    const rebuilt = db.all<any>('SELECT id, name FROM students ORDER BY id');
    assert.deepEqual(rebuilt, before.filter((s) => s.id !== typedIn.id), 'what strangers typed is gone; every sample student is back under the same id');
    const reopened = await call(d, 'GET', `/api/students/${target}`);
    assert.equal(reopened.status, 200, 'the record that was open still opens, and the visitor is still signed in');
    assert.ok(record.json.student.name && reopened.json.student.name === record.json.student.name);
    assert.equal(seed.refreshDemoData(), false, 'once a day');

    // The day after, someone stays on all night: at four the rebuild stops waiting.
    mock.timers.setTime(midnight(Date.now()) + DAY + 3 * HOUR + 55 * MIN);
    assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
    assert.equal((await call(d, 'GET', '/api/me')).status, 200);
    assert.equal(seed.refreshDemoData(), false, 'five to four, and busy');
    mock.timers.tick(5 * MIN);
    assert.equal((await call(d, 'GET', '/api/me')).status, 200);
    assert.equal(seed.refreshDemoData(), true, 'four o\'clock: rebuilt although someone is working');
    assert.deepEqual(db.all<any>('SELECT id, name FROM students ORDER BY id'), rebuilt);
    assert.equal((await call(d, 'GET', `/api/students/${target}`)).status, 200);
    stream.stop();
  } finally { mock.timers.reset(); hosted(false); }
});

test('at start the rebuild does not wait: nobody is connected yet', () => {
  db.run("UPDATE settings SET value='0' WHERE key='seeded_day'");
  const before = db.all<any>('SELECT id FROM students ORDER BY id');
  assert.equal(seed.refreshDemoData(true), true);
  assert.deepEqual(db.all<any>('SELECT id FROM students ORDER BY id'), before);
  assert.equal(seed.refreshDemoData(true), false);
});

test('registrations have one ceiling across every address', () => {
  let accepted = 0;
  assert.throws(() => { for (; accepted < 1000; accepted++) pol.enrolAccepted(`172.20.${Math.floor(accepted / 250)}.${(accepted % 250) + 1}`); }, /slow_down/);
  assert.ok(accepted > 0 && accepted <= 300, `stopped after ${accepted} more, each from an address of its own`);
});
