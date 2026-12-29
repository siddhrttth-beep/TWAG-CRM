// The server's core: static files, request bodies, the request timers and the tables behind the rate limits.
// The server runs in this process against a throwaway database, the way test/api.test.ts runs it; the static-file
// checks use a made-up web folder, so they do not depend on the web app having been built.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, cpSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';

process.env.EDUCRM_DEMO = '1';
process.env.EDUCRM_DATA_DIR = mkdtempSync(join(tmpdir(), 'educrm-core-'));
process.env.PORT = '0';
process.env.EDUCRM_IP_HEADER = 'x-test-ip';
process.env.EDUCRM_GATEWAY_KEY = 'test-gateway-key';

const ROOT = join(import.meta.dirname, '..');
const OFFICE = '10.1.1.5';
let port = 0; // the app
let sitePort = 0; // the made-up web folder
let server: Server;
let site: Server;
let cfg: typeof import('../server/config.ts');
let crypt: typeof import('../server/crypto.ts');
let database: typeof import('../server/db.ts');
let http: typeof import('../server/http.ts');
let limits: typeof import('../server/limits.ts');
let policy: typeof import('../server/policy.ts');
let sse: typeof import('../server/sse.ts');

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────
const soon = (ms = 60) => new Promise((r) => setTimeout(r, ms));
async function until(test: () => unknown, ms = 3000, what = 'the expected state') {
  for (const end = Date.now() + ms; Date.now() < end; await soon(10)) if (test()) return;
  assert.fail(`Timed out waiting for ${what}`);
}
type Answer = { status: number; headers: IncomingHttpHeaders; body: Buffer; text: string; json: any };
/** One request on its own connection. Nothing is unpacked or followed, so the test sees exactly what was sent. */
function ask(to: number, method: string, path: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Answer> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port: to, method, path, headers: { 'x-test-ip': OFFICE, ...headers }, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => {
        const all = Buffer.concat(parts);
        const text = all.toString('utf8');
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        done({ status: res.statusCode || 0, headers: res.headers, body: all, text, json });
      });
      res.on('error', fail);
    });
    req.on('error', fail);
    req.end(body);
  });
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  ask(port, 'POST', path, { 'content-type': 'application/json', ...headers }, typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));

