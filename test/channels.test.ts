// The channel gateway, live updates, the website chat, the calendar, the team page, the access log and the settings
// routes, checked end to end. The server runs in this process against a throwaway database; requests are signed the
// way the browser signs them.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DEMO_ROAMING = '1'; // the hosted demo, where many visitors share the three sample sign-ins
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-channels-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';
process.env.EDUCRM_GATEWAY_KEY = 'test-gateway-key';
process.env.EDUCRM_OFFICE_CIDRS = '10.1.0.0/16';

let base = '';
let server: import('node:http').Server;
let db: typeof import('../server/db.ts');
let cfg: typeof import('../server/config.ts');
let sse: typeof import('../server/sse.ts');
let auditLog: typeof import('../server/audit.ts');
let core: typeof import('../server/routes-core.ts');

type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string; ip: string };
const subtle = globalThis.crypto.subtle;
const DAY = 86_400_000;

/** The headers a registered device sends: its id, a timestamp, a one-time nonce and a signature over the request. */
async function sign(d: Device, method: string, path: string, raw = '', extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-test-ip': d.ip, ...extra };
  if (raw) headers['content-type'] = 'application/json';
  if (d.id) {
    const ts = String(Date.now());
    const nonce = randomUUID();
    const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(raw).digest('hex')}`;
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
    Object.assign(headers, { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64') });
  }
  if (d.cookie) headers.cookie = d.cookie;
  return headers;
}
async function call(d: Device, method: string, path: string, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const res = await fetch(base + path, { method, headers: await sign(d, method, path, raw), body: raw || undefined });
  const set = res.headers.get('set-cookie');
  if (set) d.cookie = set.split(';')[0];
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}
/** A request from the public internet: no device, no session. */
async function open(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', 'x-test-ip': '198.51.100.9', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, text, json: text.startsWith('{') ? JSON.parse(text) : null };
}
const hook = (channel: string, body: unknown) => open('POST', `/gateway/in/${channel}`, body, { 'x-gateway-key': 'test-gateway-key' });

let desks = 0;
/** Registers one more office browser, each from its own address, and signs someone in on it. */
async function desk(email: string): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const d: Device = { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '', ip: `10.1.${2 + Math.floor(desks / 200)}.${10 + (desks % 200)}` };
  desks++;
  const enrolled = await call(d, 'POST', '/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: `Desk ${desks}`, publicKey: d.jwk });
  assert.equal(enrolled.status, 200, enrolled.text);
  d.id = enrolled.json.deviceId;
  const signedIn = await call(d, 'POST', '/api/auth/login', { email, password: cfg.config.demoPassword });
  assert.equal(signedIn.status, 200, `${email} signs in: ${signedIn.text}`);
  return d;
}

type Stream = { status: number; text: string; closed: boolean; stop: () => void; ended: Promise<void> };
const streams: Stream[] = [];
/** Opens a live stream and collects what arrives. `ended` settles when the server closes it. */
async function listen(path: string, headers: Record<string, string> = {}): Promise<Stream> {
  const stop = new AbortController();
  const res = await fetch(base + path, { headers, signal: stop.signal });
  const got: Stream = { status: res.status, text: '', closed: false, stop: () => stop.abort(), ended: Promise.resolve() };
  if (res.status !== 200) { got.text = await res.text(); return got; }
  const reader = res.body!.getReader();
  got.ended = (async () => {
    try { for (;;) { const { done, value } = await reader.read(); if (done) break; got.text += Buffer.from(value).toString('utf8'); } got.closed = true; } catch { /* stopped by the test */ }
  })();
  streams.push(got);
  return got;
}
const events = async (d: Device) => listen('/api/events', await sign(d, 'GET', '/api/events'));
const soon = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const within = (p: Promise<unknown>, ms = 2000) => Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
/** Waits until something is true, for as long as a held-back live update can take to arrive. */
async function until(check: () => boolean, ms = 2500) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await soon(20);
  return check();
}
const count = (text: string, piece: string) => text.split(piece).length - 1;
/** An object written to break its own conversion to text or a number may be refused by the route, or before it gets there. */
const turnedAway = (r: { status: number; json: any }, code: string) => r.status === 400 && [code, 'bad_json'].includes(r.json?.error);
/** The frames of one event name that arrived on a stream, as their data. */
const frames = (s: Stream, event: string) => [...s.text.matchAll(new RegExp(`event: ${event}\\n(?:id: [^\\n]*\\n)?data: ([^\\n]*)\\n`, 'g'))].map((m) => JSON.parse(m[1]));
const ownedBy = (owner: string, n = 1) => db.all<any>("SELECT * FROM students WHERE owner_id=? AND lost_at IS NULL AND stage NOT IN ('New','Enrolled') ORDER BY id LIMIT ?", owner, n);
/** A time at night some days ahead, where the sample calendar is empty: slot 0, 1, 2... are an hour apart. */
const night = (day: number, slot = 0) => core.dayStart() + day * DAY + (1 + slot) * 3_600_000;

let manager: Device, lead: Device, vikram: Device, rahul: Device;

before(async () => {
  cfg = await import('../server/config.ts');
  db = await import('../server/db.ts');
  sse = await import('../server/sse.ts');
  auditLog = await import('../server/audit.ts');
  core = await import('../server/routes-core.ts');
  server = (await import('../server/index.ts')).server;
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  manager = await desk('manager@educrm.test');
  lead = await desk('lead@educrm.test');
  vikram = await desk('counsellor@educrm.test'); // u_c1, one of the three shared sample sign-ins
  rahul = await desk('rahul@educrm.test'); // u_c2, an ordinary account
});
after(() => {
  for (const s of streams) s.stop();
  sse.endStreams();
  server.close();
  server.closeAllConnections();
});

// ── Live updates ─────────────────────────────────────────────────────────────────────────────────────────────────

test('one browser holds eight live streams and one person twenty-four; the next is asked to wait, and gets in when one closes', async () => {
  const a = await desk('sneha@educrm.test');
  const held = [];
  for (let i = 0; i < sse.MAX_STREAMS_PER_DEVICE; i++) held.push(await events(a));
  assert.deepEqual([...new Set(held.map((s) => s.status))], [200]);
  const ninth = await events(a);
  assert.equal(ninth.status, 429, 'the ninth stream of one browser is refused');
  assert.equal(JSON.parse(ninth.text).error, 'slow_down');
  held[0].stop();
  assert.equal(await until(() => false, 150), false); // let the server see the close
  const again = await events(a);
  assert.equal(again.status, 200, 'a closed tab frees its place');
  held[0] = again;
  // The same person on more browsers: twenty-four in all, wherever they are open.
  const more = [await desk('sneha@educrm.test'), await desk('sneha@educrm.test')];
  for (const d of more) for (let i = 0; i < sse.MAX_STREAMS_PER_DEVICE; i++) held.push(await events(d));
  assert.equal(held.filter((s) => s.status === 200).length, sse.MAX_STREAMS_PER_USER);
  const fourth = await desk('sneha@educrm.test');
  assert.equal((await events(fourth)).status, 429, 'the twenty-fifth stream of one person is refused on any browser');
  for (const s of held) s.stop();
});

test('the demo\'s shared sample sign-ins are capped per browser only; in a real office the same account is capped per person', async () => {
  const browsers = [vikram, await desk('counsellor@educrm.test'), await desk('counsellor@educrm.test'), await desk('counsellor@educrm.test')];
  const held = [];
  for (const d of browsers.slice(0, 3)) for (let i = 0; i < sse.MAX_STREAMS_PER_DEVICE; i++) held.push(await events(d));
  const visitor = await events(browsers[3]);
  assert.equal(visitor.status, 200, 'a roomful of visitors on one sample sign-in each keep their live updates');
  held.push(visitor);
  assert.equal((await events(browsers[0])).status, 429, 'each browser is still held to its own eight');
  cfg.config.demoRoaming = false;
  try {
    assert.equal((await events(browsers[3])).status, 429, 'outside demo mode the account is one person, and twenty-four is the cap');
  } finally { cfg.config.demoRoaming = true; }
  for (const s of held) s.stop();
  await soon();
});

test('a live stream ends when its sign-in ends, and follows a change of team', async () => {
  const d = await desk('sneha@educrm.test');
  const a = await events(d);
  assert.equal(a.status, 200);
  const s = ownedBy('u_c3')[0];
  assert.equal((await call(d, 'POST', '/api/auth/logout', {})).status, 200);
  // The next thing that would have been sent on it finds the sign-in gone: the stream is closed and nothing is sent.
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/note`, { body: 'Parents will visit on Friday.' })).status, 200);
  assert.equal(await within(a.ended), true, 'signing out closes the stream');
  assert.deepEqual([a.closed, a.text.includes('event:')], [true, false], 'cleanly, with nothing sent to it after the sign-out');
  // A session that has run out, without any request noticing.
  assert.equal((await call(d, 'POST', '/api/auth/login', { email: 'sneha@educrm.test', password: cfg.config.demoPassword })).status, 200);
  const b = await events(d);
  db.run('UPDATE sessions SET expires_at=1 WHERE device_id=?', d.id);
  sse.checkStreams(); // what the 25-second timer runs when nothing is being published
  assert.equal(await within(b.ended), true, 'a session that has run out closes the stream');
  // A session left idle for longer than the office allows: the next request would be refused, so the stream ends too.
  assert.equal((await call(d, 'POST', '/api/auth/login', { email: 'sneha@educrm.test', password: cfg.config.demoPassword })).status, 200);
  const idle = await events(d);
  db.run('UPDATE sessions SET last_at=? WHERE device_id=?', Date.now() - 61 * 60_000, d.id);
  sse.checkStreams();
  assert.equal(await within(idle.ended), true, 'an idle session closes the stream');
  // A team lead moved to another team stops hearing about the old one.
  const l = await events(lead);
  await soon();
  db.run("UPDATE users SET team='South' WHERE id='u_lead'");
  try {
    sse.checkStreams();
    assert.equal((await call(manager, 'POST', `/api/students/${s.id}/note`, { body: 'Asked about hostel fees.' })).status, 200);
    await soon(150);
    assert.ok(!l.text.includes(s.id), 'no event about a student of the team they left');
  } finally { db.run("UPDATE users SET team='North' WHERE id='u_lead'"); }
  sse.checkStreams();
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/note`, { body: 'Will call back on Monday.' })).status, 200);
  assert.equal(await until(() => l.text.includes(s.id)), true, 'back in the team, the events come again');
  l.stop();
});

test('an event goes only to the people it concerns, carries no contact detail, and a burst reaches each of them once', async () => {
  const s = ownedBy('u_c1')[0];
  const phone = (await import('../server/crypto.ts')).unseal(s.phone_enc);
  const [m, l, own, other] = [await events(manager), await events(lead), await events(vikram), await events(rahul)];
  await soon();
  const sim = await call(vikram, 'POST', '/api/simulate/whatsapp', { studentId: s.id, text: 'Please send the fee structure.' });
  assert.equal(sim.status, 200, sim.text);
  assert.equal(await until(() => [m, l, own].every((x) => frames(x, 'queue').length === 1 && frames(x, 'interaction').some((f) => f.studentId === s.id))), true, 'the owner, their lead and the manager are told');
  await soon(150);
  assert.equal(other.text.includes('event:'), false, `a counsellor it does not concern hears nothing: ${other.text}`);
  for (const x of [m, l, own]) assert.ok(!x.text.includes(phone) && !x.text.includes(phone.slice(-4)), 'ids only, never a number');
  // Thirty-five changes inside a second: one notification now, one for everything that followed.
  await soon(1100);
  const before = frames(m, 'queue').length;
  for (let i = 0; i < 25; i++) sse.publish('queue', {});
  for (let i = 0; i < 10; i++) { await soon(20); sse.publish('queue', {}); sse.publish('interaction', { studentId: i % 2 ? 'stu_a' : 'stu_b' }); }
  await soon(1300);
  assert.equal(frames(m, 'queue').length - before, 2, 'thirty-five queue events reach a screen as two');
  assert.deepEqual(frames(m, 'interaction').filter((f) => /^stu_[ab]$/.test(f.studentId)).map((f) => f.studentId).sort(), ['stu_a', 'stu_b'], 'each record that changed is named once');
  for (const x of [m, l, own, other]) x.stop();
});

/** Stands in for a connection: records what is written and how it was closed. */
function socket(over: Record<string, unknown> = {}) {
  const on: Record<string, () => void> = {};
  const s: any = {
    wrote: [] as string[], ended: false, cut: false, writableEnded: false, destroyed: false, writableLength: 0,
    writeHead() {}, on(ev: string, fn: () => void) { on[ev] = fn; return s; },
    write(chunk: string) { if (s.destroyed || s.writableEnded) throw new Error('written to after it closed'); s.wrote.push(chunk); return true; },
    end() { s.ended = true; s.writableEnded = true; on.close?.(); }, destroy() { s.cut = true; s.destroyed = true; on.close?.(); },
    ...over,
  };
  return s;
}
const someone = (id: string) => ({ id, name: 'Test Person', email: `${id}@example.com`, role: 'counsellor', team: 'North', status: 'active' }) as any;

test('a connection that has died, stalled or errors on write is cut off and never written to again', async () => {
  // Gone without telling anyone: no close event, the socket is simply dead.
  const dead = socket();
  assert.equal(sse.subscribeStaff(dead, someone('u_t1'), 'dev_t1'), true);
  dead.destroyed = true;
  sse.publish('queue', {}, (u) => u.id === 'u_t1');
  await soon(30);
  assert.equal(dead.wrote.join('').includes('event:'), false, 'nothing is written to a dead socket');
  // A reader that stopped reading: what is unsent has piled up.
  const stalled = socket();
  sse.subscribeStaff(stalled, someone('u_t2'), 'dev_t2');
  stalled.writableLength = 200_000;
  sse.publish('queue', {}, (u) => u.id === 'u_t2');
  await soon(30);
  assert.deepEqual([stalled.cut, stalled.wrote.join('').includes('event:')], [true, false], 'a stalled stream is cut, not fed');
  // A write that throws.
  const broken = socket({ write() { throw new Error('EPIPE'); } });
  assert.doesNotThrow(() => sse.subscribeStaff(broken, someone('u_t3'), 'dev_t3'));
  assert.doesNotThrow(() => sse.publish('queue', {}, (u) => u.id === 'u_t3'));
  await soon(30);
  assert.equal(broken.cut, true);
  // None of them holds a place any more: the same browser can open its eight again.
  for (let i = 0; i < sse.MAX_STREAMS_PER_DEVICE; i++) assert.equal(sse.subscribeStaff(socket(), someone('u_t2'), 'dev_t2'), true);
  assert.equal(sse.subscribeStaff(socket(), someone('u_t2'), 'dev_t2'), false);
  sse.dropDevice('dev_t2');
  const healthy = socket();
  sse.subscribeStaff(healthy, someone('u_t4'), 'dev_t4');
  sse.dropUser('u_t4');
  assert.deepEqual([healthy.ended, healthy.cut], [true, false], 'a dropped stream is ended cleanly');
  sse.publish('queue', {}, (u) => u.id === 'u_t4');
  await soon(30);
  assert.equal(healthy.wrote.join('').includes('event:'), false, 'and is not written to afterwards');
});

// ── Website chat ─────────────────────────────────────────────────────────────────────────────────────────────────

const chatForm = (over: Record<string, unknown> = {}) => ({ name: 'Asha Verma', phone: '55500 12345', text: 'Is the hostel open to first years?', consent: true, ...over });
const visitorStream = (token: string, headers: Record<string, string> = {}) => listen(`/public/chat/stream?token=${encodeURIComponent(token)}`, headers);
const lastOut = (studentId: string) => db.get<any>("SELECT id, status, at, body FROM interactions WHERE student_id=? AND channel='chat' AND direction='out' ORDER BY at DESC, rowid DESC LIMIT 1", studentId);

test('a chat reply sent while the visitor is away waits for them, arrives when they come back, and the counsellor is told the truth', async () => {
  const started = await open('POST', '/public/chat/start', chatForm({ name: 'Away Visitor' }));
  assert.equal(started.status, 200, started.text);
  const token = started.json.token as string;
  const s = db.get<any>("SELECT * FROM students WHERE name='Away Visitor'");
  const staff = await events(manager);
  await soon();
  // Nobody is listening: the visitor has gone to another page.
  const first = await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'Yes, from the first year.' });
  assert.deepEqual([first.status, first.json.status], [200, 'waiting'], 'the counsellor is told it is waiting, not that it was sent');
  assert.equal(lastOut(s.id).status, 'waiting');
  const shown = (await call(manager, 'GET', `/api/students/${s.id}`)).json.timeline.find((i: any) => i.id === first.json.id);
  assert.equal(shown.status, 'waiting', 'and the timeline says the same');
  // The visitor comes back: the page opens its stream and is handed what it missed.
  const back = await visitorStream(token);
  assert.equal(back.status, 200);
  assert.equal(await until(() => frames(back, 'reply').length === 1), true, back.text);
  assert.deepEqual(frames(back, 'reply')[0], { text: 'Yes, from the first year.', at: lastOut(s.id).at });
  assert.ok(back.text.includes(`id: ${lastOut(s.id).at}\n`), 'each reply carries its time as the event id');
  assert.equal(lastOut(s.id).status, 'delivered', 'now it has reached the visitor');
  assert.equal(await until(() => frames(staff, 'interaction').some((f) => f.studentId === s.id && f.receipt === true)), true, 'and the open record is told to refresh its tick');
  // With the page open, a reply is delivered at once.
  const second = await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'Shall we call you?' });
  assert.equal(second.json.status, 'delivered');
  assert.equal(await until(() => frames(back, 'reply').length === 2), true);
  const seen = lastOut(s.id).at;
  // The connection drops. Replies keep being written to the record.
  back.stop();
  await soon(150);
  const third = await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'Fees are on the way by WhatsApp.' });
  assert.equal(third.json.status, 'waiting');
  // The browser reconnects by itself and says which reply it saw last: it gets the one after it, and only that one.
  const again = await visitorStream(token, { 'last-event-id': String(seen) });
  assert.equal(await until(() => frames(again, 'reply').length === 1), true);
  assert.deepEqual(frames(again, 'reply').map((f) => f.text), ['Fees are on the way by WhatsApp.']);
  // A reply written to a connection that had already died was marked delivered but never seen: asking from an
  // earlier point brings it again.
  const earlier = await visitorStream(token, { 'last-event-id': String(seen - 1) });
  assert.equal(await until(() => frames(earlier, 'reply').length === 2), true);
  assert.deepEqual(frames(earlier, 'reply').map((f) => f.text), ['Shall we call you?', 'Fees are on the way by WhatsApp.']);
  // A fresh page with nothing waiting is sent nothing twice.
  const fresh = await visitorStream(token);
  await soon(150);
  assert.equal(frames(fresh, 'reply').length, 0);
  for (const x of [staff, again, earlier, fresh]) x.stop();
});

test('a reply is marked delivered only when it was handed over: not by a probe, and not when there were more than one page could be sent', async () => {
  const started = await open('POST', '/public/chat/start', chatForm({ name: 'Long Absent Visitor', phone: '5550067811' }));
  const token = started.json.token as string;
  const s = db.get<any>("SELECT * FROM students WHERE name='Long Absent Visitor'");
  const waiting = () => db.get<any>("SELECT COUNT(*) n FROM interactions WHERE student_id=? AND channel='chat' AND direction='out' AND status='waiting'", s.id).n;
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'Reply number 0' })).json.status, 'waiting');
  for (const path of ['history', 'stream']) {
    const probe = await fetch(`${base}/public/chat/${path}?token=${encodeURIComponent(token)}`, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    assert.equal(probe.status, 200, `HEAD ${path} is answered and ends`);
    assert.equal(waiting(), 1, `HEAD ${path} has shown the visitor nothing`);
  }
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'Still away?' })).json.status, 'waiting', 'a probe is not an open page');
  const { addInteraction } = await import('../server/students.ts');
  for (let i = 2; i < 55; i++) addInteraction({ studentId: s.id, channel: 'chat', direction: 'out', kind: 'message', body: `Reply number ${i}`, status: 'waiting' });
  const back = await visitorStream(token);
  assert.equal(await until(() => frames(back, 'reply').length === 50), true);
  assert.equal(waiting(), 5, 'the five that did not fit still say they are waiting');
  assert.equal((await open('GET', `/public/chat/history?token=${encodeURIComponent(token)}`)).json.rows.filter((r: any) => r.direction === 'out').length, 55);
  assert.equal(waiting(), 0, 'the history had them all');
  back.stop();
});

test('the chat history is the visitor\'s own conversation and nothing else on the record', async () => {
  const started = await open('POST', '/public/chat/start', chatForm({ name: 'History Visitor', phone: '5550067890', text: 'Call me on 98765 43210 after six.' }));
  const token = started.json.token as string;
  const s = db.get<any>("SELECT * FROM students WHERE name='History Visitor'");
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/note`, { body: 'Internal: the father decides.' })).status, 200);
  assert.equal((await call(manager, 'POST', '/api/assign', { studentId: s.id, userId: 'u_c2' })).status, 200); // writes a system line
  assert.equal((await call(manager, 'POST', '/api/simulate/sms', { studentId: s.id, text: 'An SMS on the same record.' })).status, 200);
  assert.equal((await call(manager, 'POST', `/api/students/${s.id}/send`, { channel: 'chat', body: 'We will call you after six.' })).json.status, 'waiting');
  assert.equal((await open('POST', '/public/chat/send', { token, text: 'Thank you.' })).status, 200);
  const h = await open('GET', `/public/chat/history?token=${encodeURIComponent(token)}`);
  assert.equal(h.status, 200, h.text);
  const { redact } = await import('../server/crypto.ts');
  assert.deepEqual(h.json.rows.map((r: any) => [r.direction, r.text]), [
    ['in', redact('Call me on 98765 43210 after six.')], ['out', 'We will call you after six.'], ['in', 'Thank you.'],
  ], 'chat messages only, oldest first, with a typed number masked');
  for (const r of h.json.rows) assert.deepEqual(Object.keys(r).sort(), ['at', 'direction', 'text']);
  assert.ok(h.json.rows.every((r: any) => Number.isSafeInteger(r.at)));
  for (const leak of ['Internal', 'Assigned', 'Reassigned', 'SMS', s.id, 'Rahul', 'u_c2', '98765', '43210']) assert.ok(!h.text.includes(leak), `nothing else from the record: ${leak}`);
  assert.equal(lastOut(s.id).status, 'delivered', 'reading the history is the visitor receiving what was waiting');
  // Only the token opens it, and only its own conversation.
  assert.deepEqual([(await open('GET', '/public/chat/history')).status, (await open('GET', '/public/chat/history?token=guess')).json.error], [401, 'chat_ended']);
  const other = (await open('POST', '/public/chat/start', chatForm({ name: 'Other Visitor', text: 'A different question.' }))).json.token;
  assert.deepEqual((await open('GET', `/public/chat/history?token=${encodeURIComponent(other)}`)).json.rows.map((r: any) => r.text), ['A different question.']);
  // A page that keeps asking is slowed down; the conversation itself is untouched.
  let last = 200;
  let asked = 1;
  for (; asked < 70 && last === 200; asked++) last = (await open('GET', `/public/chat/history?token=${encodeURIComponent(token)}`)).status;
  assert.deepEqual([last, asked], [429, 61], 'sixty reads in five minutes, then slow_down');
  assert.equal((await open('POST', '/public/chat/send', { token, text: 'Still here.' })).status, 200);
});

