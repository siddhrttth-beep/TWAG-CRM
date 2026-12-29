// Shared by the browser checks of the working screens (Today, Walk-ins, Students, a record, Pipeline, the session
// dialog and quick search). Each script starts its own demo server from this checkout with an empty data folder, drives
// it with Chromium, prints one line for each check and exits with 1 when any of them failed.
//
//   cd web && npm run build            the server serves web/dist
//   node test/browser/work/saves.cjs   or any other script in this folder; all.cjs runs every one
//
// EDUCRM_TEST_PORT picks the port (a free one otherwise), BASE points at a server that is already running, TZ_ID sets
// the browser's time zone (Asia/Kolkata otherwise), SHOTS names a folder for screenshots and WAIT_MS is how long a
// step waits for the screen before it counts as failed (30 seconds otherwise).
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '../../..');
const TZ = process.env.TZ_ID || 'Asia/Kolkata';
const SHOTS = process.env.SHOTS || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let base = process.env.BASE || '';
let server = null;
let dataDir = '';
let browser = null;
let ipSeq = 20;

const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.on('error', reject); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const taken = (port) => new Promise((resolve) => { const s = net.createServer(); s.once('error', () => resolve(true)); s.listen(port, () => s.close(() => resolve(false))); });

/** Starts the demo server (unless BASE names one) and the browser. */
async function start() {
  if (!base) {
    if (!fs.existsSync(path.join(ROOT, 'web/dist/index.html'))) { console.error('Build the front end first: cd web && npm run build'); process.exit(2); }
    const port = Number(process.env.EDUCRM_TEST_PORT) || await freePort();
    // On a port that is taken, the server left there would answer and every check would run against its data.
    if (await taken(port)) { console.error(`Port ${port} is in use: stop what is listening there, or pick another with EDUCRM_TEST_PORT.`); process.exit(2); }
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'educrm-work-'));
    server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], {
      cwd: ROOT, stdio: 'ignore',
      env: { ...process.env, EDUCRM_DEMO: '1', EDUCRM_DEMO_ROAMING: '1', EDUCRM_IP_HEADER: 'x-forwarded-for', EDUCRM_DATA_DIR: dataDir, PORT: String(port) },
    });
    base = `http://127.0.0.1:${port}`;
    for (let i = 0; ; i++) {
      if (await fetch(`${base}/public/time`).then((r) => r.ok, () => false)) break;
      if (i > 150 || server.exitCode !== null) throw new Error(`the server did not start on ${base}`);
      await sleep(100);
    }
  }
  browser = await chromium.launch();
  return base;
}

/** Stops what start() started, prints the tally and sets the exit code. */
async function finish() {
  await browser?.close().catch(() => {});
  // The server takes up to 8 seconds to let open requests finish; the next script must not start while it holds the port.
  if (server && server.exitCode === null && server.signalCode === null) {
    const left = new Promise((r) => server.once('exit', r));
    server.kill('SIGTERM');
    await Promise.race([left, sleep(10_000).then(() => server.kill('SIGKILL'))]);
    await left;
  }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok).length;
  console.log(`${results.length - failed} ok, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

/** One check: a line on the console, and a failure counted when `ok` is false. */
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` :: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
  return !!ok;
}
/** Runs a group of checks; an error thrown inside it is one failed check, and the script goes on. */
async function group(name, fn) {
  try { await fn(); } catch (e) { check(name, false, e.message.split('\n')[0]); }
  for (const ctx of browser.contexts()) for (const page of ctx.pages()) await page.unroute('**/api/**').catch(() => {}); // a group that stopped early leaves nothing in the next one's way
}

/**
 * A signed-in page. `role` is 'Counsellor', 'Team lead' or 'Manager'; `o` may give a viewport, a time zone (tz) and
 * a script to run before the app loads (init). Requests to anywhere but the local server are stopped, and page errors
 * are failed checks.
 */
async function signIn(role, o = {}) {
  const ctx = await browser.newContext({
    viewport: o.viewport || { width: 1440, height: 900 }, timezoneId: o.tz || TZ, reducedMotion: 'reduce', locale: 'en-IN',
    extraHTTPHeaders: { 'x-forwarded-for': `203.0.113.${ipSeq++}` },
  });
  await ctx.route((url) => !url.href.startsWith(base) && !/^(data|blob|about):/.test(url.href), (route) => route.abort());
  if (o.init) await ctx.addInitScript(o.init);
  const page = await ctx.newPage();
  page.setDefaultTimeout(Number(process.env.WAIT_MS) || 30_000);
  page.errors = [];
  page.on('pageerror', (e) => { page.errors.push(e.message); check(`no page error (${role})`, false, e.message); });
  await page.goto(base);
  await page.waitForSelector('.gate h1');
  await page.click('text=Enter an enrolment code');
  await page.click('.demo .chip');
  await page.fill('input[placeholder="Desk 14"]', `${role} desk`);
  await page.click('text=Register device');
  await page.waitForSelector('text=Work email');
  await page.click(`.demo .chip:has-text("${role}")`);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.shell');
  return page;
}