/** A bare connection, for requests no well-behaved client would send: odd paths, half-sent bodies, silence. */
type Raw = { socket: Socket; text: string; closed: boolean; status: () => number; send: (data: string | Buffer) => Promise<void> };
const open: Socket[] = [];
function raw(to: number): Promise<Raw> {
  return new Promise((done, fail) => {
    const socket = connect(to, '127.0.0.1');
    open.push(socket);
    const r: Raw = {
      socket, text: '', closed: false,
      status: () => Number(/^HTTP\/1\.1 (\d{3})/.exec(r.text)?.[1] || 0),
      send: (data) => new Promise((sent) => { if (socket.destroyed) sent(); else socket.write(data, () => sent()); }),
    };
    socket.on('data', (d) => { r.text += d.toString('latin1'); });
    socket.on('close', () => { r.closed = true; });
    socket.on('error', () => { /* the server cut it; `closed` says so */ });
    socket.once('connect', () => done(r));
    socket.once('error', fail);
  });
}
const head = (method: string, path: string, headers: Record<string, string | number> = {}) =>
  `${method} ${path} HTTP/1.1\r\nHost: test\r\nx-test-ip: ${OFFICE}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
/** What a raw connection got back for a path sent exactly as written (a browser would tidy it first). */
async function rawGet(to: number, path: string) {
  const c = await raw(to);
  await c.send(head('GET', path, { Connection: 'close' }));
  await until(() => c.closed, 3000, `an answer to ${path}`);
  return { status: c.status(), text: c.text, body: c.text.slice(c.text.indexOf('\r\n\r\n') + 4) };
}
/** One more GET on a connection that is already open, and the whole of its answer. */
async function next(c: Raw, path: string) {
  c.text = '';
  await c.send(head('GET', path));
  await until(() => {
    const end = c.text.indexOf('\r\n\r\n');
    const length = /\r\ncontent-length: (\d+)/i.exec(c.text.slice(0, end));
    return end >= 0 && (length ? c.text.length >= end + 4 + Number(length[1]) : c.text.endsWith('0\r\n\r\n')); // a counted body, or one sent in chunks
  }, 3000, `an answer to ${path}`);
  return { status: c.status(), text: c.text };
}
/** Collects what the server writes to its error log while `fn` runs. */
async function logged(fn: () => Promise<void>) {
  const lines: unknown[][] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => { lines.push(a); };
  try { await fn(); } finally { console.error = original; }
  return lines;
}
let visitor = 0;
/** Opens a website chat and returns its token; each one comes from its own address so the per-address limit is not what is tested. */
async function startChat() {
  const r = await post('/public/chat/start', { name: 'Core Test', phone: `55500${String(10000 + visitor).slice(-5)}`, text: 'Hello', consent: true }, { 'x-test-ip': `198.51.100.${++visitor}` });
  assert.equal(r.status, 200, r.text);
  return r.json.token as string;
}

// The way a registered device signs a request (see test/api.test.ts): its id, a timestamp, a one-time nonce and a signature.
const subtle = globalThis.crypto.subtle;
type Device = { keys: CryptoKeyPair; jwk: JsonWebKey; id: string; cookie: string };
async function sign(d: Device, method: string, path: string, body = '') {
  const ts = String(Date.now());
  const nonce = randomUUID();
  const msg = `${method}\n${path}\n${ts}\n${nonce}\n${createHash('sha256').update(body).digest('hex')}`;
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, Buffer.from(msg));
  return { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': Buffer.from(sig).toString('base64'), ...(d.cookie ? { cookie: d.cookie } : {}) };
}

/** Registers a new device from the office network, the way the sign-in screen does. */
async function enrolDevice(): Promise<Device> {
  const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const d: Device = { keys, jwk: await subtle.exportKey('jwk', keys.publicKey), id: '', cookie: '' };
  const enrol = await post('/api/gate/enrol', { code: cfg.config.demoEnrolCode, label: 'Core desk', publicKey: d.jwk });
  assert.equal(enrol.status, 200, enrol.text);
  d.id = enrol.json.deviceId;
  return d;
}

// ── A made-up web folder ─────────────────────────────────────────────────────────────────────────────────────────
const folder = mkdtempSync(join(tmpdir(), 'educrm-site-'));
const dist = join(folder, 'dist');
const PAGE = Buffer.from('<!doctype html><title>EduCRM</title><div id="root"></div>'.padEnd(600, ' '));
const SCRIPT = Buffer.from('export const answer = 42;\n'.repeat(400));
const STYLE = Buffer.from('.a{color:red}\n'.repeat(300));
const SECRET = 'TOP-SECRET-OUTSIDE-THE-WEB-FOLDER';
const BIG = 24 * 1024 * 1024; // larger than any socket buffer, so a download can be abandoned part-way
mkdirSync(join(dist, 'assets'), { recursive: true });
writeFileSync(join(folder, 'secret.txt'), SECRET);
writeFileSync(join(dist, 'index.html'), PAGE);
writeFileSync(join(dist, 'index.html.br'), brotliCompressSync(PAGE));
writeFileSync(join(dist, 'index.html.gz'), gzipSync(PAGE));
writeFileSync(join(dist, 'book.html'), '<!doctype html><title>Book</title>');
writeFileSync(join(dist, 'mark.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
writeFileSync(join(dist, 'assets', 'app-Ab12Cd34.js'), SCRIPT);
writeFileSync(join(dist, 'assets', 'app-Ab12Cd34.js.br'), brotliCompressSync(SCRIPT));
writeFileSync(join(dist, 'assets', 'app-Ab12Cd34.js.gz'), gzipSync(SCRIPT));
writeFileSync(join(dist, 'assets', 'app-Ab12Cd34.css'), STYLE); // no compressed copies: what a development build looks like
writeFileSync(join(dist, 'assets', 'stale-Ef56.js'), SCRIPT);
writeFileSync(join(dist, 'assets', 'stale-Ef56.js.br'), brotliCompressSync(Buffer.from('an older build')));
utimesSync(join(dist, 'assets', 'stale-Ef56.js.br'), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
const bigFile = join(dist, 'assets', 'film-Gh78.bin');
{ const fd = openSync(bigFile, 'w'); ftruncateSync(fd, BIG); closeSync(fd); }
symlinkSync(join(folder, 'secret.txt'), join(dist, 'link.txt'));

/** A bare server over one folder, which hands each request to the static files the way server/http.ts does. */
async function serveFolder(dir: string): Promise<Server> {
  const files = (await import('../server/static.ts')).staticFiles(dir);
  const s = createServer((req, res) => {
    let path: string;
    try { path = new URL(req.url || '/', 'http://local').pathname; } catch { res.writeHead(400); return void res.end(); }
    files(path, req, res);
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return s;
}

before(async () => {
  cfg = await import('../server/config.ts');
  crypt = await import('../server/crypto.ts');
  database = await import('../server/db.ts');
  http = await import('../server/http.ts');
  limits = await import('../server/limits.ts');
  policy = await import('../server/policy.ts');
  sse = await import('../server/sse.ts');
  server = (await import('../server/index.ts')).server;
  await new Promise<void>((r) => (server.listening ? r() : server.once('listening', () => r())));
  port = (server.address() as AddressInfo).port;
  site = await serveFolder(dist);
  sitePort = (site.address() as AddressInfo).port;
});
after(() => {
  for (const s of open) s.destroy();
  for (const s of [server, site]) { s.close(); s.closeAllConnections(); }
  database?.db.close();
  for (const made of [folder, process.env.EDUCRM_DATA_DIR!]) rmSync(made, { recursive: true, force: true });
});

// ── Static files ─────────────────────────────────────────────────────────────────────────────────────────────────
test('a file is sent in the smallest form the browser takes, with its length, a tag and Vary', async () => {
  const js = '/assets/app-Ab12Cd34.js';
  const plain = await ask(sitePort, 'GET', js);
  const br = await ask(sitePort, 'GET', js, { 'accept-encoding': 'gzip, deflate, br' });
  const gz = await ask(sitePort, 'GET', js, { 'accept-encoding': 'gzip' });
  assert.deepEqual([plain.status, br.status, gz.status], [200, 200, 200]);
  assert.deepEqual([plain.headers['content-encoding'], br.headers['content-encoding'], gz.headers['content-encoding']], [undefined, 'br', 'gzip']);
  assert.ok(plain.body.equals(SCRIPT) && brotliDecompressSync(br.body).equals(SCRIPT) && gunzipSync(gz.body).equals(SCRIPT), 'every form unpacks to the same file');
  assert.ok(br.body.length < gz.body.length && gz.body.length < plain.body.length);
  for (const r of [plain, br, gz]) {
    assert.equal(Number(r.headers['content-length']), r.body.length);
    assert.equal(r.headers.vary, 'Accept-Encoding');
    assert.match(String(r.headers.etag), /^"[\w-]{22}"$/);
    assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(r.headers['transfer-encoding'], undefined);
  }
  assert.equal(new Set([plain.headers.etag, br.headers.etag, gz.headers.etag]).size, 3, 'each form has its own tag');
  // What the browser refuses is not sent, and "anything" means the smallest.
  assert.equal((await ask(sitePort, 'GET', js, { 'accept-encoding': 'br;q=0, gzip' })).headers['content-encoding'], 'gzip');
  assert.equal((await ask(sitePort, 'GET', js, { 'accept-encoding': 'br;q=0, gzip;q=0' })).headers['content-encoding'], undefined);
  assert.equal((await ask(sitePort, 'GET', js, { 'accept-encoding': '*' })).headers['content-encoding'], 'br');
  assert.equal((await ask(sitePort, 'GET', js, { 'accept-encoding': 'BR' })).headers['content-encoding'], 'br');
});

test('without compressed copies, as in development, the file itself is sent; a copy older than its file is ignored', async () => {
  const css = await ask(sitePort, 'GET', '/assets/app-Ab12Cd34.css', { 'accept-encoding': 'br, gzip' });
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-encoding'], undefined);
  assert.ok(css.body.equals(STYLE));
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  const stale = await ask(sitePort, 'GET', '/assets/stale-Ef56.js', { 'accept-encoding': 'br' });
  assert.equal(stale.headers['content-encoding'], undefined);
  assert.ok(stale.body.equals(SCRIPT));
});

test('a browser that already holds the file is told so with a 304 and no body', async () => {
  for (const [path, encoding] of [['/assets/app-Ab12Cd34.js', 'br'], ['/assets/app-Ab12Cd34.js', ''], ['/index.html', 'gzip'], ['/', 'br'], ['/mark.png', '']]) {
    const headers: Record<string, string> = encoding ? { 'accept-encoding': encoding } : {};
    const first = await ask(sitePort, 'GET', path, headers);
    const tag = String(first.headers.etag);
    for (const held of [tag, `W/${tag}`, `"something-else", ${tag}`, '*']) {
      const again = await ask(sitePort, 'GET', path, { ...headers, 'if-none-match': held });
      assert.equal(again.status, 304, `${path} ${held}`);
      assert.equal(again.body.length, 0);
      assert.deepEqual([again.headers.etag, again.headers['cache-control'], again.headers.vary], [tag, first.headers['cache-control'], 'Accept-Encoding']);
    }
    const changed = await ask(sitePort, 'GET', path, { ...headers, 'if-none-match': '"0000000000000000000000"' });
    assert.equal(changed.status, 200);
    assert.ok(changed.body.equals(first.body));
  }
  // The tag belongs to one form of the file: a browser holding the Brotli form that now asks for gzip gets the gzip form.
  const br = await ask(sitePort, 'GET', '/index.html', { 'accept-encoding': 'br' });
  assert.equal((await ask(sitePort, 'GET', '/index.html', { 'accept-encoding': 'gzip', 'if-none-match': String(br.headers.etag) })).status, 200);
});

test('files with a hash in their name are kept for a year, pages are checked every time, logos are kept for a day', async () => {
  const cache = async (path: string) => (await ask(sitePort, 'GET', path)).headers['cache-control'];
  assert.equal(await cache('/assets/app-Ab12Cd34.js'), 'public, max-age=31536000, immutable');
  assert.equal(await cache('/assets/app-Ab12Cd34.css'), 'public, max-age=31536000, immutable');
  assert.equal(await cache('/index.html'), 'no-cache');
  assert.equal(await cache('/book.html'), 'no-cache');
  assert.equal(await cache('/'), 'no-cache');
  assert.equal(await cache('/mark.png'), 'public, max-age=86400');
});

test('HEAD sends the headers of the file and nothing else', async () => {
  for (const [path, length] of [['/assets/app-Ab12Cd34.js', SCRIPT.length], ['/assets/film-Gh78.bin', BIG], ['/', PAGE.length]] as const) {
    const c = await raw(sitePort);
    await c.send(head('HEAD', path) + head('GET', '/mark.png', { Connection: 'close' })); // the second request shows where the first answer ended
    await until(() => c.closed, 3000, `answers to HEAD ${path}`);
    const [first, second] = c.text.split(/(?=HTTP\/1\.1 200 OK\r\nContent-Type: image\/png)/);
    assert.match(first, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(first, new RegExp(`Content-Length: ${length}\\r\\n`));
    assert.match(first, /ETag: "/);
    assert.ok(first.endsWith('\r\n\r\n'), 'no body follows the headers');
    assert.ok(second?.includes('\u0089PNG'), 'the connection went straight on to the next request');
  }
  assert.equal((await ask(sitePort, 'HEAD', '/missing.js')).status, 404);
});

test('a missing file is missing, an address of a screen is the app, and a compressed copy has no address of its own', async () => {
  for (const path of ['/missing.js', '/assets/nope-12345678.css', '/favicon.ico', '/assets/app-Ab12Cd34.js.br', '/index.html.gz', '/assets/app-Ab12Cd34.js/extra.js']) {
    const r = await ask(sitePort, 'GET', path, { 'accept-encoding': 'br' });
    assert.equal(r.status, 404, path);
    assert.equal(r.text, 'Not found');
  }
  for (const path of ['/', '/students', '/student/s_123', '/assets', '/assets/', '/index.html']) {
    const r = await ask(sitePort, 'GET', path);
    assert.equal(r.status, 200, path);
    assert.ok(r.body.equals(PAGE), path);
    assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
  }
  const refused = await ask(sitePort, 'POST', '/index.html', {}, 'x=1');
  assert.deepEqual([refused.status, refused.headers.allow], [405, 'GET, HEAD']);
});

test('no address reaches a file outside the web folder', async () => {
  const tries = [
    '/../secret.txt', '/../../secret.txt', '/assets/../../secret.txt', '/./../secret.txt', '//secret.txt', '/..%2fsecret.txt', '/..%2Fsecret.txt',
    '/%2e%2e/secret.txt', '/%2E%2E/%2E%2E/secret.txt', '/assets/%2e%2e/%2e%2e/secret.txt', '/..%5csecret.txt', '/..\\secret.txt', '/assets/..\\..\\secret.txt',
    '/%252e%252e/secret.txt', '/..%c0%afsecret.txt', '/..;/secret.txt', '/secret.txt', '/link.txt', '/assets/%00/../../secret.txt', '/secret.txt%00.html',
    `${folder}/secret.txt`, `/${folder}/secret.txt`, `/..${folder}/secret.txt`, 'secret.txt', '/../secret', '/..', '/%2e%2e',
  ];
  for (const path of tries) {
    const r = await rawGet(sitePort, path);
    assert.ok(!r.text.includes(SECRET), `${path} must not leak the file`);
    // Only three things can come back: not found, a refused request line, or the app itself.
    assert.ok(r.status === 404 || r.status === 400 || (r.status === 200 && r.body === PAGE.toString()), `${path} answered ${r.status}`);
  }
  // The same through the app itself, whose own neighbours are the server's source and the database.
  for (const path of ['/../package.json', '/..%2f..%2fpackage.json', '/%2e%2e/server/index.ts', '/assets/../../server/config.ts', '/..\\package.json', '//[', '/../data/educrm.db', '/%2e%2e/%2e%2e/etc/passwd']) {
    const r = await rawGet(port, path);
    assert.ok(!/"name": "educrm"|import \{|root:x:|SQLite format/.test(r.text), `${path} must not leak a file`);
    assert.ok(r.status === 404 || r.status === 400 || (r.status === 200 && /Content-Type: text\/html/i.test(r.text)), `${path} answered ${r.status}`);
  }
});

test('a large file is sent from disk, and an abandoned download leaves nothing open', { skip: !existsSync('/proc/self/fd') && 'needs /proc to count open files' }, async () => {
  const openFiles = () => readdirSync('/proc/self/fd').filter((fd) => { try { return readlinkSync(`/proc/self/fd/${fd}`) === bigFile; } catch { return false; } }).length;
  const whole = await ask(sitePort, 'GET', '/assets/film-Gh78.bin', { 'accept-encoding': 'br' });
  assert.deepEqual([whole.status, whole.body.length, Number(whole.headers['content-length'])], [200, BIG, BIG]);
  assert.match(String(whole.headers.etag), /^"\w+-\w+"$/);
  assert.equal((await ask(sitePort, 'GET', '/assets/film-Gh78.bin', { 'if-none-match': String(whole.headers.etag) })).status, 304);
  await until(() => openFiles() === 0, 2000, 'the finished download to close its file');
  // Twelve browsers start the download, stop reading, and leave: half politely, half by reset.
  const leavers: Raw[] = [];
  for (let i = 0; i < 12; i++) {
    const c = await raw(sitePort);
    c.socket.pause();
    await c.send(head('GET', '/assets/film-Gh78.bin'));
    leavers.push(c);
  }
  await until(() => openFiles() === 12, 3000, 'twelve downloads to be under way');
  leavers.forEach((c, i) => (i % 2 ? c.socket.resetAndDestroy() : c.socket.destroy()));
  await until(() => openFiles() === 0, 3000, 'every abandoned download to close its file');
});

test('a rebuilt web folder is noticed without a restart, and so is one built after the server started', async (t) => {
  // Before the web app is built its folder is not there. Its pages are plainly missing, and that is not a fault to log.
  const later = join(folder, 'built-later');
  const unbuilt = await serveFolder(later);
  t.after(() => { unbuilt.close(); unbuilt.closeAllConnections(); });
  const unbuiltPort = (unbuilt.address() as AddressInfo).port;
  const lines = await logged(async () => {
    for (const path of ['/', '/assets/app.js']) {
      const r = await ask(unbuiltPort, 'GET', path);
      assert.deepEqual([r.status, r.text], [404, 'Not found'], path);
    }
  });
  assert.deepEqual(lines, []);
  assert.equal((await ask(sitePort, 'GET', '/assets/new-Ij90.js')).status, 404);
  writeFileSync(join(dist, 'assets', 'new-Ij90.js'), 'export {};');
  mkdirSync(later);
  writeFileSync(join(later, 'index.html'), PAGE);
  await soon(1100);
  const r = await ask(sitePort, 'GET', '/assets/new-Ij90.js');
  assert.deepEqual([r.status, r.text], [200, 'export {};']);
  const page = await ask(unbuiltPort, 'GET', '/');
  assert.ok(page.status === 200 && page.body.equals(PAGE), `the folder built later is served (${page.status})`);
});

// A server of its own for the next test, which needs a process that has run out of file handles: this one may open
// 64 in all. It serves a folder with server/static.ts and does four things when the test asks: uses up every handle
// that is left, gives them back, treats one named file as unreadable (the way a disk fault would make it), and says
// how many files it has read so far.
const SHORT_OF_HANDLES = `
  import fs from 'node:fs';
  import { createServer } from 'node:http';
  import { syncBuiltinESMExports } from 'node:module';
  const [dir, staticFile] = process.argv.slice(-2);
  const held = [];
  let unreadable = '';
  let reads = 0;
  const read = fs.readFileSync;
  fs.readFileSync = (path, ...rest) => {
    reads++;
    if (unreadable && String(path).endsWith(unreadable)) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    return read(path, ...rest);
  };
  syncBuiltinESMExports(); // static.ts imports readFileSync by name; this is what makes that name the function above
  const files = (await import(staticFile)).staticFiles(dir);
  createServer((req, res) => {
    const path = new URL(req.url, 'http://local').pathname;
    if (path === '/test/hold') { try { for (;;) held.push(fs.openSync('/dev/null', 'r')); } catch { /* none left */ } return void res.end(String(held.length)); }
    if (path === '/test/release') { for (const fd of held.splice(0)) fs.closeSync(fd); return void res.end('released'); }
    if (path.startsWith('/test/unreadable/')) { unreadable = path.slice(17); return void res.end('set'); }
    if (path === '/test/reads') return void res.end(String(reads));
    files(path, req, res);
  }).listen(0, '127.0.0.1', function () { console.log('port ' + this.address().port); });