test('a chat started or a message sent twice with the same key is written once; a mistyped number is named', async () => {
  const students = () => db.get<any>("SELECT COUNT(*) n FROM students WHERE name='Double Start'").n;
  const once = randomUUID();
  const a = await open('POST', '/public/chat/start', chatForm({ name: 'Double Start', once }));
  const b = await open('POST', '/public/chat/start', chatForm({ name: 'Double Start', once }));
  assert.deepEqual([a.status, b.status, students()], [200, 200, 1], 'a double click on Start opens one enquiry');
  assert.equal(a.json.token, b.json.token, 'and both answers hold the same conversation');
  // The key alone is not enough: another address, or another form, is another visitor.
  assert.notEqual((await open('POST', '/public/chat/start', chatForm({ name: 'Double Start', once }), { 'x-test-ip': '198.51.100.77' })).json.token, a.json.token);
  assert.notEqual((await open('POST', '/public/chat/start', chatForm({ name: 'Double Start', once, text: 'Something else.' }))).json.token, a.json.token);
  assert.equal(students(), 3);
  // Without a key every start is its own enquiry, even for a number already on file.
  await open('POST', '/public/chat/start', chatForm({ name: 'Double Start' }));
  assert.equal(students(), 4);
  // A message sent again after a slow answer.
  const s = db.get<any>('SELECT student_id FROM chats WHERE token_hash=?', createHash('sha256').update(a.json.token).digest('hex')).student_id;
  const lines = () => db.get<any>("SELECT COUNT(*) n FROM interactions WHERE student_id=? AND channel='chat' AND direction='in'", s).n;
  const key = randomUUID();
  for (let i = 0; i < 3; i++) assert.equal((await open('POST', '/public/chat/send', { token: a.json.token, text: 'Are you there?', once: key })).status, 200);
  assert.equal(lines(), 2, 'the first question and one "Are you there?"');
  await open('POST', '/public/chat/send', { token: a.json.token, text: 'Are you there?' });
  assert.equal(lines(), 3, 'said again on purpose, it is written again');
  // What is wrong with the form is said by field.
  const refused = async (over: Record<string, unknown>) => { const r = await open('POST', '/public/chat/start', chatForm(over)); return [r.status, r.json.error]; };
  assert.deepEqual(await refused({ phone: '98765 4321' }), [400, 'bad_phone'], 'nine digits');
  assert.deepEqual(await refused({ phone: '' }), [400, 'bad_form'], 'no number at all');
  assert.deepEqual(await refused({ name: 'A' }), [400, 'bad_form']);
  assert.deepEqual(await refused({ text: '' }), [400, 'bad_form']);
  assert.deepEqual(await refused({ consent: false }), [400, 'consent_required']);
  assert.deepEqual(await refused({ phone: '+91 98765 43210', name: 'Prefixed Number' }), [200, undefined], 'a country code in front is fine');
});

