// Proves that a built copy of the app starts and answers:  node scripts/check.mjs <folder>
//
// The image build runs this on the finished image. If it fails the build fails, and the host keeps running the
// version it already has: a build that would not start, or that had lost the web app or its compressed copies, never
// goes live. It starts the server in demo mode with a throwaway data folder, on any free port (or CHECK_PORT) so it
// cannot collide with anything on the machine that builds the image, asks for the health page, the app and its main
// script, then stops the server the way the host does. Node's built-in modules only.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

const dir = resolve(process.argv[2] || '.');
const data = mkdtempSync(join(tmpdir(), 'educrm-check-'));
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
  cwd: dir,
  env: { ...process.env, EDUCRM_DEMO: '1', EDUCRM_DATA_DIR: data, PORT: process.env.CHECK_PORT || '0', EDUCRM_KEEP_AWAKE: '' },
});
let log = '';
let exited = null;
server.stdout.on('data', (b) => { log += b; });
server.stderr.on('data', (b) => { log += b; });
server.on('exit', (code, signal) => { exited = code ?? signal; });

const until = async (what, test, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) { const v = test(); if (v) return v; }
  throw new Error(`Timed out waiting for ${what}.`);
};
const need = (ok, message) => { if (!ok) throw new Error(message); };
let port = 0;
const ask = (path, headers = {}) => new Promise((done, fail) => {
  get({ host: '127.0.0.1', port, path, headers, timeout: 10_000, agent: false }, (res) => { // straight to the server, whatever proxy the build machine has set
    const parts = [];
    res.on('data', (c) => parts.push(c));
    res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    res.on('error', fail);
  }).on('error', fail).on('timeout', function () { this.destroy(new Error(`No answer from ${path}.`)); });
});

try {
  port = Number(await until('the server to start', () => exited !== null ? need(false, `The server stopped at start (${exited}).`) : /listening on :(\d+)/.exec(log)?.[1]));

  const time = await ask('/public/time');
  need(time.status === 200 && Number.isFinite(JSON.parse(time.body.toString()).now), `The health page answered ${time.status}.`);

  const page = await ask('/');
  need(page.status === 200 && /^text\/html/.test(page.headers['content-type'] || ''), `The app page answered ${page.status} ${page.headers['content-type']}.`);
  const small = await ask('/', { 'accept-encoding': 'br' });
  need(small.headers['content-encoding'] === 'br', 'The app page was not sent compressed to a browser that asked for Brotli.');
  need(brotliDecompressSync(small.body).equals(page.body), 'The compressed app page does not unpack to the plain one.');

  const script = /src="(\/assets\/[^"]+\.js)"/.exec(page.body.toString())?.[1];
  need(script, 'The app page names no script.');
  const js = await ask(script, { 'accept-encoding': 'br' });
  need(js.status === 200 && js.headers['content-encoding'] === 'br', `The main script answered ${js.status}, encoding ${js.headers['content-encoding'] || 'none'}.`);
  need(/immutable/.test(js.headers['cache-control'] || '') && js.headers.etag, 'The main script came without its caching headers.');

  server.kill('SIGTERM');
  need(await until('the server to stop', () => exited !== null && String(exited), 15_000) === '0', `The server did not stop cleanly (${exited}).`);
  console.log(`Checked ${dir}: starts, answers, serves the app compressed (main script ${js.body.length} bytes), stops cleanly.`);
} catch (e) {
  console.error(`Check failed: ${e.message}\n--- server output ---\n${log}`);
  process.exitCode = 1;
} finally {
  server.kill('SIGKILL');
  rmSync(data, { recursive: true, force: true });
}