`;

test('a web folder that could not be read is read again until it can be, and says "try again" meanwhile, not "not found"', { skip: process.platform === 'win32' && 'needs sh and ulimit' }, async (t) => {
  const dir = join(folder, 'faulty');
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.html'), PAGE);
  writeFileSync(join(dir, 'app.js'), SCRIPT);
  const child = spawn('sh', ['-c', 'ulimit -n 64 && exec "$0" "$@"', process.execPath, '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', SHORT_OF_HANDLES, dir, pathToFileURL(join(ROOT, 'server', 'static.ts')).href]);
  t.after(() => child.kill('SIGKILL'));
  const said = { out: '', err: '' };
  child.stdout.on('data', (b) => { said.out += b; });
  child.stderr.on('data', (b) => { said.err += b; });
  await until(() => /port \d+/.test(said.out) || child.exitCode !== null, 10_000, 'the second server to start');
  assert.match(said.out, /port \d+/, said.err);
  // Everything goes over this one connection: while the server has no handle left it cannot accept another.
  const c = await raw(Number(/port (\d+)/.exec(said.out)![1]));
  const body = (r: { text: string }) => r.text.slice(r.text.indexOf('\r\n\r\n') + 4);

  // The first page request of this process comes at the worst moment: the folder cannot even be listed.
  assert.ok(Number(body(await next(c, '/test/hold'))) > 0);
  for (const path of ['/', '/app.js', '/students']) {
    const r = await next(c, path);
    assert.equal(r.status, 503, `${path}: ${r.text}`);
    assert.match(r.text, /Retry-After: 1\r\n/);
    assert.match(r.text, /Cache-Control: no-store\r\n/);
    assert.match(r.text, /Try again in a moment/);
  }
  // The handles come back, but now one file cannot be read. The rest of the folder is served; that file, and
  // anything else the short list does not hold, is still "try again".
  await next(c, '/test/release');
  await next(c, '/test/unreadable/app.js');
  await soon(1100);
  const page = await next(c, '/');
  assert.equal(page.status, 200, page.text);
  assert.equal(body(page), PAGE.toString());
  assert.equal((await next(c, '/app.js')).status, 503);
  assert.equal((await next(c, '/missing.js')).status, 503);
  // The file can be read again: within a second it is served, and a file that is not there is plainly not there.
  await next(c, '/test/unreadable/');
  await soon(1100);
  const script = await next(c, '/app.js');
  assert.equal(script.status, 200, script.text);
  assert.equal(body(script), SCRIPT.toString());
  assert.equal((await next(c, '/missing.js')).status, 404);
  // Once whole, the folder is kept as before: no file is read again for a request.
  const reads = body(await next(c, '/test/reads'));
  await soon(1100);
  assert.equal((await next(c, '/app.js')).status, 200);
  assert.equal(body(await next(c, '/test/reads')), reads);
  // The host's log says it once when it starts and once when it is over.
  assert.equal(said.err.match(/could not be read in full/g)?.length, 1, said.err);
  assert.match(said.err, /EMFILE/);
  assert.equal(said.out.match(/read in full again/g)?.length, 1, said.out);
});

test('the app answers its own pages with the security headers, whatever the request', async () => {
  for (const path of ['/', '/missing.js', '/public/time']) {
    const r = await ask(port, 'GET', path);
    assert.match(String(r.headers['content-security-policy']), /default-src 'self'/, path);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', path);
  }
  assert.equal((await ask(port, 'POST', '/', {}, 'x=1')).status, 405);
});

// ── Request bodies ───────────────────────────────────────────────────────────────────────────────────────────────
test('a body over the limit is answered with 413 and a reason, not a dropped connection', async () => {
  const spaces = (n: number) => Buffer.alloc(n, 0x20);
  // The website's forms take 16 KB, staff screens and webhooks 256 KB. Under the limit the body is read (and is not JSON).
  assert.deepEqual([(await post('/public/chat/start', spaces(12_000))).json], [{ error: 'bad_json' }]);
  assert.deepEqual([(await post('/api/gate/enrol', spaces(200_000))).json], [{ error: 'bad_json' }]);
  for (const [path, size] of [['/public/chat/start', 20_000], ['/public/chat/send', 262_211], ['/public/book', 1_000_011], ['/api/gate/enrol', 262_211], ['/api/auth/login', 5_000_000]] as const) {
    const r = await post(path, spaces(size));
    assert.deepEqual([r.status, r.json], [413, { error: 'too_large' }], `${path} ${size}`);
    assert.match(String(r.headers['content-type']), /application\/json/);
  }
  // A body that does not say how long it is, and turns out too long.
  const c = await raw(port);
  await c.send(head('POST', '/public/chat/send', { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }));
  for (let i = 0; i < 6 && !c.status(); i++) { await c.send(`1000\r\n${' '.repeat(4096)}\r\n`); await soon(5); }
  await until(() => c.status(), 2000, 'an answer to the chunked body');
  assert.equal(c.status(), 413);
  assert.match(c.text, /\{"error":"too_large"\}/);
  c.socket.destroy();
});

test('an oversized body is refused before it is sent, and the connection goes on working', async () => {
  const c = await raw(port);
  await c.send(head('POST', '/api/gate/enrol', { 'Content-Type': 'application/json', 'Content-Length': 300_000 }));
  await until(() => c.status(), 2000, 'the refusal');
  assert.equal(c.status(), 413, 'answered from the declared length alone');
  // The sender finishes what it had started; the server lets it run out and takes the next request on the same connection.
  await c.send(Buffer.alloc(300_000, 0x20));
  c.text = '';
  await c.send(head('GET', '/public/time'));
  await until(() => c.status(), 2000, 'the next answer on the same connection');
  assert.equal(c.status(), 200);
  assert.equal(c.closed, false);
  c.socket.destroy();
  // A sender that keeps going far past what was refused is cut off.
  const greedy = await raw(port);
  await greedy.send(head('POST', '/api/gate/enrol', { 'Content-Type': 'application/json', 'Content-Length': 50_000_000 }));
  await until(() => greedy.status(), 2000, 'the refusal');
  assert.equal(greedy.status(), 413);
  for (let i = 0; i < 200 && !greedy.closed; i++) { await greedy.send(Buffer.alloc(65_536, 0x20)); if (i >= 120) await soon(2); } // 13 MB at most
  await until(() => greedy.closed, 2000, 'the connection to be cut');
});

test('what can be refused from the headers alone is refused without waiting for the body', async () => {
  for (const [path, headers, status, error] of [
    ['/api/no-such-route', {}, 404, 'not_found'],
    ['/gateway/in/sms', {}, 401, 'bad_gateway_key'],
    ['/gateway/in/sms', { 'x-gateway-key': 'wrong' }, 401, 'bad_gateway_key'],
  ] as const) {
    const c = await raw(port);
    await c.send(head('POST', path, { 'Content-Type': 'application/json', 'Content-Length': 5000, ...headers })); // and not one byte of the body
    await until(() => c.status(), 2000, `an answer from ${path}`);
    assert.equal(c.status(), status, path);
    assert.ok(c.text.includes(`{"error":"${error}"}`), c.text);
    c.socket.destroy();
  }
  // With the right key the webhook is read and handled as before.
  const ok = await post('/gateway/in/sms', { MessageSid: 'SM-core-1', From: '+915551112222', Body: 'Hello' }, { 'x-gateway-key': 'test-gateway-key' });
  assert.deepEqual([ok.status, ok.json], [200, { received: 1 }]);
});

test('a sender that leaves part-way is not written to the log as a server error', async () => {
  const lines = await logged(async () => {
    for (const leave of ['destroy', 'resetAndDestroy'] as const) {
      const c = await raw(port);
      await c.send(head('POST', '/public/chat/start', { 'Content-Type': 'application/json', 'Content-Length': 9000 }) + '{"name":"Half');
      await soon(30);
      c.socket[leave]();
    }
    await soon(150);
  });
  assert.deepEqual(lines, []);
  assert.equal((await ask(port, 'GET', '/public/time')).status, 200);
});

test('half-sent bodies cannot fill the memory: past the ceiling the oldest are given up with 503 and Retry-After', async () => {
  // Each sender announces the most a staff request may hold and stops just short of it. The memory set aside for one
  // is between what it sent and that most, depending on the pieces it arrived in.
  const declared = 262_144;
  const sent = declared - 2000;
  const room = Math.floor(http.MAX_WAITING / declared); // this many always fit under the ceiling
  const stall = async () => {
    const c = await raw(port);
    await c.send(head('POST', '/api/gate/enrol', { 'Content-Type': 'application/json', 'Content-Length': declared }));
    await c.send(Buffer.alloc(sent, 0x20));
    return c;
  };
  const lines = await logged(async () => {
    // Announcing a large body holds nothing: memory is set aside for what has arrived. Two hundred senders that each
    // announce the most and send a few bytes are all still being waited for.
    const idle: Raw[] = [];
    for (let i = 0; i < 200; i++) {
      const c = await raw(port);
      await c.send(head('POST', '/api/gate/enrol', { 'Content-Type': 'application/json', 'Content-Length': declared }) + '{"code":"');
      idle.push(c);
    }
    await soon(150);
    assert.ok(idle.every((c) => !c.status() && !c.closed), 'nobody is refused for what they only announced');
    for (const c of idle) c.socket.destroy();
    await soon(100);
    // Someone whose request has started but whose body is still on its way is the oldest of all, and holds nothing.
    const said = JSON.stringify({ token: 'no-such-chat', text: 'Hello' });
    const early = await raw(port);
    await early.send(head('POST', '/public/chat/send', { 'Content-Type': 'application/json', 'Content-Length': said.length }));
    const old: Raw[] = [];
    for (let i = 0; i < 10; i++) old.push(await stall());
    await soon(50);
    const later: Raw[] = [];
    for (let i = 0; i < room - 5; i++) later.push(await stall()); // five more than are sure to fit, counting the first ten
    const fewest = 10 + later.length - Math.floor(http.MAX_WAITING / sent);
    await until(() => old.filter((c) => c.status()).length >= fewest, 3000, 'the oldest to be refused');
    await soon(150);
    const refused = old.filter((c) => c.status());
    assert.ok(refused.length >= fewest && refused.length <= 5, `only as many as it takes to get back under the ceiling (${refused.length})`);
    assert.deepEqual(refused, old.slice(0, refused.length), 'the ones that had been waiting longest');
    for (const c of refused) {
      assert.equal(c.status(), 503);
      assert.match(c.text, /Retry-After: 5\r\n/);
      assert.match(c.text, /\{"error":"busy"\}/);
    }
    await until(() => refused.every((c) => c.closed), 2000, 'the refused connections to be closed');
    assert.ok(later.every((c) => !c.status() && !c.closed), 'the newer ones are still being waited for');
    // Giving up the one that holds nothing would free nothing: it is left alone, and answered when its body comes.
    assert.equal(early.status(), 0);
    await early.send(said);
    await until(() => early.status(), 2000, 'the answer to the request whose body came late');
    assert.ok(early.text.includes('{"error":"chat_ended"}'), early.text);
    // Someone using the app at that moment is served as usual.
    const honest = await post('/public/chat/send', { token: 'no-such-chat', text: 'Hello' });
    assert.deepEqual([honest.status, honest.json], [401, { error: 'chat_ended' }]);
    assert.equal((await ask(port, 'GET', '/public/time')).status, 200);
    // When the senders go away their memory is given back: the same number fits again and nobody is refused.
    for (const c of [...old, ...later]) c.socket.destroy();
    await soon(150);
    const again: Raw[] = [];
    for (let i = 0; i < room; i++) again.push(await stall());
    await soon(200);
    assert.ok(again.every((c) => !c.status() && !c.closed), 'nothing is refused while the total is under the ceiling');
    for (const c of again) c.socket.destroy();
    await soon(100);
  });
  assert.deepEqual(lines, [], 'none of this is logged as a fault');
});

test('a body that arrives in tiny pieces is put together exactly, and its signature still holds', async () => {
  const d = await enrolDevice();
  const body = JSON.stringify({ email: 'counsellor@educrm.test', password: cfg.config.demoPassword, note: 'é–日本'.repeat(40) });
  const bytes = Buffer.from(body);
  for (const framing of ['length', 'chunked'] as const) {
    const c = await raw(port);
    await c.send(head('POST', '/api/auth/login', { 'Content-Type': 'application/json', ...(framing === 'length' ? { 'Content-Length': bytes.length } : { 'Transfer-Encoding': 'chunked' }), ...(await sign(d, 'POST', '/api/auth/login', body)) }));
    for (let i = 0; i < bytes.length; i += 7) {
      const piece = bytes.subarray(i, i + 7);
      await c.send(framing === 'length' ? piece : Buffer.concat([Buffer.from(`${piece.length.toString(16)}\r\n`), piece, Buffer.from('\r\n')]));
      if (i % 70 === 0) await soon(1);
    }
    if (framing === 'chunked') await c.send('0\r\n\r\n');
    await until(() => c.status(), 3000, 'the sign-in answer');
    assert.equal(c.status(), 200, c.text);
    d.cookie = /set-cookie: (sid=[^;]+)/i.exec(c.text)![1];
    c.socket.destroy();
  }
  // A GET is signed over an empty body, and is answered without waiting for one.
  const me = await ask(port, 'GET', '/api/me', await sign(d, 'GET', '/api/me'));
  assert.deepEqual([me.status, me.json.email], [200, 'counsellor@educrm.test']);
});

test('a GET or HEAD is answered without waiting for a body, and a signed GET is checked as the empty request it is', async () => {
  // Announced: 10,000 bytes. Sent: 1,000. No GET route takes a body, so nothing waits for the rest or holds what came.
  for (const method of ['GET', 'HEAD']) {
    const c = await raw(port);
    await c.send(head(method, '/public/time', { 'Content-Length': 10_000 }) + 'x'.repeat(1000));
    await until(() => c.status(), 1000, `an answer to a ${method} whose body never finishes`);
    assert.equal(c.status(), 200, method);
    c.socket.destroy();
  }
  // The browser signs a GET over an empty body. One that arrives with a body is still that request: the body is
  // not read, so it cannot change what the signature is checked against.
  const d = await enrolDevice();
  const login = JSON.stringify({ email: 'counsellor@educrm.test', password: cfg.config.demoPassword });
  const signedIn = await post('/api/auth/login', login, await sign(d, 'POST', '/api/auth/login', login));
  assert.equal(signedIn.status, 200, signedIn.text);
  d.cookie = /sid=[^;]+/.exec(String(signedIn.headers['set-cookie']))![0];
  const extra = '{"email":"someone-else@educrm.test"}';
  const me = await ask(port, 'GET', '/api/me', { ...(await sign(d, 'GET', '/api/me')), 'content-type': 'application/json', 'content-length': String(extra.length) }, extra);
  assert.deepEqual([me.status, me.json?.email], [200, 'counsellor@educrm.test'], me.text);
});

test('JSON whose keys would change how the object behaves is refused as bad JSON, not a server error', async () => {
  const lines = await logged(async () => {
    const unsafe = [
      '{"token":"x","text":{"toString":1}}', '{"token":{"valueOf":"x"},"text":"hi"}', '{"__proto__":{"admin":true},"token":"x","text":"hi"}', '{"a":[{"b":{"toString":null}}]}',
      '{"token":"x","text":{"toStr\\u0069ng":1}}', '[[[{"__proto__":1}]]]', '[1,"two",null,{"a":[0,{"valueOf":{}}]}]', `{"a":${'['.repeat(3000)}{"__proto__":null}${']'.repeat(3000)}}`,
    ];
    for (const body of unsafe) {
      const r = await post('/public/chat/send', body);
      assert.deepEqual([r.status, r.json], [400, { error: 'bad_json' }], body);
    }
    for (const body of ['[1,2', '"text"', '7', 'null', '{"a":']) assert.equal((await post('/public/chat/send', body)).status, 400, body);
    // Ordinary bodies, arrays included, go through to the route as before.
    assert.deepEqual((await post('/public/chat/send', { token: 'x', text: 'toString and valueOf are fine as words' })).json, { error: 'chat_ended' });
    assert.deepEqual((await post('/public/chat/send', '[1,2,3]')).json, { error: 'chat_ended' });
    assert.deepEqual((await post('/public/chat/send', '{"token":"x","text":"hi","a":{"b":[null,{"c":"__proto__"}]}}')).json, { error: 'chat_ended' });
    // Nesting as deep as a staff request can hold is looked through without running out of stack.
    const deep = await post('/api/gate/enrol', '['.repeat(131_000) + ']'.repeat(131_000));
    assert.equal(deep.status, 400, deep.text);
  });
  assert.deepEqual(lines, []);
});

test('looking through a large body for those keys costs little more than reading it', async () => {
  // This is done for every request, before the sender has proved anything. Sixty thousand numbers are the worst case
  // for a check made value by value, and one long string of the same size costs the same either way, so the first
  // may not take many times the processor time of the second. Looked through after parsing it takes about twice as
  // much; checked value by value it took more than ten times. Processor time, not time on the clock, so that a busy
  // machine does not change the answer.
  const numbers = `[${'123,'.repeat(60_000)}123]`;
  const string = JSON.stringify({ code: 'x'.repeat(numbers.length - 11) });
  assert.equal(numbers.length, string.length);
  const took: Record<string, number[]> = { numbers: [], string: [] };
  for (let i = 0; i < 15; i++) {
    for (const [name, body] of [['numbers', numbers], ['string', string]] as const) {
      const before = process.cpuUsage();
      const r = await post('/api/gate/enrol', body, { 'x-test-ip': `198.51.100.${200 + i}` });
      const used = process.cpuUsage(before);
      took[name].push((used.user + used.system) / 1000);
      assert.ok(r.status === 400 || r.status === 401 || r.status === 429, `${name}: ${r.status} ${r.text}`);
    }
  }
  const median = (list: number[]) => [...list].sort((a, b) => a - b)[list.length >> 1];
  assert.ok(median(took.numbers) < 5 * median(took.string), `numbers ${median(took.numbers).toFixed(2)} ms, string ${median(took.string).toFixed(2)} ms`);
});

// ── Every answer ends ────────────────────────────────────────────────────────────────────────────────────────────
test('a route that fails in any way still ends its answer', async () => {
  http.on('GET', '/public/core-test/unserialisable', { gate: 'public' }, () => ({ n: 10n }));
  http.on('GET', '/public/core-test/throws', { gate: 'public' }, () => { throw new Error('core test: a route failed'); });
  http.on('GET', '/public/core-test/rejects', { gate: 'public' }, async () => { await soon(5); throw new Error('core test: a route failed later'); });
  http.on('GET', '/public/core-test/half', { gate: 'public' }, (req) => { req.res.writeHead(200, { 'Content-Type': 'text/plain' }); req.res.write('half an answer'); throw new Error('core test: failed after starting to answer'); });
  http.on('GET', '/public/core-test/bad-refusal', { gate: 'public' }, () => { throw new (class extends Error { status = 400; code = 'x'; })(); });
  const lines = await logged(async () => {
    for (const path of ['unserialisable', 'throws', 'rejects', 'bad-refusal']) {
      const r = await ask(port, 'GET', `/public/core-test/${path}`);
      assert.deepEqual([r.status, r.json], [500, { error: 'server_error' }], path);
    }
    // Part of an answer had gone out: the connection is cut rather than left open.
    const c = await raw(port);
    await c.send(head('GET', '/public/core-test/half'));
    await until(() => c.closed, 2000, 'the half-answered connection to be cut');
  });
  assert.equal(lines.length, 5, 'each fault is logged once');
  assert.equal((await ask(port, 'GET', '/public/time')).status, 200, 'and the server keeps serving');
});

test('API answers say how long they are; HEAD on a public page gets headers only; idle connections are kept for the proxy', async () => {
  const time = await ask(port, 'GET', '/public/time');
  assert.equal(Number(time.headers['content-length']), time.body.length);
  assert.equal(time.headers['transfer-encoding'], undefined);
  assert.equal(time.headers['cache-control'], 'no-store');
  const c = await raw(port);
  await c.send(head('HEAD', '/public/time'));
  await until(() => c.text.endsWith('\r\n\r\n'), 2000, 'the HEAD answer');
  await soon(50);
  assert.match(c.text, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(c.text, /Keep-Alive: timeout=120\r\n/);
  assert.ok(c.text.endsWith('\r\n\r\n') && !c.text.includes('"now"'), 'no body');
  c.text = '';
  await c.send(head('HEAD', '/api/me'));
  await until(() => c.status(), 2000, 'the second HEAD answer');
  assert.equal(c.status(), 404, 'HEAD never reaches a route behind the perimeter');
  c.socket.destroy();
});

test('a HEAD on the chat stream ends at once and does not take one of the chat\'s three live streams', async () => {
  const path = `/public/chat/stream?token=${encodeURIComponent(await startChat())}`;
  const probes: Raw[] = [];
  for (let i = 0; i < 4; i++) {
    const c = await raw(port);
    await c.send(head('HEAD', path));
    await until(() => c.status(), 2000, 'the HEAD answer');
    assert.equal(c.status(), 200);
    probes.push(c); // left open, as a monitor's connection would be
  }
  const streams: Raw[] = [];
  for (let i = 0; i < 4; i++) {
    const c = await raw(port);
    await c.send(head('GET', path));
    await until(() => c.status(), 2000, 'the stream to open or be refused');
    streams.push(c);
  }
  assert.deepEqual(streams.map((c) => c.status()), [200, 200, 200, 429]);
  // The probing connection is free for its next request.
  probes[0].text = '';
  await probes[0].send(head('GET', '/public/time'));
  await until(() => probes[0].status(), 2000, 'the next answer on the probing connection');
  assert.equal(probes[0].status(), 200);
  for (const c of [...probes, ...streams]) c.socket.destroy();
});

// ── Timers ───────────────────────────────────────────────────────────────────────────────────────────────────────
test('a sender that stops part-way is cut off; a live stream that has been open for longer is not', async () => {
  assert.deepEqual([server.keepAliveTimeout, server.requestTimeout, server.headersTimeout], [120_000, 60_000, 60_000]);
  assert.equal(server.timeout, 0, 'no timer ends a connection that is only being written to');
  // A one-second limit instead of sixty, so this does not take a minute. The cutting is the server's own 5-second check.
  server.requestTimeout = 1000;
  server.headersTimeout = 1000;
  try {
    const token = await startChat();
    const stream = await raw(port);
    const opened = Date.now();
    await stream.send(head('GET', `/public/chat/stream?token=${encodeURIComponent(token)}`));
    await until(() => stream.text.includes(': connected'), 2000, 'the live stream to open');
    const stalled = await raw(port);
    await stalled.send(head('POST', '/api/gate/enrol', { 'Content-Type': 'application/json', 'Content-Length': 5000 }) + '{"code":"');
    const silent = await raw(port); // connects and never says anything
    await until(() => stalled.closed && silent.closed, 9000, 'the stalled sender and the silent connection to be cut');
    assert.equal(stalled.status(), 408);
    assert.equal(silent.status(), 408);
    assert.ok(Date.now() - opened > 1000, 'the stream has been open for longer than the limit');
    assert.equal(stream.closed, false);
    sse.tellVisitor(createHash('sha256').update(token).digest('hex'), 'still here', Date.now());
    await until(() => stream.text.includes('still here'), 2000, 'a message on the live stream');
    stream.socket.destroy();
  } finally {
    server.requestTimeout = 60_000;
    server.headersTimeout = 60_000;
  }
});

// ── The tables behind the rate limits ────────────────────────────────────────────────────────────────────────────
test('a counting table never holds more than its limit, makes room oldest first, and keeps what it is told to keep', () => {
  const far = Date.now() + 3_600_000;
  const t = new limits.Counters<{ until: number }>(100, (v, now) => v.until < now, (key) => key.endsWith(':all'));
  t.set('chat:all', { until: far });
  for (let i = 0; i < 1000; i++) t.set(`chat:10.0.${i >> 8}.${i & 255}`, { until: far });
  assert.equal(t.size, 100);
  assert.ok(t.has('chat:all'), 'the one to keep is still there');
  assert.ok(!t.has('chat:10.0.0.0') && t.has('chat:10.0.3.231'), 'the oldest made room for the newest');
  assert.equal([...t.keys()][0], 'chat:all');
  // Setting an entry that is already there pushes nothing out, and makes it the newest: it will be the last to go.
  const before = [...t.keys()];
  t.set(before[1], { until: far + 1 });
  assert.deepEqual([...t.keys()], [before[0], ...before.slice(2), before[1]]);
  for (let i = 0; i < 98; i++) t.set(`chat:10.9.9.${i}`, { until: far });
  assert.deepEqual([...t.keys()].slice(0, 2), ['chat:all', before[1]], 'everything older than it has made room');
  t.set('chat:10.0.3.231', { until: far });
  // The sweep removes what has run out and nothing else.
  t.set('chat:10.0.3.230', { until: Date.now() - 1 });
  t.set('chat:all', { until: Date.now() - 1 });
  t.sweep();
  assert.equal(t.size, 98);
  assert.ok(!t.has('chat:10.0.3.230') && !t.has('chat:all') && t.has('chat:10.0.3.231'));
  // Even when every entry is one to keep, the limit holds.
  const kept = new limits.Counters<{ until: number }>(3, (v, now) => v.until < now, () => true);
  for (const k of ['a', 'b', 'c', 'd', 'e']) kept.set(k, { until: far });
  assert.deepEqual([...kept.keys()], ['c', 'd', 'e']);
});

test('every limit in use is of a known kind: only one counted per address makes room when the table is full', () => {
  // Each key as its route builds it, with the kind it must be. A limit added to the server is added here too.
  const address = ['203.0.113.7', '10.1.1.5', '2001:db8::7', '2001:db8:0:1:1c2:3ff:fe04:5', '::1'];
  const perAddress = ['enrol', 'chat', 'book', 'bookopt'].flatMap((limit) => address.map((ip) => `${limit}:${ip}`));
  const person = ['u_manager', 'u_c1', crypt.newId('u')];
  const kept = ['chat:all', `chatmsg:${crypt.newId('stu')}`, ...['create', 'ce', 'net'].flatMap((limit) => person.map((id) => `${limit}:${id}`))];
  for (const key of perAddress) assert.equal(limits.perAddress(key), true, `${key} is counted per address`);
  for (const key of kept) assert.equal(limits.perAddress(key), false, `${key} is not tied to an address`);
  // What tells them apart is a dot or a colon after the limit's name. The ids the server makes never have either.
  for (let i = 0; i < 2000; i++) assert.doesNotMatch(crypt.newId('stu'), /[.:]/);
  // An address the server could not work out leaves the key bare; it is one counter, and it stays.
  assert.equal(limits.perAddress('chat:'), false);
});

test('a flood of addresses cannot grow the limiter without end, or make it forget a limit that is not tied to an address', () => {
  const slowDown = { status: 429, code: 'slow_down' };
  for (let i = 0; i < 3; i++) policy.rateLimit('coretest:all', 3, 600_000); // a ceiling across everyone, now used up
  policy.rateLimit('coretest:u_someone', 1, 600_000); // a signed-in person's own limit, used up
  for (let i = 0; i < 5; i++) policy.rateLimit('coretest:203.0.113.9', 5, 600_000); // one address, used up
  assert.throws(() => policy.rateLimit('coretest:203.0.113.9', 5, 600_000), slowDown);
  const t0 = performance.now();
  for (let i = 0; i < 25_000; i++) policy.rateLimit(`coretest:2001:db8:${(i >> 16).toString(16)}:${(i & 65535).toString(16)}::1`, 5, 600_000);
  const perCall = (performance.now() - t0) / 25_000;
  assert.ok(perCall < 0.05, `a new address costs the same when the table is full (${perCall.toFixed(4)} ms each)`);
  assert.throws(() => policy.rateLimit('coretest:all', 3, 600_000), slowDown, 'the ceiling across everyone is still in force');
  assert.throws(() => policy.rateLimit('coretest:u_someone', 1, 600_000), slowDown, 'a signed-in person\'s own limit is still in force');
  // The table holds 20,000: the single address from before the flood has made room, so it is counted from one again.
  assert.doesNotThrow(() => policy.rateLimit('coretest:203.0.113.9', 5, 600_000));
  // The sign-in throttle uses the same kind of table: five wrong tries still lock that address and email.
  for (let i = 0; i < 5; i++) policy.loginFailed('203.0.113.9|someone@office.example');
  assert.equal(policy.loginAllowed('203.0.113.9|someone@office.example'), false);
  assert.equal(policy.loginAllowed('203.0.113.9|other@office.example'), true);
});

// ── What the container runs ──────────────────────────────────────────────────────────────────────────────────────
test('the image build makes a plain-JavaScript server that starts and answers, with the web app compressed beside it', { skip: !existsSync(join(ROOT, 'web', 'dist', 'index.html')) && 'the web app is not built (cd web && npm run build)' }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'educrm-build-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, 'out');
  const run = (script: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, 'scripts', script), out], { encoding: 'utf8' });
  const built = run('build.mjs');
  assert.equal(built.status, 0, built.stdout + built.stderr);
  // Every source file has its twin, line for line, and nothing in the build still asks for a .ts file.
  const sources = readdirSync(join(ROOT, 'server')).filter((f) => f.endsWith('.ts'));
  assert.deepEqual(readdirSync(join(out, 'server')).sort(), sources.map((f) => f.replace(/\.ts$/, '.js')).sort());
  for (const f of sources) {
    const js = readFileSync(join(out, 'server', f.replace(/\.ts$/, '.js')), 'utf8');
    assert.ok(!/\.ts['"]/.test(js), `${f} still names a .ts file`);
    assert.equal(js.split('\n').length, readFileSync(join(ROOT, 'server', f), 'utf8').split('\n').length, `${f} keeps its line numbers`);
  }
  assert.equal(JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).type, 'module');
  // Every compressed copy unpacks to exactly the file it stands in for, and every page, script and style sheet big
  // enough to gain from one has both.
  const web = readdirSync(join(out, 'web', 'dist'), { recursive: true, encoding: 'utf8' });
  const copies = web.filter((f) => /\.(br|gz)$/.test(f));
  for (const f of copies) {
    const unpack = f.endsWith('.br') ? brotliDecompressSync : gunzipSync;
    assert.ok(unpack(readFileSync(join(out, 'web', 'dist', f))).equals(readFileSync(join(out, 'web', 'dist', f.replace(/\.(br|gz)$/, '')))), f);
  }
  for (const f of web.filter((x) => /\.(html|js|css)$/.test(x) && statSync(join(out, 'web', 'dist', x)).size > 500)) assert.ok(copies.includes(f + '.br') && copies.includes(f + '.gz'), `${f} has both copies`);
  // The check the image build runs on the finished image passes; a folder that already holds a build is not built over.
  const checked = run('check.mjs');
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.notEqual(run('build.mjs').status, 0);
  // A checkout whose web folder is a link to one built elsewhere: the build gets a folder of its own, and the
  // compressed copies go there, not through the link into the folder it points to.
  const shared = join(scratch, 'shared-dist');
  const linked = join(scratch, 'linked');
  cpSync(join(ROOT, 'web', 'dist'), shared, { recursive: true });
  for (const part of ['scripts', 'server', 'package.json']) cpSync(join(ROOT, part), join(linked, part), { recursive: true });
  mkdirSync(join(linked, 'web'));
  symlinkSync(shared, join(linked, 'web', 'dist'));
  const listed = () => readdirSync(shared, { recursive: true, encoding: 'utf8' }).sort();
  const before = listed();
  const fromLink = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(linked, 'scripts', 'build.mjs'), join(scratch, 'out-linked')], { encoding: 'utf8' });
  assert.equal(fromLink.status, 0, fromLink.stdout + fromLink.stderr);
  assert.ok(lstatSync(join(scratch, 'out-linked', 'web', 'dist')).isDirectory(), 'the build has a web folder of its own');
  assert.ok(existsSync(join(scratch, 'out-linked', 'web', 'dist', 'index.html.br')));
  assert.deepEqual(listed(), before, 'nothing was written into the folder the link points to');
});