test('one address may start a dozen chats in ten minutes; on the demo, where a room shares one address, sixty', async () => {
  const start = (ip: string, i: number) => open('POST', '/public/chat/start', chatForm({ name: `Crowd ${i}` }), { 'x-test-ip': ip }).then((r) => r.status);
  cfg.config.demo = false;
  try {
    const real = [];
    for (let i = 0; i < 13; i++) real.push(await start('198.51.100.20', i));
    assert.deepEqual([real.slice(0, 12).every((s) => s === 200), real[12]], [true, 429], 'a real office keeps its limit of twelve');
  } finally { cfg.config.demo = true; }
  const demo = [];
  for (let i = 0; i < 13; i++) demo.push(await start('198.51.100.21', i));
  assert.equal(demo.every((s) => s === 200), true, 'the thirteenth visitor in the room is not turned away');
});

// ── Calendar ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('the calendar shows a manager every session, a team lead the team\'s and a counsellor their own, each naming its owner', async () => {
  const [mine] = ownedBy('u_c1');
  const [theirs] = ownedBy('u_c2');
  const at = night(9);
  const a = await call(vikram, 'POST', '/api/appointments', { studentId: mine.id, kind: 'call', startAt: at, minutes: 30 });
  const b = await call(rahul, 'POST', '/api/appointments', { studentId: theirs.id, kind: 'video', startAt: at, minutes: 30 });
  assert.deepEqual([a.status, b.status], [200, 200], a.text + b.text);
  // Another team, which the North lead has no business seeing.
  db.run("INSERT INTO users(id,name,email,role,team,pass_hash,status,created_at) VALUES('u_s1','South Counsellor','south1@educrm.test','counsellor','South','x','active',?)", Date.now());
  db.run("INSERT INTO students(id,name,stage,stage_at,owner_id,created_at,consent_channels) VALUES('stu_south','South Student','Contacted',?,'u_s1',?,'[]')", Date.now(), Date.now());
  db.run("INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status) VALUES('apt_south','stu_south','u_s1','call',?,30,'booked')", at);
  const week = (d: Device, extra = '') => call(d, 'GET', `/api/calendar?from=${at - 3_600_000}&to=${at + 3_600_000}${extra}`);
  const seen = async (d: Device, extra = '') => (await week(d, extra)).json.rows.map((r: any) => r.id).sort();
  assert.deepEqual(await seen(manager), [a.json.id, b.json.id, 'apt_south'].sort(), 'a manager sees every owner');
  assert.deepEqual(await seen(lead), [a.json.id, b.json.id].sort(), 'a lead sees the team');
  assert.deepEqual(await seen(vikram), [a.json.id], 'a counsellor sees their own');
  const m = (await week(manager)).json;
  assert.deepEqual(m.rows.map((r: any) => [r.id, r.ownerId, r.ownerName]).sort(), [[a.json.id, 'u_c1', 'Vikram Singh'], [b.json.id, 'u_c2', 'Rahul Bose'], ['apt_south', 'u_s1', 'South Counsellor']].sort(), 'each row names whose it is');
  assert.equal(m.zone, cfg.config.zone, 'and the answer says which time zone the grid is in');
  assert.ok(m.owners.some((o: any) => o.id === 'u_s1' && o.name === 'South Counsellor') && m.owners.some((o: any) => o.id === 'u_c1'));
  const l = (await week(lead)).json;
  assert.ok(l.owners.some((o: any) => o.id === 'u_lead') && l.owners.some((o: any) => o.id === 'u_c2') && !l.owners.some((o: any) => o.id === 'u_s1' || o.id === 'u_manager'), 'a lead may pick from their own team');
  assert.deepEqual((await week(vikram)).json.owners, [{ id: 'u_c1', name: 'Vikram Singh' }]);
  // One person's calendar on request, never beyond what the viewer may see.
  assert.deepEqual(await seen(manager, '&owner=u_c2'), [b.json.id]);
  assert.deepEqual(await seen(lead, '&owner=u_s1'), []);
  assert.deepEqual(await seen(vikram, '&owner=u_c2'), []);
  // A student who leaves the viewer's reach is no longer named, whoever holds the session.
  db.run("UPDATE students SET owner_id='u_s1' WHERE id=?", theirs.id);
  try { assert.deepEqual(await seen(lead), [a.json.id]); } finally { db.run("UPDATE students SET owner_id='u_c2' WHERE id=?", theirs.id); }
});

