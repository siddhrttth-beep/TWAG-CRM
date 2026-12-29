// Shared by the browser checks of the two public pages (the website chat and the booking page).
//
// Each script starts its own server from this checkout, in demo mode, on a free local port with a throwaway data
// folder, opens the built pages in Chromium and answers some of their requests itself (an error page from the host, a
// request that never returns, a refusal, a cut connection) to see what a visitor is shown and what they keep.
//
//   cd web && npm run build && cd ..          the pages are served from web/dist
//   node test/browser/public/chat.cjs
//   node test/browser/public/book.cjs
//
// PORT=19821 pins the port. SHOTS=/some/folder also saves a picture of each state that is checked.
// ZONE=America/Los_Angeles puts every visitor's browser in that time zone instead of India's.
const { spawn } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const net = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { chromium } = require('playwright');

const ROOT = join(__dirname, '..', '..', '..');
const SHOTS = process.env.SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const freePort = () => new Promise((done, fail) => {
  const s = net.createServer();
  s.on('error', fail);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});

/** Starts the server and waits until it answers. `fresh()` stops it and starts it again with an empty data folder on
 *  the same port, which is what a restart of the hosted demo does. */
async function serve() {
  if (!existsSync(join(ROOT, 'web', 'dist', 'chat.html'))) throw new Error('web/dist is missing: run `npm run build` in web/ first');
  const port = Number(process.env.PORT) || await freePort();
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  let dir = '';
  const down = async () => {
    if (!child) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill('SIGKILL');
    await gone;
    child = null;
    rmSync(dir, { recursive: true, force: true });
  };
  const up = async () => {
    dir = mkdtempSync(join(tmpdir(), 'educrm-public-'));
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], {
      cwd: ROOT, stdio: 'ignore',
      env: { ...process.env, PORT: String(port), EDUCRM_DEMO: '1', EDUCRM_DATA_DIR: dir, EDUCRM_IP_HEADER: 'x-forwarded-for', EDUCRM_KEEP_AWAKE: '0' },
    });
    for (let i = 0; i < 150; i++) {
      try { if ((await fetch(`${base}/public/time`)).ok) return; } catch { /* not listening yet */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    await down(); // never leave a server behind that nobody will stop
    throw new Error(`the server did not start on ${base}`);
  };
  await up();
  return { base, port, down, up, fresh: async () => { await down(); await up(); } };
}

let seq = 20;
/** A visitor's browser: its own storage, its own address (so one check's requests do not count against another's limit),
 *  and no way out to any other host. */
async function visitor(browser, base, o = {}) {
  const [width, height] = o.size || [1440, 900];
  const ctx = await browser.newContext({
    viewport: { width, height }, timezoneId: o.zone || process.env.ZONE || 'Asia/Kolkata', locale: 'en-IN', reducedMotion: 'reduce',
    extraHTTPHeaders: { 'x-forwarded-for': o.ip || `203.0.113.${seq++ % 250}` },
  });
  await ctx.route((url) => !url.href.startsWith(base) && !/^(data|blob|about):/.test(url.href), (route) => route.abort());
  const page = await ctx.newPage();
  page.faults = [];
  page.on('pageerror', (e) => page.faults.push(String(e.message)));
  return page;
}

// ── Answers a page can be given in place of the server's ─────────────────────────────────────────────────────────
const hostErrorPage = (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<!doctype html><html><head><title>502 Bad Gateway</title></head><body><h1>Bad Gateway</h1></body></html>' });
const refusal = (status, error) => (route) => route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify({ error }) });
const json = (body) => (route) => route.fulfill({ status: 200, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
const cut = (route) => route.abort('connectionreset');
const never = () => {}; // the request stays open and is never answered

/** Counts and records the requests to one address, and answers them with `how` (which can be changed as a check goes on). */
async function intercept(page, path, how) {
  const seen = { n: 0, bodies: [], how };
  await page.route((url) => url.pathname === path, async (route) => {
    seen.n++;
    seen.bodies.push(route.request().postDataJSON?.() ?? null);
    await (seen.how ? seen.how(route) : route.continue());
  });
  return seen;
}

// ── What is looked at on every screen ────────────────────────────────────────────────────────────────────────────
/** Nothing sticks out sideways, and everything a visitor presses is at least 44px tall. */
async function layout(page) {
  const r = await page.evaluate(() => {
    const W = window.innerWidth;
    const visible = (el) => { const b = el.getBoundingClientRect(); const s = getComputedStyle(el); return b.width > 0 && b.height > 0 && s.visibility !== 'hidden'; };
    const name = (el) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} "${(el.innerText || el.value || '').slice(0, 30)}"`;
    const outside = [...document.body.querySelectorAll('*')].filter(visible).filter((el) => { const b = el.getBoundingClientRect(); return b.right > W + 1 || b.left < -1; }).map(name);
    const short = [...document.querySelectorAll('button, a, input:not([type=checkbox]), select, textarea')].filter(visible).filter((el) => el.getBoundingClientRect().height < 44).map((el) => `${name(el)} is ${Math.round(el.getBoundingClientRect().height)}px`);
    return { sideways: document.documentElement.scrollWidth - W, outside, short };
  });
  if (r.sideways > 1) throw new Error(`the page scrolls sideways by ${r.sideways}px`);
  if (r.outside.length) throw new Error(`outside the window: ${r.outside.slice(0, 4).join(' | ')}`);
  if (r.short.length) throw new Error(`under 44px tall: ${r.short.slice(0, 6).join(' | ')}`);
}
/** The field is marked as wrong for screen readers and its own message, an alert, says `text` beside it. Waits up to
 *  three seconds for that, since the message may be the server's. */
async function fieldError(page, name, text) {
  let r;
  for (const t0 = Date.now(); Date.now() - t0 < 3000;) {
    r = await page.evaluate((n) => {
      const line = document.querySelector(`#err-${n}`);
      const field = document.querySelector(`[aria-describedby="err-${n}"]`);
      return { text: line && !line.hidden ? line.textContent : '', role: line?.getAttribute('role'), invalid: field?.getAttribute('aria-invalid'), group: field?.tagName === 'FIELDSET' };
    }, name);
    if (r.text === text) break;
    await new Promise((done) => setTimeout(done, 25));
  }
  if (r.text !== text) throw new Error(`message beside ${name}: "${r.text}", expected "${text}"`);
  if (r.role !== 'alert') throw new Error(`the message beside ${name} is not an alert`);
  if (!r.group && r.invalid !== 'true') throw new Error(`${name} is not marked aria-invalid`);
}
const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(150); await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); } };

// ── Running checks ───────────────────────────────────────────────────────────────────────────────────────────────
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['ok', name]); console.log(`ok    ${name}`); } catch (e) {
    results.push(['FAIL', name]);
    console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').slice(0, 6).join('\n      ')}`);
  }
}
const equal = (got, want, what) => { if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };
const truthy = (v, what) => { if (!v) throw new Error(what); };
/** Runs a script's checks against its own server and browser, stops both, and sets the exit code. */
async function run(body) {
  const server = await serve();
  const browser = await chromium.launch();
  try { await body({ server, browser, base: server.base }); } catch (e) {
    results.push(['FAIL', 'the script itself']);
    console.log(`FAIL  the script stopped: ${e.stack || e}`);
  } finally {
    await browser.close();
    await server.down();
  }
  const failed = results.filter(([r]) => r === 'FAIL').length;
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

module.exports = { run, check, equal, truthy, visitor, intercept, hostErrorPage, refusal, json, cut, never, layout, fieldError, shot };
