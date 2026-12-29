// Shared by the browser checks of the screens that run the office (Calendar, Team, Staff, Devices, Setup, Access log,
// Overview, Team chat, Escalations, Simulator).
//
// Each script starts its own demo server from this repository with an empty data folder, drives Chromium against the
// built front end (run `npm run build` in web/ first) and exits with 1 when a check fails:
//
//   node test/browser/admin/calendar.cjs
//   node test/browser/admin/all.cjs            every script, one after another
//
// PORT picks the port (19781 by default). BASE=http://127.0.0.1:19780 uses a server that is already running instead.
// SHOTS=/some/folder also saves the screenshots the scripts take. ZONE=America/Los_Angeles runs every browser that
// does not name a zone of its own in that one: nothing on these screens may depend on where the browser is.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn, execSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../../..');
const PORT = Number(process.env.PORT || 19781);
const BASE = process.env.BASE || `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.SHOTS || '';
const OFFICE = 'Asia/Kolkata'; // the zone a server names when none is configured
const ELSEWHERE = 'America/Los_Angeles';

// Playwright is installed once for the machine, not as a dependency of this repository.
const { chromium } = (() => { try { return require('playwright'); } catch { return require(path.join(execSync('npm root -g').toString().trim(), 'playwright')); } })();

async function startServer() {
  if (process.env.BASE) return { stop: async () => {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'educrm-admin-'));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, EDUCRM_DEMO: '1', EDUCRM_DEMO_ROAMING: '1', EDUCRM_IP_HEADER: 'x-forwarded-for', EDUCRM_DATA_DIR: dir, PORT: String(PORT), EDUCRM_KEEP_AWAKE: '' },
  });
  const stop = async () => { child.kill(); await new Promise((r) => (child.exitCode === null ? child.once('exit', r) : r())); fs.rmSync(dir, { recursive: true, force: true }); };
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(`the server stopped at start-up (is port ${PORT} taken?)`);
    if (await fetch(`${BASE}/public/time`).then((r) => r.ok, () => false)) return { stop };
    await new Promise((r) => setTimeout(r, 100));
  }
  await stop();
  throw new Error('the server did not answer within 15 seconds');
}

let browser;
let address = 20;
/** A signed-in browser of its own: a newly registered device from its own address, in the given size and time zone. */
async function open(role, o = {}) {
  const [width, height] = o.size || [1440, 900];
  const ctx = await browser.newContext({
    viewport: { width, height }, timezoneId: o.zone || process.env.ZONE || OFFICE, locale: 'en-IN', reducedMotion: 'reduce', hasTouch: width < 600, isMobile: width < 600,
    extraHTTPHeaders: { 'x-forwarded-for': `203.0.113.${address++}` },
  });
  // Nothing here may leave the machine.
  await ctx.route((url) => !url.href.startsWith(BASE) && !/^(data|blob|about):/.test(url.href), (route) => route.abort());
  const page = await ctx.newPage();
  page.faults = [];
  page.on('pageerror', (e) => page.faults.push(String(e.message)));
  await page.goto(BASE);
  await page.waitForSelector('.gate h1');
  await page.click('text=Enter an enrolment code');
  await page.click('.demo .chip');
  await page.fill('input[placeholder="Desk 14"]', `${role} check`);
  await page.click('text=Register device');
  await page.waitForSelector('text=Work email');
  await page.click(`.demo .chip:has-text("${role}")`);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.shell');
  return page;
}

/** Opens a screen by its address inside the app, e.g. '/calendar'. */
async function visit(page, hash) { await page.evaluate((h) => { location.hash = h; }, hash); }

/** A signed request made from inside the page with the device's own key, the way the app makes them. For setting a scene. */
function call(page, method, url, body) {
  return page.evaluate(async ([method, url, body]) => {
    const device = await new Promise((resolve, reject) => {
      const db = indexedDB.open('educrm', 1);
      db.onerror = () => reject(db.error);
      db.onsuccess = () => { const r = db.result.transaction('device', 'readonly').objectStore('device').get('current'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); };
    });
    const raw = body === undefined ? '' : JSON.stringify(body);
    const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
    const ts = String(Date.now());
    const nonce = crypto.randomUUID();
    const text = new TextEncoder();
    const hash = hex(await crypto.subtle.digest('SHA-256', text.encode(raw)));
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.keys.privateKey, text.encode(`${method}\n${url}\n${ts}\n${nonce}\n${hash}`));
    const headers = { 'x-device-id': device.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': btoa(String.fromCharCode(...new Uint8Array(sig))) };
    if (raw) headers['content-type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: raw || undefined, credentials: 'same-origin' });
    const answer = await res.text();
    return { status: res.status, body: answer ? JSON.parse(answer) : null };
  }, [method, url, body]);
}

const matcher = (method, pattern) => (request) => request.method() === method && pattern.test(new URL(request.url()).pathname + new URL(request.url()).search);

/** Holds every matching request at the door until release(), and keeps what each one carried. */
async function hold(page, method, pattern) {
  const is = matcher(method, pattern);
  let release;
  const gate = new Promise((r) => { release = r; });
  const sent = [];
  const handler = async (route) => {
    if (!is(route.request())) return route.fallback();
    sent.push(route.request().postDataJSON());
    await gate;
    await route.continue();
  };
  await page.route('**/*', handler);
  return { sent, release, stop: () => page.unroute('**/*', handler) };
}

/** Answers every matching request with a failure (a server fault by default) until stop(), and keeps what each one carried. */
async function fail(page, method, pattern, status = 500, code = 'server_error') {
  const is = matcher(method, pattern);
  const sent = [];
  const handler = (route) => {
    if (!is(route.request())) return route.fallback();
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: code }) });
  };
  await page.route('**/*', handler);
  return { sent, count: () => sent.length, stop: () => page.unroute('**/*', handler) };
}

/**
 * The ways a request fails on the way to a small host, none of which is an answer from the app: the host's own
 * "502 Bad Gateway" page, a connection that drops, and an answer cut off half way.
 */
const OUTAGES = {
  'the host answers 502 with its own page': (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body><h1>502 Bad Gateway</h1></body></html>' }),
  'the connection drops': (route) => route.abort('connectionreset'),
  'the answer is cut short': (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"rows":[{"id":"a' }),
};
async function outage(page, method, pattern, how) {
  const is = matcher(method, pattern);
  let count = 0;
  const handler = (route) => { if (!is(route.request())) return route.fallback(); count += 1; return OUTAGES[how](route); };
  await page.route('**/*', handler);
  return { count: () => count, stop: () => page.unroute('**/*', handler) };
}

/** Day or night, set the way a person sets it: from the menu under their name. */
async function mode(page, night) {
  if ((await page.evaluate(() => document.documentElement.dataset.mode === 'night')) === night) return;
  await page.click('button.me');
  await page.click(`[role="menu"] button:has-text("${night ? 'Night' : 'Day'} mode")`);
  await page.waitForFunction((n) => (document.documentElement.dataset.mode === 'night') === n, night);
}

async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

/** How far the page scrolls sideways, and anything that sticks out of the window without being clipped by a scrolling parent. */
function overflow(page) {
  return page.evaluate(() => {
    const W = window.innerWidth;
    const clipped = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) return true; return false; };
    const out = [];
    for (const el of document.body.querySelectorAll('*')) {
      const b = el.getBoundingClientRect();
      if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') continue;
      if ((b.right > W + 1 || b.left < -1) && !clipped(el)) out.push(`${el.tagName.toLowerCase()}.${String(el.className).replace(/\s+/g, '.')} ${Math.round(b.left)}..${Math.round(b.right)}`);
    }
    return { sideways: document.documentElement.scrollWidth - W, out: out.slice(0, 5) };
  });
}

const results = [];
async function check(name, fn) {
  try { await fn(); results.push(true); console.log(`ok    ${name}`); }
  catch (e) { results.push(false); console.log(`FAIL  ${name}\n      ${String(e && e.message || e).split('\n').slice(0, 3).join('\n      ')}`); }
}
function same(got, want, what) { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); }
function truthy(value, what) { if (!value) throw new Error(what); }

/** Runs one script: a server, a browser, the checks, and a tidy end whatever happened. */
async function run(title, main) {
  console.log(`\n${title}`);
  let server;
  try {
    server = await startServer();
    browser = await chromium.launch();
    await main();
  } catch (e) { results.push(false); console.log(`FAIL  ${title} stopped early\n      ${String(e && e.stack || e).split('\n').slice(0, 4).join('\n      ')}`); }
  finally { if (browser) await browser.close(); if (server) await server.stop(); }
  const failed = results.filter((ok) => !ok).length;
  console.log(`${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

module.exports = { BASE, OFFICE, ELSEWHERE, open, visit, call, hold, fail, outage, OUTAGES, mode, shot, overflow, check, same, truthy, run };