test('the calendar takes any date without failing, looks a year either way at most, and logs a week once', async () => {
  const d = await desk('imran@educrm.test');
  const logged = () => db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='calendar.view' AND actor_id='u_c4'").n;
  for (const from of ['1e17', 'Infinity', '-Infinity', 'abc', '', '-1', '9007199254740993', '1.5']) {
    const r = await call(d, 'GET', `/api/calendar?from=${from}`);
    assert.deepEqual([r.status, Array.isArray(r.json.rows)], [200, true], `from=${from}`);
  }
  assert.equal((await call(d, 'GET', `/api/calendar?from=${Date.now()}&to=1e17`)).status, 200);
  const before = logged();
  const week = Math.floor(Date.now() / (7 * DAY)) * 7 * DAY + 14 * DAY;
  for (let i = 0; i < 120; i++) await call(d, 'GET', `/api/calendar?from=${week + i * 1000}`);
  assert.equal(logged() - before, 1, 'a hundred and twenty different instants of one week are one view of that week');
  // Dates spread over two centuries land on the weeks of two years, so the log cannot be filled this way.
  for (let i = 0; i < 300; i++) await call(d, 'GET', `/api/calendar?from=${Date.now() + (i - 150) * 250 * DAY}`);
  assert.ok(logged() - before <= 8, `three hundred far-apart dates wrote ${logged() - before} log rows`);
  // And a loop is stopped outright.
  let last = 200;
  let asked = 0;
  for (; asked < 400 && last === 200; asked++) last = (await call(d, 'GET', `/api/calendar?from=${week}`)).status;
  assert.equal(last, 429, 'six hundred a minute for one person, then slow_down');
});

