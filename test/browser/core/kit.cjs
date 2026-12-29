// Shared by the checks in this folder: visitors (each a browser of its own, on its own address, because the demo allows
// ten registrations per address in ten minutes), the way into the demo, and the faults a host or a network puts between
// a browser and the server.
const TZ = process.env.TZ_ID || 'Asia/Kolkata';
const results = [];
/** Records one thing a person would see. Printed as it happens; `done` gives the count and the exit code. */
function check(name, ok, detail = '') {
  results.push(!!ok);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail !== '' ? ` :: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
}
function done() {
  const failed = results.filter((ok) => !ok).length;
  console.log(`${results.length - failed} ok, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

let seq = 0;
/** A new browser profile with one tab. An uncaught error or an unhandled rejection in the page fails the run. */
async function visitor(browser, o = {}) {
  seq++;
  const ctx = await browser.newContext({ viewport: o.viewport || { width: 1440, height: 900 }, timezoneId: TZ, reducedMotion: 'reduce', extraHTTPHeaders: { 'x-forwarded-for': `49.36.${Math.floor(seq / 250)}.${(seq % 250) + 1}` } });
  if (o.init) await ctx.addInitScript(o.init);
  return { ctx, page: await tab(ctx, o.name || `visitor ${seq}`) };
}
async function tab(ctx, name) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(`no script error (${name})`, false, e.message));
  return page;
}

const ROLES = { Counsellor: 'counsellor@educrm.test', 'Team lead': 'lead@educrm.test', Manager: 'manager@educrm.test' };
/** From a first visit to the sign-in card: the demo's one click. */
async function register(page, base) {
  await page.goto(base);
  await page.click('button:has-text("Register this browser")');
  await page.waitForSelector('text=Work email');
}
async function signIn(page, role = 'Manager') {
  await page.click(`.demo .chip:has-text("${role}")`);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.shell');
}
const text = (page, selector) => page.locator(selector).first().innerText().then((t) => t.replace(/\s+/g, ' ').trim(), () => '');
const hash = (page) => page.evaluate(() => location.hash);
/** Waits until `fn` is true, looking every 100 ms. False when it never was. */
async function until(fn, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return false;
}

// ── Faults ───────────────────────────────────────────────────────────────────────────────────────────────────────
const page502 = '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center><hr><center>cloudflare</center></body></html>';
const FAULTS = {
  'an HTML 502 page': (route) => route.fulfill({ status: 502, contentType: 'text/html', body: page502 }),
  'an HTML 503 page': (route) => route.fulfill({ status: 503, contentType: 'text/html', body: page502.replace(/502 Bad Gateway/g, '503 Service Unavailable') }),
  'a request that is never answered': () => {},
  'a refused connection': (route) => route.abort('connectionrefused'),
  'a JSON 500': (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server_error"}' }),
  'a 401': (route) => route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"signed_out"}' }),
  'a reply cut off half way': (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"rows":[' }),
};
const HUNG = 'a request that is never answered';
const SIGNED_OUT = 'a 401';
const SERVER = (request) => /^\/(api|public)\//.test(new URL(request.url()).pathname);
const WRITES = (request) => SERVER(request) && request.method() !== 'GET';
/** Puts a fault in front of the server for the requests `when` picks. `seen` lists what met it; `lift` takes it away. */
async function inject(page, kind, when = SERVER) {
  const seen = [];
  const held = [];
  const handler = (route) => {
    const request = route.request();
    if (!when(request)) return route.fallback();
    seen.push(`${request.method()} ${new URL(request.url()).pathname}`);
    if (kind === HUNG) held.push(route);
    return FAULTS[kind](route);
  };
  await page.route('**/*', handler);
  return { seen, lift: async () => { await page.unroute('**/*', handler); for (const route of held) await route.abort().catch(() => {}); } };
}

module.exports = { TZ, check, done, visitor, tab, register, signIn, text, hash, until, inject, FAULTS, HUNG, SIGNED_OUT, SERVER, WRITES, ROLES };
