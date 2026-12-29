// What the browser relies on when it starts and when the server does not answer: the one start-up answer, telling a
// device the server has forgotten from one a manager revoked, the address that is signed, and how a reply (or the lack
// of one) becomes a sentence. The server runs in this process on a throwaway database, as in api.test.ts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { initials } from '../web/src/lib/fmt.ts';
import { ApiError, backoff, explain, passing, read, unreached, wire } from '../web/src/lib/net.ts';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-boot-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';

let base = '';
let server: import('node:http').Server;
let cfg: typeof import('../server/config.ts');
let db: typeof import('../server/db.ts');

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string; ip: string };
const subtle = globalThis.crypto.subtle;
let ips = 10;
async function newDevice(): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '', ip: `10.7.0.${ips++}` }; // an address each, so the enrol limit per address is not what is tested
}
type Opts = { cookie?: string; as?: string };
/** One request, signed the way the browser signs it. `as` is the address the signature covers when it is not `path`. */
async function call(d: Device | null, method: string, path: string, body?: unknown, o: Opts = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = { 'x-test-ip': d?.ip || '10.7.0.1' };
  if (raw) headers['content-type'] = 'application/json';
  if (d?.id) {
    const ts = String(Date.now());
    const nonce = randomUUID();
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(`${method}\n${o.as ?? path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  const cookie = o.cookie ?? d?.cookie;
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + path, { method, headers, body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set && d) d.cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
/** A browser registered with the reviewer code, as a visitor to the demo registers. */
async function registered(label: string): Promise<Device> {
  const d = await newDevice();
  const r = await call(d, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label, publicKey: d.jwk });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  d.id = r.json.deviceId;
  return d;
}
const signIn = (d: Device, email: string) => call(d, 'POST', '/api/auth/login', { email, password: cfg.config.demoPassword });

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  server = (await import('../server/index.ts')).server;
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});
after(() => server.close());

// ── The start-up answer ──────────────────────────────────────────────────────────────────────────────────────────
test('a new browser learns everything its first screen needs from one request', async () => {
  const before = Date.now();
  const r = await call(null, 'GET', '/api/gate');
  assert.equal(r.status, 200);
  assert.equal(r.json.device, false);
  assert.equal(r.json.session, false);
  assert.equal(r.json.me, undefined);
  assert.equal(r.json.forgotten, undefined, 'a browser that shows no device id has nothing to be forgotten');
  assert.ok(r.json.now >= before && r.json.now <= Date.now(), 'the server clock, for the signature timestamp');
  assert.equal(r.json.zone, cfg.config.zone);
  assert.deepEqual(r.json.demo, { code: cfg.config.demoEnrolCode, password: cfg.config.demoPassword });
  assert.ok(r.json.ref > 0, 'the attempt is still logged');
});

test('a registered browser is told whether someone is signed in, and who, without asking /api/me', async () => {
  const d = await registered('Start-up desk');
  const out = await call(d, 'GET', '/api/gate');
  assert.deepEqual([out.json.network, out.json.device, out.json.session, out.json.me], [true, true, false, undefined]);
  assert.equal(out.json.deviceLabel, 'Start-up desk');
  assert.equal(typeof out.json.now, 'number');
  assert.equal(out.json.zone, cfg.config.zone);
  // The old way still answers as it did: signed out is 401.
  const old = await call(d, 'GET', '/api/me');
  assert.deepEqual([old.status, old.json.error], [401, 'signed_out']);

  assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
  const inn = await call(d, 'GET', '/api/gate');
  assert.equal(inn.json.session, true);
  const me = (await call(d, 'GET', '/api/me')).json;
  assert.deepEqual(inn.json.me, { id: me.id, name: me.name, email: 'counsellor@educrm.test', role: 'counsellor', team: me.team, desk: me.desk, presence: me.presence, device: 'Start-up desk', demo: true });

  assert.equal((await call(d, 'POST', '/api/auth/logout')).status, 200);
  assert.equal((await call(d, 'GET', '/api/gate')).json.session, false);
});

test('the start-up answer keeps the rule that a session belongs to one device', async () => {
  const mine = await registered('Owner desk');
  assert.equal((await signIn(mine, 'lead@educrm.test')).status, 200);
  // Shown by a caller that is not a registered device at all: nothing is said about it and nothing happens to it.
  const stranger = await call(null, 'GET', '/api/gate', undefined, { cookie: mine.cookie });
  assert.deepEqual([stranger.json.device, stranger.json.session, stranger.json.me], [false, false, undefined]);
  assert.equal((await call(mine, 'GET', '/api/me')).status, 200, 'the owner is still signed in');
  // Shown by another registered device: treated as stolen, exactly as on any other request.
  const other = await registered('Other desk');
  const taken = await call(other, 'GET', '/api/gate', undefined, { cookie: mine.cookie });
  assert.deepEqual([taken.json.device, taken.json.session, taken.json.me], [true, false, undefined]);
  assert.equal((await call(mine, 'GET', '/api/me')).status, 401, 'the session is ended everywhere');
  assert.equal(db.get<any>("SELECT detail FROM audit WHERE action='session.revoked' ORDER BY seq DESC LIMIT 1")?.detail, 'Session used from a different device');
});

// ── After a restart on an empty disk ─────────────────────────────────────────────────────────────────────────────
test('in the demo a device the server has never seen is called forgotten, and can register again', async () => {
  const d = await newDevice();
  d.id = 'dev_from_before_the_restart';
  const r = await call(d, 'GET', '/api/gate');
  assert.deepEqual([r.json.device, r.json.forgotten, r.json.session], [false, true, false]);
  assert.equal((await call(d, 'GET', '/api/students')).status, 403, 'being forgotten opens nothing by itself');
  // What the browser then does, once: register again with the reviewer code and its old label.
  d.id = '';
  const again = await call(d, 'POST', '/api/gate/enrol', { code: r.json.demo.code, label: 'Reviewer laptop', publicKey: d.jwk });
  assert.equal(again.status, 200);
  d.id = again.json.deviceId;
  const now = await call(d, 'GET', '/api/gate');
  assert.deepEqual([now.json.device, now.json.forgotten, now.json.session], [true, undefined, false]);
});

test('a revoked device is not called forgotten, so it is never let back in by itself', async () => {
  const boss = await registered('Manager desk');
  assert.equal((await signIn(boss, 'manager@educrm.test')).status, 200);
  const d = await registered('Lost laptop');
  assert.equal((await signIn(d, 'counsellor@educrm.test')).status, 200);
  assert.equal((await call(boss, 'POST', `/api/admin/devices/${d.id}/revoke`, {})).status, 200);
  const r = await call(d, 'GET', '/api/gate');
  assert.deepEqual([r.json.device, r.json.forgotten, r.json.session, r.json.me], [false, undefined, false, undefined]);
  const data = await call(d, 'GET', '/api/me');
  assert.deepEqual([data.status, data.json.error], [403, 'perimeter']);
});

test('an oversized device id is answered without a look-up and without being echoed', async () => {
  const long = await fetch(`${base}/api/gate`, { headers: { 'x-test-ip': '10.7.0.2', 'x-device-id': 'x'.repeat(500) } });
  const body = await long.json() as any;
  assert.deepEqual([body.device, body.forgotten], [false, undefined]);
  assert.ok(!JSON.stringify(body).includes('xxxx'));
});

/** Starts a second server as its own process, for the settings this process cannot have. */
async function separate(env: Record<string, string>) {
  const port = await new Promise<number>((r) => { const s = createServer(); s.listen(0, () => { const p = (s.address() as import('node:net').AddressInfo).port; s.close(() => r(p)); }); });
  const vars: Record<string, string | undefined> = { ...process.env, EDUCRM_DATA_DIR: mkdtempSync(join(tmpdir(), 'educrm-boot-real-')), PORT: String(port), ...env };
  if (!('EDUCRM_DEMO' in env)) delete vars.EDUCRM_DEMO;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: vars, cwd: join(import.meta.dirname, '..') });
  let out = '';
  const up = await new Promise<boolean>((resolve) => {
    const see = (b: Buffer) => { out += b; if (/listening on/.test(out)) resolve(true); };
    child.stdout.on('data', see);
    child.stderr.on('data', see);
    child.once('exit', () => resolve(false));
  });
  const stop = () => new Promise<void>((r) => { if (child.exitCode !== null) return r(); child.once('exit', () => r()); child.kill(); });
  return { up, out: () => out, url: `http://127.0.0.1:${port}`, stop };
}

test('a real office is never told a device was forgotten, and is offered no code', async () => {
  const real = await separate({ EDUCRM_MANAGER_EMAIL: 'head@office.example' });
  try {
    assert.equal(real.up, true, real.out());
    const r = await (await fetch(`${real.url}/api/gate`, { headers: { 'x-test-ip': '10.7.0.3', 'x-device-id': 'dev_never_seen_here' } })).json() as any;
    assert.deepEqual([r.device, r.session, r.forgotten, r.demo], [false, false, undefined, undefined]);
    assert.equal(typeof r.now, 'number');
    assert.ok(r.zone);
  } finally { await real.stop(); }
});

// ── The address that is signed ───────────────────────────────────────────────────────────────────────────────────
test('a search with an apostrophe is signed as the browser sends it', async () => {
  const d = await registered("D'Souza desk");
  assert.equal((await signIn(d, 'manager@educrm.test')).status, 200);
  const typed = "/api/students?q=D'Souza&page=1";
  assert.equal(wire(typed, base), '/api/students?q=D%27Souza&page=1', 'the browser rewrites the apostrophe on the way out');
  assert.equal(wire('/api/students?q=a%20b', base), '/api/students?q=a%20b', 'an address that is already encoded is left alone');
  assert.equal(wire('/api/today', base), '/api/today');
  const good = await call(d, 'GET', typed, undefined, { as: wire(typed, base) });
  assert.equal(good.status, 200);
  assert.ok(Array.isArray(good.json.rows));
  // Signing what was typed instead of what is sent is the fault this guards against: the server checks what arrived.
  const bad = await call(d, 'GET', typed, undefined, { as: typed });
  assert.equal(bad.status, 403);
});

// ── From a reply to an answer or an error ────────────────────────────────────────────────────────────────────────
const fails = (fn: () => unknown): ApiError => { try { fn(); } catch (e) { assert.ok(e instanceof ApiError); return e; } throw new Error('expected a failure'); };

test('the status is read before the body, so a proxy page is "unavailable" and never a parsing fault', () => {
  assert.deepEqual(read(200, '{"rows":[]}'), { rows: [] });
  assert.equal(read(200, ''), null);
  assert.equal(read(204, ''), null);
  for (const status of [502, 503, 504]) {
    const e = fails(() => read(status, '<html><body><h1>502 Bad Gateway</h1></body></html>'));
    assert.deepEqual([e.status, e.code], [status, 'unavailable']);
  }
  assert.equal(fails(() => read(502, '')).code, 'unavailable', 'nothing at all');
  assert.equal(fails(() => read(200, '<!doctype html><title>EduCRM</title>')).code, 'unavailable', 'a page where data was expected');
  assert.equal(fails(() => read(200, '{"rows":[')).code, 'unavailable', 'an answer cut off half way');
  assert.equal(fails(() => read(500, '{"oops":true}')).code, 'unavailable', 'a fault with no code of ours');
  assert.equal(fails(() => read(429, 'Too many requests')).code, 'slow_down', "the edge's own rate limit");
  // The server's own errors keep their code and what came with it.
  const busy = fails(() => read(503, '{"error":"busy"}'));
  assert.deepEqual([busy.status, busy.code], [503, 'busy']);
  const out = fails(() => read(403, '{"error":"perimeter","network":true,"device":false,"ref":12}'));
  assert.deepEqual([out.code, out.extra.device, out.extra.ref], ['perimeter', false, 12]);
  assert.equal(fails(() => read(401, '{"error":"signed_out"}')).code, 'signed_out');
  assert.equal(fails(() => read(500, '{"error":"server_error"}')).code, 'server_error');
  assert.equal(fails(() => read(423, '{"error":"paused","liftsAt":123}')).extra.liftsAt, 123);
});

test('only failures that pass by themselves are tried again, further apart each time', () => {
  for (const code of ['unavailable', 'timeout', 'offline', 'busy']) assert.equal(passing(new ApiError(0, code)), true, code);
  for (const code of ['signed_out', 'perimeter', 'not_found', 'server_error', 'forbidden', 'slow_down']) assert.equal(passing(new ApiError(400, code)), false, code);
  assert.equal(passing(new Error('x')), false);
  assert.equal(unreached(new ApiError(503, 'busy')), false, 'a busy server did answer');
  assert.equal(unreached(new ApiError(0, 'offline')), true);
  assert.deepEqual([0, 1, 2, 3, 4, 9].map((n) => backoff(n, 1000, 15_000, () => 0.5)), [1000, 2000, 4000, 8000, 15_000, 15_000]);
  assert.equal(backoff(0, 1000, 15_000, () => 0), 750);
  assert.equal(backoff(0, 1000, 15_000, () => 1), 1250);
  assert.ok(backoff(200) <= 18_750, 'a very long outage does not overflow the wait');
});

test('every failure has a plain sentence, and a write says whether it was saved', () => {
  const generic = 'Something went wrong. Try again.';
  for (const code of ['bad_time', 'bad_phone', 'too_long', 'slot_taken', 'slow_down', 'busy', 'paused', 'unavailable', 'timeout', 'offline', 'signed_out', 'perimeter', 'server_error']) {
    const said = explain(new ApiError(400, code), true);
    assert.notEqual(said, generic, code);
    assert.ok(!said.includes('!') && /^[A-Z].*\.$/.test(said), `${code}: ${said}`);
  }
  assert.equal(explain(new Error('boom')), generic);
  assert.equal(explain(new ApiError(400, 'a_code_from_the_future')), generic);
  const write = (code: string) => { const e = new ApiError(0, code); e.write = true; return e; };
  assert.match(explain(write('busy'), true), /was not saved/, 'the server itself said no');
  // The request may have arrived and been carried out before the answer was lost, so nobody is told it was not.
  for (const code of ['unavailable', 'offline', 'timeout']) assert.match(explain(write(code), true), /may not have been saved/, code);
  for (const code of ['unavailable', 'offline', 'busy', 'timeout']) assert.doesNotMatch(explain(new ApiError(0, code), true), /saved/, `a read of ${code} has nothing to save`);
  // The person is asked to look at their own connection only when the browser itself reports none.
  assert.doesNotMatch(explain(new ApiError(0, 'offline'), true), /offline|connection/i);
  assert.match(explain(new ApiError(0, 'offline'), false), /^You are offline/);
  assert.match(explain(write('offline'), false), /^You are offline, so that was not saved/);
  assert.doesNotMatch(explain(new ApiError(502, 'unavailable'), false), /offline/, 'an answer from a proxy is not the connection');
});

// ── Initials ─────────────────────────────────────────────────────────────────────────────────────────────────────
test('initials come from words that start with a letter and never show half an emoji', () => {
  assert.equal(initials('Asha Rao'), 'AR');
  assert.equal(initials('asha'), 'A');
  assert.equal(initials('Maria Clara D\'Souza'), 'MC');
  assert.equal(initials('🌟 Asha Rao'), 'AR');
  assert.equal(initials('Asha 🌟 Rao'), 'AR');
  assert.equal(initials('élodie Østergård'), 'ÉØ');
  assert.equal(initials('🎓'), '🎓');
  assert.equal(initials('  🎓 2026 '), '🎓');
  assert.equal(initials('👨‍👩‍👧'), '👨‍👩‍👧', 'a family is one character, not three');
  assert.equal(initials('🇮🇳 42'), '🇮🇳', 'a flag is one character, not two letters');
  assert.equal(initials('42'), '4');
  assert.equal(initials(''), '');
  for (const name of ['🌟 Asha', '🎓', '👩🏽‍🎓 Devi', '😀😀']) assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(initials(name)), `${name} is not cut in half`);
});