test('a session cannot be booked or moved into the past, to a time that is not a time, or onto another session', async () => {
  const [s, other] = ownedBy('u_c1', 2);
  const book = (startAt: unknown, extra: Record<string, unknown> = {}) => call(vikram, 'POST', '/api/appointments', { studentId: s.id, kind: 'call', startAt, minutes: 30, ...extra });
  const refused = async (startAt: unknown) => { const r = await book(startAt); return [r.status, r.json.error]; };
  for (const bad of [Date.now() - 10 * 60_000, 1e17, 9007199254740993, -1e17, { ms: night(12) }, [night(12)], null, 'tomorrow', '1e17', 1.5, Date.now() + 3 * 366 * DAY, true]) {
    assert.deepEqual(await refused(bad), [400, 'bad_time'], JSON.stringify(bad));
  }
  assert.ok(turnedAway(await book({ toString: 1 }), 'bad_time'));
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM appointments WHERE student_id=? AND start_at>?', s.id, core.dayStart() + 10 * DAY).n, 0, 'nothing was stored for a refused time');
  // Early mornings and Sundays are the office's own business.
  const sunday = night(12 + ((7 - new Date(night(12)).getDay()) % 7), 5); // 06:00 on a Sunday
  assert.equal(new Date(sunday).getDay(), 0);
  const a = await book(sunday);
  assert.equal(a.status, 200, a.text);
  // A form that sat open for two minutes is still accepted: the past starts a few minutes back.
  const unowned = db.get<any>('SELECT id FROM students WHERE owner_id IS NULL AND lost_at IS NULL LIMIT 1');
  assert.equal((await call(manager, 'POST', '/api/appointments', { studentId: unowned.id, kind: 'call', startAt: Date.now() - 2 * 60_000, minutes: 15 })).status, 200);
  // The same slot twice.
  assert.deepEqual(await refused(sunday + 15 * 60_000), [409, 'slot_taken']);
  const b = await book(sunday + 3_600_000);
  assert.equal(b.status, 200);
  // Moving is held to the same rules as booking.
  const move = async (id: string, body: unknown) => { const r = await call(vikram, 'PATCH', `/api/appointments/${id}`, body); return r.status === 200 ? 200 : [r.status, r.json.error]; };
  assert.deepEqual(await move(b.json.id, { startAt: sunday + 15 * 60_000 }), [409, 'slot_taken'], 'onto another session');
  assert.deepEqual(await move(b.json.id, { startAt: 1e17 }), [400, 'bad_time']);
  assert.deepEqual(await move(b.json.id, { startAt: { ms: 1 } }), [400, 'bad_time']);
  assert.ok(turnedAway(await call(vikram, 'PATCH', `/api/appointments/${b.json.id}`, { startAt: { toString: 1 } }), 'bad_time'));
  assert.deepEqual(await move(b.json.id, { startAt: Date.now() - 3_600_000 }), [400, 'bad_time'], 'into the past');
  assert.equal(db.get<any>('SELECT start_at FROM appointments WHERE id=?', b.json.id).start_at, sunday + 3_600_000, 'a refused move changes nothing');
  assert.equal((await call(vikram, 'GET', `/api/students/${s.id}`)).status, 200, 'and the record still opens');
  assert.equal(await move(b.json.id, { startAt: sunday + 2 * 3_600_000 }), 200, 'to a free time');
  assert.equal(await move(b.json.id, { startAt: sunday + 2 * 3_600_000 }), 200, 'the same move again changes nothing and is fine');
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM interactions WHERE student_id=? AND body LIKE 'Call moved to%'", s.id).n, 1);
  // Done, and back to booked when that was a slip. A session that has already started can still be marked.
  db.run('UPDATE appointments SET start_at=? WHERE id=?', Date.now() - 3_600_000, a.json.id);
  assert.equal(await move(a.json.id, { status: 'done' }), 200, 'the time it already has is not checked again');
  assert.equal(await move(a.json.id, { status: 'booked' }), 200);
  assert.equal(db.get<any>('SELECT status FROM appointments WHERE id=?', a.json.id).status, 'booked');
  // A cancelled session cannot come back onto a slot that has since been given away.
  assert.equal(await move(b.json.id, { status: 'cancelled' }), 200);
  const c = await call(vikram, 'POST', '/api/appointments', { studentId: other.id, kind: 'call', startAt: sunday + 2 * 3_600_000, minutes: 30 });
  assert.equal(c.status, 200, c.text);
  assert.deepEqual(await move(b.json.id, { status: 'booked' }), [409, 'slot_taken']);
  // A second click on Book.
  const once = randomUUID();
  const first = await book(sunday + 5 * 3_600_000, { once });
  const second = await book(sunday + 5 * 3_600_000, { once });
  assert.deepEqual([first.status, second.status, second.json.id], [200, 200, first.json.id], 'the same key gets the same booking back');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM appointments WHERE student_id=? AND start_at=?', s.id, sunday + 5 * 3_600_000).n, 1);
  assert.deepEqual(await refused(sunday + 5 * 3_600_000), [409, 'slot_taken'], 'without the key it is a second booking, and the slot is taken');
});

// ── Pipeline and team ────────────────────────────────────────────────────────────────────────────────────────────

const SCOPES: [string, () => Device, string, string[]][] = [
  ['manager', () => manager, '1=1', []],
  ['lead', () => lead, '(s.owner_id IS NULL OR s.owner_id IN (SELECT id FROM users WHERE team=?))', ['North']],
  ['counsellor', () => vikram, 's.owner_id=?', ['u_c1']],
];

test('the pipeline gives every role the counts and cards the stage-by-stage statements gave', async () => {
  const { STAGES } = await import('../server/types.ts');
  for (const [role, who, sql, params] of SCOPES) {
    const r = await call(who(), 'GET', '/api/pipeline');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.lanes.map((l: any) => l.stage), [...STAGES]);
    for (const lane of r.json.lanes) {
      const total = db.get<any>(`SELECT COUNT(*) n FROM students s WHERE ${sql} AND s.stage=? AND s.lost_at IS NULL`, ...params, lane.stage).n;
      const cards = db.all<any>(`SELECT s.id FROM students s WHERE ${sql} AND s.stage=? AND s.lost_at IS NULL ORDER BY (s.waiting_since IS NULL), (s.next_due_at IS NULL), s.next_due_at, s.last_contact_at DESC LIMIT 12`, ...params, lane.stage).map((x) => x.id);
      assert.deepEqual([lane.total, lane.rows.map((x: any) => x.id)], [total, cards], `${role}, ${lane.stage}`);
    }
  }
  const own = await call(manager, 'GET', '/api/pipeline?mine=1');
  assert.deepEqual(own.json.lanes.map((l: any) => [l.total, l.rows.length]), own.json.lanes.map(() => [0, 0]), 'a lane with nobody in it is an empty lane');
});