/** Calls the API from inside the page, signed with the page's own device key the way the app signs. */
function call(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const db = await new Promise((res, rej) => { const o = indexedDB.open('educrm', 1); o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error); });
    const device = await new Promise((res, rej) => { const r = db.transaction('device', 'readonly').objectStore('device').get('current'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const enc = new TextEncoder();
    const raw = body === undefined ? '' : JSON.stringify(body);
    const ts = String(Date.now());
    const nonce = crypto.randomUUID();
    const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
    const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(raw)));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.keys.privateKey, enc.encode(`${method}\n${url}\n${ts}\n${nonce}\n${hash}`));
    const headers = { 'x-device-id': device.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': btoa(String.fromCharCode(...new Uint8Array(sig))), 'x-test': '1' };
    if (raw) headers['content-type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: raw || undefined, credentials: 'same-origin' });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json };
  }, { method, url, body });
}

const fromApp = (request) => !request.headers()['x-test']; // the app's own requests, not the ones call() makes
/**
 * Stands between the app and one kind of request. `match` is (method, path) => boolean. The returned object counts
 * the requests seen, and `mode` says what happens to the next ones: 'pass', 'hold' (kept back until release()),
 * 'slow' (answered after `ms`), 'drop' (the connection fails), or a status number: answered with that status and
 * `body` as JSON, or with the kind of HTML page a proxy sends when the server is down.
 */
async function gate(page, match, mode = 'pass', o = {}) {
  const g = { mode, ms: o.ms ?? 600, body: o.body, seen: [], held: [], release() { for (const go of g.held.splice(0)) go(); } };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!fromApp(request) || !match(request.method(), url.pathname + url.search)) return route.fallback();
    g.seen.push({ method: request.method(), path: url.pathname + url.search, body: request.postData() });
    if (g.mode === 'hold') await new Promise((r) => g.held.push(r)); // what happens after release() is the mode set by then
    if (g.mode === 'pass' || g.mode === 'hold') return route.fallback();
    if (g.mode === 'slow') { await sleep(g.ms); return route.fallback(); }
    if (g.mode === 'drop') return route.abort('connectionrefused');
    if (g.body === undefined) return route.fulfill({ status: g.mode, contentType: 'text/html', body: '<html><body><h1>502 Bad Gateway</h1></body></html>' });
    return route.fulfill({ status: g.mode, contentType: 'application/json', body: JSON.stringify(g.body) });
  });
  return g;
}

const toasts = (page) => page.locator('.toast').allInnerTexts();
const open = async (page, hash, wait) => { await page.goto(`${base}/#${hash}`); if (wait) await page.waitForSelector(wait); };
/** How far the page can be scrolled sideways: 0 when nothing sticks out. */
const sideways = (page) => page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
/** With SHOTS set, a picture of the page as it is now; `whole` takes the page to its full height. */
async function shot(page, name, whole = false) { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); await page.waitForTimeout(200); await page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: whole }); }
const night = (page, on = true) => page.evaluate((dark) => { if (dark) document.documentElement.dataset.mode = 'night'; else delete document.documentElement.dataset.mode; }, on);
/** What the office clock shows for an instant, and the instant of an office wall time, worked out apart from the app. */
const OFFICE = 'Asia/Kolkata';
function office(t) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: OFFICE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(t)) p[x.type] = Number(x.value);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute };
}
const officeAt = (year, month, day, hour = 0, minute = 0) => Date.UTC(year, month - 1, day, hour, minute) - 330 * 60_000; // India is five and a half hours ahead, all year
const officeText = (t, o) => new Intl.DateTimeFormat('en-IN', { timeZone: OFFICE, ...o }).format(t);
/** A live update, as the stream would deliver it. */
const live = (page, event, data = {}) => page.evaluate(({ event, data }) => { window.dispatchEvent(new CustomEvent('educrm', { detail: { event, data } })); }, { event, data });

module.exports = { start, finish, check, group, signIn, call, gate, toasts, open, sideways, shot, night, live, sleep, office, officeAt, officeText, TZ };