test('the team page gives the workloads, the waiting figures and the suggestions the per-person statements gave', async () => {
  const allocate = await import('../server/allocate.ts');
  // A few leads with no owner, so there is something to suggest for.
  for (const course of ['BBA', 'B.Tech CSE', 'MBA']) db.run("INSERT INTO students(id,name,course,stage,stage_at,created_at,consent_channels) VALUES(?,?,?,'New',?,?,'[]')", `stu_${randomUUID().slice(0, 8)}`, `Unowned ${course}`, course, Date.now(), Date.now());
  for (const [role, who] of [['manager', manager], ['lead', lead]] as const) {
    const now = Date.now();
    const r = await call(who, 'GET', '/api/team');
    assert.equal(r.status, 200, r.text);
    const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
    assert.ok(r.json.counsellors.length >= 5);
    for (const p of r.json.counsellors) {
      const c = db.get<any>(
        `SELECT SUM(stage<>'Enrolled' AND lost_at IS NULL) open, SUM(waiting_since IS NOT NULL AND lost_at IS NULL) waiting,
                SUM(waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled' AND lost_at IS NULL) overdue, SUM(enrolled_at>=?) enrolled FROM students WHERE owner_id=?`, core.dayStart(), monthStart, p.id);
      assert.deepEqual([p.open, p.waiting, p.overdue, p.enrolled], [c.open || 0, c.waiting || 0, c.overdue || 0, c.enrolled || 0], `${role}: ${p.name}`);
    }
    const ids = new Set(r.json.counsellors.map((p: any) => p.id));
    const waiting = db.all<any>('SELECT owner_id, waiting_since FROM students WHERE waiting_since IS NOT NULL AND lost_at IS NULL').filter((w) => ids.has(w.owner_id));
    assert.equal(r.json.figures.waiting, waiting.length, `${role}: waiting`);
    assert.equal(r.json.figures.waitingOverHour, waiting.filter((w) => now - w.waiting_since > 3_600_000).length, `${role}: waiting over an hour`);
    assert.ok(r.json.unassigned.length >= 3);
    for (const u of r.json.unassigned) {
      const to = allocate.suggest(u.course, role === 'lead' ? 'North' : null);
      assert.deepEqual(u.suggest, to ? { id: to.id, name: to.name, open: to.load } : null, `${role}: suggestion for ${u.name}`);
    }
  }
});

test('reassigning a student tells the previous owner as well as the new one, and a second click assigns nothing twice', async () => {
  const s = ownedBy('u_c1', 3)[2];
  const sneha = await desk('sneha@educrm.test');
  const [was, is, bystander, m] = [await events(vikram), await events(rahul), await events(sneha), await events(manager)];
  await soon();
  const once = randomUUID();
  const moved = await call(manager, 'POST', '/api/assign', { studentId: s.id, userId: 'u_c2', once });
  assert.deepEqual([moved.status, moved.json.assigned], [200, 1]);
  const told = (x: Stream) => frames(x, 'interaction').some((f) => f.studentId === s.id) && frames(x, 'queue').length > 0;
  assert.equal(await until(() => told(was)), true, `the previous owner's open record and lists are told to reload: ${was.text}`);
  assert.equal(await until(() => told(is) && told(m)), true, 'so are the new owner and the manager');
  await soon(150);
  assert.ok(!bystander.text.includes(s.id), 'a counsellor who never had the student hears nothing about them');
  assert.equal((await call(vikram, 'GET', `/api/students/${s.id}`)).status, 403, 'what the previous owner reloads into is a refusal, not a stale record');
  const again = await call(manager, 'POST', '/api/assign', { studentId: s.id, userId: 'u_c2', once });
  assert.deepEqual([again.status, again.json.assigned], [200, 1], 'the second click gets the first answer');
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='student.assign' AND target_id=?", s.id).n, 1);
  for (const x of [was, is, bystander, m]) x.stop();
});

// ── Second clicks ────────────────────────────────────────────────────────────────────────────────────────────────

test('resolving an alert a second time is answered calmly and never resumes the account again', async () => {
  db.run("INSERT INTO users(id,name,email,role,team,pass_hash,status,paused_at,created_at) VALUES('u_p1','Paused Person','paused1@educrm.test','counsellor','North','x','paused',?,?)", Date.now(), Date.now());
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES('al_one','paused','u_p1','Paused','Opened many records',?)", Date.now());
  const status = () => db.get<any>("SELECT status FROM users WHERE id='u_p1'").status;
  const resolves = () => db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='alert.resolve' AND target_id='u_p1'").n;
  const first = await call(lead, 'POST', '/api/alerts/al_one/resolve', { resume: true });
  assert.deepEqual([first.status, first.json, status()], [200, { ok: true, already: false, account: 'active' }, 'active']);
  // The account is paused again, for a new reason with its own alert. The old card is clicked once more.
  db.run("UPDATE users SET status='paused', paused_at=? WHERE id='u_p1'", Date.now());
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES('al_two','paused','u_p1','Paused again','Searched many times',?)", Date.now());
  for (const who of [lead, manager]) {
    const again = await call(who, 'POST', '/api/alerts/al_one/resolve', { resume: true });
    assert.deepEqual([again.status, again.json], [200, { ok: true, already: true, account: 'paused' }], 'already reviewed: said calmly, with how things stand');
  }
  assert.deepEqual([status(), resolves()], ['paused', 1], 'nobody was resumed and nothing was logged a second time');
  assert.equal(db.get<any>("SELECT resolved_at FROM alerts WHERE id='al_two'").resolved_at, null, 'the new alert is still open');
  const kept = await call(manager, 'POST', '/api/alerts/al_two/resolve', { resume: false });
  assert.deepEqual([kept.json, status()], [{ ok: true, already: false, account: 'paused' }, 'paused']);
  // What never existed, or belongs to another team, is still "not found", open or closed.
  assert.equal((await call(manager, 'POST', '/api/alerts/al_none/resolve', {})).status, 404);
  db.run("INSERT OR IGNORE INTO users(id,name,email,role,team,pass_hash,status,created_at) VALUES('u_s2','South Two','south2@educrm.test','counsellor','South','x','paused',?)", Date.now());
  db.run("INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES('al_south','paused','u_s2','Paused','Opened many records',?)", Date.now());
  assert.equal((await call(lead, 'POST', '/api/alerts/al_south/resolve', { resume: true })).status, 404);
  assert.equal((await call(manager, 'POST', '/api/alerts/al_south/resolve', {})).status, 200);
  assert.equal((await call(lead, 'POST', '/api/alerts/al_south/resolve', { resume: true })).status, 404, 'closed or not, it is not this lead\'s to see');
  assert.equal((await call(vikram, 'POST', '/api/alerts/al_one/resolve', {})).status, 403);
});

test('removing a network that is already gone is answered calmly; one that is still in force is not called gone', async () => {
  const removals = () => db.get<any>("SELECT COUNT(*) n FROM audit WHERE action='network.remove'").n;
  const once = randomUUID();
  const add = () => call(manager, 'POST', '/api/admin/networks', { cidr: '172.20.0.0/16', label: 'Annexe', once });
  assert.deepEqual([(await add()).status, (await add()).status], [200, 200], 'a second click on Add is the first answer again');
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM networks WHERE cidr='172.20.0.0/16'").n, 1);
  assert.equal((await call(manager, 'POST', '/api/admin/networks', { cidr: '172.20.0.0/16', label: 'Annexe' })).json.error, 'network_exists', 'typed in again on purpose, it is still refused');
  const remove = (cidr: string) => call(manager, 'POST', '/api/admin/networks/remove', { cidr });
  assert.deepEqual((await remove('172.20.0.0/16')).json, { ok: true, already: false });
  assert.deepEqual((await remove('172.20.0.0/16')).json, { ok: true, already: true });
  assert.equal(removals(), 1, 'removed once, logged once');
  assert.equal((await remove('10.1.0.0/16')).status, 404, 'a network set in configuration is still in force, so it is not reported as gone');
  assert.equal((await remove('not a network')).status, 404);
  assert.equal((await call(vikram, 'POST', '/api/admin/networks/remove', { cidr: '172.20.0.0/16' })).status, 403);
  // A device code asked for twice with one key is one code.
  const key = randomUUID();
  const codes = [await call(manager, 'POST', '/api/admin/codes', { label: 'Front desk', once: key }), await call(manager, 'POST', '/api/admin/codes', { label: 'Front desk', once: key })];
  assert.equal(codes[0].json.code, codes[1].json.code);
  assert.equal(db.get<any>("SELECT COUNT(*) n FROM enrol_codes WHERE label='Front desk'").n, 1);
});

// ── Limits and made-up input ─────────────────────────────────────────────────────────────────────────────────────

test('the channel simulator is counted per person, and per browser for the demo\'s shared sign-ins', async () => {
  const flood = async (d: Device, n: number) => { const seen: number[] = []; for (let i = 0; i < n; i++) seen.push((await call(d, 'POST', '/api/simulate/sms', {})).status); return seen; };
  // An ordinary account: thirty a minute, on however many browsers.
  const [a, b] = [await desk('imran@educrm.test'), await desk('imran@educrm.test')];
  const first = await flood(a, 31);
  assert.deepEqual([first.slice(0, 30).every((s) => s === 200), first[30]], [true, 429]);
  const blocked = await call(b, 'POST', '/api/simulate/sms', {});
  assert.deepEqual([blocked.status, blocked.json.error], [429, 'slow_down'], 'the same person on another browser has no second allowance');
  // A shared sample sign-in on the demo: each visitor's browser has its own.
  const [v1, v2] = [await desk('lead@educrm.test'), await desk('lead@educrm.test')];
  assert.equal((await flood(v1, 31))[30], 429);
  assert.equal((await call(v2, 'POST', '/api/simulate/sms', {})).status, 200, 'one visitor cannot use up the next one\'s');
  // Outside demo mode there are no shared sign-ins: the manager is one person.
  const [m1, m2] = [await desk('manager@educrm.test'), await desk('manager@educrm.test')];
  cfg.config.demoRoaming = false;
  try {
    assert.equal((await flood(m1, 31))[30], 429);
    assert.equal((await call(m2, 'POST', '/api/simulate/sms', {})).status, 429, 'a real office counts the person');
  } finally { cfg.config.demoRoaming = true; }
  // Over ten minutes nobody takes more than a share of sixty, and that leaves the others' untouched.
  const { rateLimit } = await import('../server/policy.ts');
  const sneha = await desk('sneha@educrm.test');
  for (let i = 0; i < 59; i++) rateLimit(`sim10:${(await call(sneha, 'GET', '/api/me')).json.id}`, 60, 600_000);
  assert.deepEqual(await flood(sneha, 2), [200, 429]);
  assert.equal((await call(rahul, 'POST', '/api/simulate/sms', {})).status, 200);
  // The same test message sent twice with one key makes one lead.
  const once = randomUUID();
  const made = [await call(manager, 'POST', '/api/simulate/whatsapp', { once }), await call(manager, 'POST', '/api/simulate/whatsapp', { once })];
  assert.deepEqual([made[0].status, made[1].json.result], [200, made[0].json.result]);
});

test('the chain check answers a person pressing the button and refuses a loop: six a minute', async () => {
  const press = async (d: Device, n: number) => { const seen: number[] = []; for (let i = 0; i < n; i++) seen.push((await call(d, 'POST', '/api/audit/verify', {})).status); return seen; };
  // A shared sample sign-in on the demo: each visitor's browser has its own six.
  const [v1, v2] = [await desk('lead@educrm.test'), await desk('lead@educrm.test')];
  const first = await press(v1, 7);
  assert.deepEqual([first.slice(0, 6).every((s) => s === 200), first[6]], [true, 429]);
  const refused = await call(v1, 'POST', '/api/audit/verify', {});
  assert.deepEqual([refused.status, refused.json.error], [429, 'slow_down']);
  const other = await call(v2, 'POST', '/api/audit/verify', {});
  assert.deepEqual([other.status, typeof other.json.ok, typeof other.json.checkedAt], [200, 'boolean', 'number'], 'one visitor cannot use up the next one\'s');
  // Outside demo mode the manager is one person, on however many browsers.
  const [m1, m2] = [await desk('manager@educrm.test'), await desk('manager@educrm.test')];
  cfg.config.demoRoaming = false;
  try {
    assert.equal((await press(m1, 7))[6], 429);
    assert.equal((await call(m2, 'POST', '/api/audit/verify', {})).status, 429, 'a real office counts the person');
  } finally { cfg.config.demoRoaming = true; }
});

test('made-up input is refused with a plain answer, never a server error', async () => {
  const answer = async (d: Device, method: string, path: string, body: unknown) => { const r = await call(d, method, path, body); return [r.status, r.json?.error]; };
  for (const type of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'nonsense']) assert.deepEqual(await answer(vikram, 'POST', '/api/client-event', { type }), [400, 'bad_event'], type);
  assert.equal((await call(vikram, 'POST', '/api/client-event', { type: 'copy', detail: 'Tried to copy rows' })).status, 200);
  for (const channel of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.deepEqual(await answer(manager, 'POST', '/api/admin/channels/connect', { channel, values: {} }), [400, 'cannot_connect_channel'], channel);
    assert.deepEqual(await answer(manager, 'POST', '/api/admin/channels/connect', { channel, disconnect: true }), [400, 'cannot_connect_channel'], channel);
  }
  assert.deepEqual(await answer(manager, 'POST', '/api/admin/limits', { viewLimit: { n: 40 } }), [400, 'bad_limit']);
  assert.ok(turnedAway(await call(manager, 'POST', '/api/admin/limits', { viewLimit: { toString: 1 } }), 'bad_limit'));
  assert.deepEqual(await answer(manager, 'POST', '/api/admin/limits', { viewLimit: [40] }), [400, 'bad_limit']);
  const code = await call(manager, 'POST', '/api/admin/codes', { label: 'Odd hours', hours: { n: 5 } });
  assert.deepEqual([code.status, code.json.hours], [200, 24], 'hours that are not a number fall back to a day');
  assert.equal((await call(manager, 'GET', '/api/audit?days=abc&page=1e99')).status, 200);
  assert.equal((await call(manager, 'GET', '/api/audit?days=-5&page=-3')).json.page, 1);
  // The gateway, with its key: whatever shape a provider (or someone holding the key) posts.
  const s = ownedBy('u_c2')[0];
  const bodies: [string, unknown][] = [
    ['whatsapp', { entry: true }], ['whatsapp', { entry: [null, { changes: 'x' }, { changes: [null, { value: { contacts: [null, 7], messages: [null, { from: {}, text: 7, timestamp: { s: 1 } }], statuses: [null, { id: {}, status: [] }] } }] }] }],
    ['sms', { MessageSid: {}, From: {}, Body: 'Hello' }], ['sms', { Body: { text: 'Hello' } }], ['call', { CallSid: {} }], ['call', { CallSid: 'CA1', CallFrom: [], DialCallDuration: {} }],
    ['email', { from: true }], ['email', { from: 'A <a@example.com>', subject: {}, text: [] }], ['chat', { studentId: {}, text: 'x' }], ['chat', { studentId: s.id, text: {} }],
    ['video', { studentId: {} }], ['video', { studentId: s.id, minutes: {}, notes: [], room: {} }], ['walkin', { studentId: {} }], ['walkin', { name: {}, studentId: s.id, purpose: 7, minutes: 'x' }],
  ];
  for (const [channel, body] of bodies) {
    const r = await hook(channel, body);
    assert.equal(r.status, 200, `${channel} ${JSON.stringify(body)}: ${r.text}`);
  }
  for (const [channel, body] of [['sms', { Body: { toString: 1 } }], ['call', { CallSid: 'CA2', DialCallDuration: { valueOf: 1 } }], ['chat', { studentId: s.id, text: { toString: 1 } }]] as [string, unknown][]) {
    assert.ok((await hook(channel, body)).status < 500, `${channel} ${JSON.stringify(body)}`);
  }
  for (const channel of ['whatsapp', 'sms', 'email', 'chat', 'walkin']) for (const body of [null, 'text', [], [[]], 7]) {
    assert.ok((await hook(channel, body)).status < 500, `${channel} ${JSON.stringify(body)}: a body that is not a set of fields is no server error either`);
  }
  assert.equal((await call(rahul, 'GET', `/api/students/${s.id}`)).status, 200, 'and the record they touched still opens');
});

test('a provider\'s timestamp outside a sane window files the message under now', async () => {
  const message = (id: string, from: string, timestamp: unknown) => ({ entry: [{ changes: [{ value: { contacts: [{ profile: { name: 'Clock Test' }, wa_id: `91${from}` }], messages: [{ from: `91${from}`, id, timestamp, type: 'text', text: { body: `Sent with clock ${id}` } }] } }] }] });
  const filed = (id: string) => db.get<any>("SELECT at, student_id FROM interactions WHERE provider_ref=? AND channel='whatsapp'", id);
  const odd: unknown[] = ['-100000000000000', '1', '0', String(Math.floor(Date.now() / 1000) + 86_400), '10000000000000', '9007199254741', 'yesterday', '', null, { s: 1 }, [], true, String(Math.floor((Date.now() - 40 * DAY) / 1000))];
  for (const [i, timestamp] of odd.entries()) {
    const before = Date.now();
    assert.equal((await hook('whatsapp', message(`wamid.odd${i}`, '5550099001', timestamp))).status, 200);
    const row = filed(`wamid.odd${i}`);
    assert.ok(row && row.at >= before && row.at <= Date.now(), `timestamp ${JSON.stringify(timestamp)} was filed at ${row?.at}`);
  }
  const twoHoursAgo = Math.floor((Date.now() - 2 * 3_600_000) / 1000);
  assert.equal((await hook('whatsapp', message('wamid.real', '5550099001', String(twoHoursAgo)))).status, 200);
  assert.equal(filed('wamid.real').at, twoHoursAgo * 1000, 'a believable time is kept');
  const s = filed('wamid.real').student_id;
  assert.equal((await call(manager, 'GET', `/api/students/${s}`)).status, 200, 'the record reads back');
  assert.equal(db.get<any>('SELECT COUNT(*) n FROM interactions WHERE student_id=? AND (at<? OR at>?)', s, Date.now() - 3 * 3_600_000, Date.now() + 1000).n, 0, 'nothing sits years out of place on its timeline');
});

test('an access-log search returns what counting and paging the whole log returned, and counts no further than the pages can show', async () => {
  const ctx = { ip: '10.1.2.10', office: true, device: null, user: { id: 'u_c1', name: 'Vikram Singh', role: 'counsellor' } } as any;
  // Entries inside and outside the period, written in an order a real log can have (the demo's sample entries are back-dated).
  for (const days of [40, 20, 3, 0]) for (let i = 0; i < 3; i++) auditLog.audit(ctx, 'copy.blocked', { detail: `quokka marker ${days}d ${i}`, blocked: true, at: Date.now() - days * DAY - i * 1000 });
  const search = async (d: Device, query: string) => (await call(d, 'GET', `/api/audit?${query}`)).json;
  const details = (j: any) => j.rows.map((r: any) => r.detail);
  const week = await search(manager, 'days=7&q=quokka');
  assert.deepEqual([week.total, week.pages, week.page, week.more], [6, 1, 1, false]);
  assert.deepEqual(details(week), db.all<any>("SELECT detail FROM audit WHERE detail LIKE '%quokka%' AND at>? ORDER BY seq DESC", Date.now() - 7 * DAY).map((r) => r.detail), 'newest first, exactly the entries of the period');
  assert.equal((await search(manager, 'days=30&q=quokka')).total, 9);
  assert.equal((await search(manager, 'days=90&q=quokka')).total, 12);
  assert.equal((await search(manager, 'q=quokka')).total, 3, 'with no period given, today');
  assert.deepEqual([(await search(manager, 'days=7&q=no-such-word')).total, details(await search(manager, 'days=7&q=no-such-word'))], [0, []]);
  assert.equal((await search(lead, 'days=7&q=quokka')).total, 6, 'a lead reads their own team\'s entries');
  // Entries written after the period's start was worked out are found: a new one, and an old one filed late.
  auditLog.audit(ctx, 'copy.blocked', { detail: 'quokka marker late', blocked: true });
  auditLog.audit(ctx, 'copy.blocked', { detail: 'quokka marker back-dated in', blocked: true, at: Date.now() - 2 * DAY });
  auditLog.audit(ctx, 'copy.blocked', { detail: 'quokka marker back-dated out', blocked: true, at: Date.now() - 10 * DAY });
  const later = await search(manager, 'days=7&q=quokka');
  assert.deepEqual([later.total, details(later).slice(0, 2)], [8, ['quokka marker back-dated in', 'quokka marker late']]);
  // Paging a search, and the plain view, agree with the log itself.
  for (let i = 0; i < 120; i++) auditLog.audit(ctx, 'copy.blocked', { detail: `wombat ${String(i).padStart(3, '0')}`, blocked: true });
  const expected = db.all<any>("SELECT detail FROM audit WHERE detail LIKE '%wombat%' AND at>? ORDER BY seq DESC", core.dayStart()).map((r) => r.detail);
  const pages = [await search(manager, 'days=1&q=wombat'), await search(manager, 'days=1&q=wombat&page=2'), await search(manager, 'days=1&q=wombat&page=3'), await search(manager, 'days=1&q=wombat&page=4')];
  assert.deepEqual(pages.map((p) => [p.total, p.pages, p.rows.length]), [[120, 3, 50], [120, 3, 50], [120, 3, 20], [120, 3, 0]]);
  assert.deepEqual(pages.flatMap(details), expected);
  for (const [d, where, params] of [[manager, '1=1', []], [lead, "(actor_id IS NULL OR role IN('manager','owner') OR actor_id IN (SELECT id FROM users WHERE team=?))", ['North']]] as [Device, string, string[]][]) {
    const plain = await search(d, 'days=1');
    const n = db.get<any>(`SELECT COUNT(*) n FROM audit WHERE ${where} AND at>?`, ...params, core.dayStart()).n;
    assert.ok(Math.abs(plain.total - n) <= 1, `the plain view counts the period: ${plain.total} against ${n}`); // reading the log writes one entry itself
    assert.deepEqual([plain.pages, plain.rows.length, plain.more], [Math.min(200, Math.ceil(plain.total / 50)), 50, false]);
    assert.ok(plain.rows.every((r: any, i: number) => i === 0 || r.seq < plain.rows[i - 1].seq));
  }
  const blocked = await search(manager, 'days=1&result=blocked&action=copy');
  assert.ok(blocked.total >= 123 && blocked.rows.every((r: any) => r.result === 'blocked' && r.action === 'copy.blocked'));
  // More entries than two hundred pages hold: the count stops there and says there are more.
  for (let i = 0; i < 10_060; i++) auditLog.audit(ctx, 'copy.blocked', { detail: `numbat ${i}`, blocked: true });
  for (const query of ['days=1&q=numbat', 'days=1', 'days=90&q=numbat&page=200']) {
    const many = await search(lead, query);
    assert.deepEqual([many.total, many.more, many.pages, many.rows.length], [10_000, true, 200, 50], query);
  }
  assert.equal((await search(manager, 'days=1&q=numbat&page=200')).rows[49].detail, 'numbat 60', 'the last page ends at the ten-thousandth newest entry');
  const narrow = await search(manager, 'days=1&q=numbat%201005');
  assert.deepEqual([narrow.total, narrow.more, narrow.rows.length], [11, false, 11], 'a narrower search is counted exactly again');
});
