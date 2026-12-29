// The rest of what the app's core promises, checked in a real browser against a server started from this checkout:
// one round trip to start, the demo's first card, tabs of one browser that stay in step, a sign-out that tells the
// truth, live updates that neither flood nor go quiet, and a fault in one screen that does not take the others down.
// Usage: node test/browser/core/app.cjs   (after `cd web && npm run build`)
const { chromium } = require('playwright');
const { serve } = require('./serve.cjs');
const { TZ, check, done, visitor, tab, register, signIn, text, hash, until, inject, HUNG } = require('./kit.cjs');

const calls = (page) => { const seen = []; page.on('request', (r) => { const u = new URL(r.url()); if (/^\/(api|public)\//.test(u.pathname)) seen.push(`${r.method()} ${u.pathname}`); }); return seen; };
const count = (seen, what) => seen.filter((s) => s === what).length;
const show = (page, visible) => page.evaluate((v) => { Object.defineProperty(document, 'visibilityState', { value: v ? 'visible' : 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); }, visible);
const live = (page, event, times = 1) => page.evaluate(([e, n]) => { for (let i = 0; i < n; i++) window.dispatchEvent(new CustomEvent('educrm', { detail: { event: e, data: {} } })); }, [event, times]);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opening the app costs one request, and nothing in it fails on the way in. */
async function startUp(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'start-up' });
  const seen = calls(page);
  const bad = [];
  page.on('response', (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  page.on('console', (m) => { if (m.type() === 'error') bad.push(`console: ${m.text().slice(0, 120)}`); });
  await page.goto(base);
  await page.waitForSelector('.gate h1');
  check('first visit: one request decides the first screen', seen.join(', ') === 'GET /api/gate', seen.join(', '));
  check('first visit, in the demo: the card says it is a demonstration of the device check', (await text(page, '.gate h1')) === 'Welcome to the EduCRM demo' && /registered devices, on its own network/.test(await text(page, '.gate')) && /Demo mode · Reviewer code OFFICE-2026/.test(await text(page, '.gate footer')), await text(page, '.gate'));
  check('first visit, in the demo: the two checks are still shown', await page.locator('.gate .checks > div').count() === 2 && /This browser isn't registered/.test(await text(page, '.gate .checks')));
  check('first visit, in the demo: a typed code is still possible', await page.locator('text=Enter an enrolment code').count() === 1);
  await page.click('button:has-text("Register this browser")');
  await page.waitForSelector('text=Work email');
  check('the reviewer code is one click', count(seen, 'POST /api/gate/enrol') === 1 && /Office device · Reviewer laptop/.test(await text(page, '.gate')), seen.join(', '));
  await signIn(page, 'Manager');
  await page.waitForSelector('.view .head h1');
  check('signing in: who is signed in is asked once', count(seen, 'GET /api/me') === 1 && count(seen, 'GET /public/time') === 0, seen.join(', '));
  check('from first visit to first screen nothing failed: no 401, nothing in the console', bad.length === 0, bad.join(' | '));
  check('the bell does not fetch its list until it is opened', count(seen, 'GET /api/notices') === 0);

  seen.length = 0;
  await page.reload();
  await page.waitForSelector('.view .head h1');
  await pause(400);
  check('a returning, signed-in browser: one start-up request, the user asked once, no clock request', count(seen, 'GET /api/gate') === 1 && count(seen, 'GET /api/me') === 1 && count(seen, 'GET /public/time') === 0, seen.join(', '));
  check('a returning, signed-in browser: still no notices request', count(seen, 'GET /api/notices') === 0);
  await page.click('.bell');
  await page.waitForSelector('.notices');
  check('opening the bell fetches the list, once', await until(() => count(seen, 'GET /api/notices') === 1, 3000) && await until(async () => !/Loading/.test(await text(page, '.notices')), 3000), await text(page, '.notices'));
  await page.keyboard.press('Escape');
  await live(page, 'notice');
  check('a new notice refreshes the list', await until(() => count(seen, 'GET /api/notices') === 2, 3000), `${count(seen, 'GET /api/notices')} requests`);
  check('nothing failed on the way back in either', bad.length === 0, bad.join(' | '));
  await ctx.close();
}

/** Live events reload a screen soon after the first one, then at most once in two seconds; a hidden tab waits. */
async function liveUpdates(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'live updates' });
  await register(page, base);
  await signIn(page, 'Manager');
  await page.waitForSelector('.view .head h1');
  await pause(2300); // clear of the reloads that follow signing in
  const seen = calls(page);
  await live(page, 'queue', 10);
  check('ten events at once reload once, within half a second', await until(() => count(seen, 'GET /api/me') === 1, 600) && (await pause(300), count(seen, 'GET /api/me') === 1), `${count(seen, 'GET /api/me')} reloads`);
  await live(page, 'queue', 10);
  await pause(700);
  check('more events straight after do not reload again at once', count(seen, 'GET /api/me') === 1, `${count(seen, 'GET /api/me')} reloads`);
  check('they are picked up within two seconds', await until(() => count(seen, 'GET /api/me') === 2, 2500), `${count(seen, 'GET /api/me')} reloads`);
  await pause(2300);
  await show(page, false);
  seen.length = 0;
  await live(page, 'queue', 5);
  await pause(1500);
  check('a hidden tab does not reload on live events', seen.length === 0, seen.join(', '));
  await show(page, true);
  check('it catches up when it is looked at again', await until(() => count(seen, 'GET /api/me') === 1, 3000), seen.join(', '));
  await ctx.close();
}

/** One request keeps failing while the rest of the server answers. The connection then seems to go and come back all the
 *  time, and that must not turn into a flood: the screen says what failed, and the requests stay few. */
async function oneFailing(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'one failing' });
  await register(page, base);
  await signIn(page, 'Counsellor');
  const seen = calls(page);
  for (const [name, view, path] of [['Today', 'today', '/api/today'], ['Students', 'students', '/api/students']]) {
    const broken = await inject(page, 'an HTML 502 page', (r) => new URL(r.url()).pathname === path);
    await page.goto(`${base}/#/${view}`);
    await page.reload(); // a new page has nothing kept to paint from
    const failed = async () => (await text(page, '.view')).includes("Couldn't load");
    check(`${name} fails alone: the screen says so within six seconds`, await until(failed, 6000), (await text(page, '.view')).slice(0, 120));
    seen.length = 0;
    await pause(6000);
    check(`${name} fails alone: at most twenty requests in the next six seconds, all kinds together`, seen.length <= 20, `${seen.length} requests`);
    await broken.lift();
    check(`${name} comes back by itself`, await until(async () => !(await failed()), 20_000));
  }
  await ctx.close();
}

/** A silent stream is reopened, every screen then loads again, and a tab on screen keeps the server awake. */
async function streamAndHeartbeat(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'stream' });
  await page.clock.install();
  await register(page, base);
  await signIn(page, 'Manager');
  await page.goto(`${base}/#/students`);
  await page.waitForSelector('table tbody tr');
  await pause(500);
  const seen = calls(page);
  await page.clock.fastForward(61_000); // longer than two of the server's pings, with nothing heard
  check('a stream that has gone silent is opened again', await until(() => count(seen, 'GET /api/events') === 1, 8000), seen.join(', '));
  check('after it reopens the screen loads again, since events were missed', await until(() => count(seen, 'GET /api/students') >= 1 && count(seen, 'GET /api/me') >= 1, 8000), seen.join(', '));
  await until(async () => await page.locator('.shell').count() === 1 && await page.locator('table tbody tr').count() > 0);
  await pause(1500);
  seen.length = 0;
  await page.clock.fastForward(4 * 60_000);
  check('a tab on screen asks the server the time every few minutes', await until(() => count(seen, 'GET /public/time') === 1, 5000), seen.join(', '));
  await until(async () => await page.locator('.shell').count() === 1 && await page.locator('table tbody tr').count() > 0);
  await pause(1500);
  await show(page, false);
  seen.length = 0;
  await page.clock.fastForward(4 * 60_000);
  await pause(1500);
  check('a hidden tab does not', count(seen, 'GET /public/time') === 0, seen.join(', '));
  check('through all of it the person stayed signed in on the same screen', await page.locator('.shell').count() === 1 && (await hash(page)) === '#/students');
  await ctx.close();
}

/** Tabs of one browser share its device and its session, so each follows what another does. */
async function tabs(browser, base) {
  const { ctx, page: one } = await visitor(browser, { name: 'tab one' });
  const two = await tab(ctx, 'tab two');
  await one.goto(base);
  await two.goto(base);
  await two.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")');
  // A third tab that cannot hear the others (a browser without BroadcastChannel), to prove the store is read again.
  const deaf = await tab(ctx, 'tab three');
  await deaf.addInitScript(() => { delete window.BroadcastChannel; });
  await deaf.goto(base);
  await deaf.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")');
  const deafCalls = calls(deaf);

  await one.click('button:has-text("Register this browser")');
  await one.waitForSelector('text=Work email');
  check('registering in one tab moves the other to the sign-in card at once', await two.waitForSelector('text=Work email', { timeout: 5000 }).then(() => true, () => false), await text(two, 'body'));
  await signIn(one, 'Manager');
  check('signing in in one tab signs the other in at once', await two.waitForSelector('.shell', { timeout: 5000 }).then(() => true, () => false), await text(two, 'body'));

  await deaf.click('button:has-text("Register this browser")');
  check('a tab that missed all that uses the browser\'s device instead of registering a second one', await deaf.waitForSelector('.shell', { timeout: 8000 }).then(() => true, () => false) && count(deafCalls, 'POST /api/gate/enrol') === 0, `${await text(deaf, 'body')} | ${deafCalls.join(', ')}`);
  await one.reload();
  check('and the first tab is still signed in afterwards', await one.waitForSelector('.shell', { timeout: 8000 }).then(() => true, () => false), await text(one, 'body'));
  await one.goto(`${base}/#/access-log?result=blocked`);
  await one.waitForSelector('.view .head h1');
  await pause(800);
  check('the server saw no session used from a different device', !/Session used from a different device/.test(await text(one, '.view')), await text(one, '.view'));

  await two.goto(`${base}/#/students`);
  await two.waitForSelector('table tbody tr');
  await one.click('.me');
  await one.click('[role="menu"] button:has-text("Sign out")');
  await one.waitForSelector('text=Work email');
  check('signing out in one tab takes the student list off the other at once', await two.waitForSelector('text=Work email', { timeout: 5000 }).then(() => true, () => false) && await two.locator('table tbody tr').count() === 0, await text(two, 'body'));
  check('after signing out the address is cleared for the next person', (await hash(one)) === '#/', await hash(one));
  await ctx.close();
}

/** A sign-out that did not reach the server says so and leaves the person signed in, as they still are. */
async function signOut(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'sign-out' });
  await register(page, base);
  await signIn(page, 'Counsellor');
  const fault = await inject(page, 'an HTML 502 page', (r) => new URL(r.url()).pathname === '/api/auth/logout');
  await page.click('.me');
  await page.click('[role="menu"] button:has-text("Sign out")');
  check('a sign-out that fails says so', await until(async () => (await text(page, '.toasts')).includes('Could not sign out. Try again.'), 5000), await text(page, '.toasts'));
  check('and does not pretend: the app stays, with one attempt made', await page.locator('.shell').count() === 1 && fault.seen.length === 1, fault.seen.join(', '));
  await fault.lift();
  if (await page.locator('[role="menu"] button:has-text("Sign out")').count() === 0) await page.click('.me'); // the menu stays open after a sign-out that failed
  await page.click('[role="menu"] button:has-text("Sign out")');
  check('signing out works once the server answers', await page.waitForSelector('text=Work email', { timeout: 8000 }).then(() => true, () => false));
  await page.reload();
  check('and the session is really gone', await page.waitForSelector('text=Work email', { timeout: 8000 }).then(() => true, () => false));
  await ctx.close();
}

/** A paused sample account in the demo is explained to the visitor, who did not cause it, and never as their fault. */
async function pausedAccounts(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'paused' });
  await register(page, base);
  const answer = (body) => (route) => route.fulfill({ status: 423, contentType: 'application/json', body: JSON.stringify(body) });
  const lifts = Date.now() + 7 * 60_000 - 5000;
  await page.route('**/api/auth/login', answer({ error: 'paused', liftsAt: lifts }));
  await page.click('.demo .chip:has-text("Counsellor")');
  await page.click('button:has-text("Sign in")');
  const said = async () => text(page, '.gate .err');
  check('a paused sample account: the sign-in card says what happened and when it lifts', await until(async () => /Someone using this sample account .* In the demo the pause lifts by itself in about 7 minutes\. The other sample accounts work now\./.test(await said()), 5000), await text(page, '.gate'));
  check('a paused sample account: the other accounts are one click away', await page.locator('.demo .chip').count() === 3 && await page.locator('button:has-text("Sign in")').isEnabled());
  await page.unroute('**/api/auth/login');
  await page.route('**/api/auth/login', answer({ error: 'paused' }));
  await page.click('button:has-text("Sign in")');
  check('without a time from the server it says "within a few minutes"', await until(async () => /lifts by itself within a few minutes/.test(await said()), 5000), await said());
  await page.fill('input[type=email]', 'someone@office.example');
  await page.click('button:has-text("Sign in")');
  check('any other paused account gets the card a real office sees', await page.waitForSelector('.gate h1:has-text("Your account is paused")', { timeout: 5000 }).then(() => true, () => false) && /A team lead has been alerted/.test(await text(page, '.gate')), await text(page, '.gate'));
  await page.unroute('**/api/auth/login');
  await page.click('button:has-text("Sign in again")');
  await page.waitForSelector('text=Work email');
  await signIn(page, 'Team lead');

  // Paused while working: the server ends the session and answers 423.
  await ctx.clearCookies();
  await page.route('**/api/students**', answer({ error: 'paused', liftsAt: lifts }));
  await page.goto(`${base}/#/students`);
  check('paused while working, on a sample account: the card says it is the shared account, not the visitor', await page.waitForSelector('.gate h1:has-text("This sample account is paused")', { timeout: 8000 }).then(() => true, () => false) && /in about 7 minutes/.test(await text(page, '.gate')), await text(page, 'body'));
  await page.unroute('**/api/students**');
  await page.click('button:has-text("Choose another account")');
  check('and leads back to the sign-in card', await page.waitForSelector('text=Work email', { timeout: 8000 }).then(() => true, () => false), await text(page, 'body'));
  await ctx.close();
}

/** A sign-in the server turns away as a device, when the device turns out to be fine, still gets an answer on the card. */
async function refusedSignIn(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'refused sign-in' });
  await register(page, base);
  const seen = calls(page);
  await page.route('**/api/auth/login', (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'perimeter', network: true, device: false }) }));
  await page.click('.demo .chip:has-text("Manager")');
  await page.click('button:has-text("Sign in")');
  check('a sign-in turned away as a device: the app checks where the browser stands', await until(() => count(seen, 'GET /api/gate') === 1, 5000), seen.join(', '));
  check('the device was fine after all: the card says to try again, and nothing else', await until(async () => (await text(page, '.gate-note')) === 'That did not go through. Try again.', 5000) && await page.locator('.gate .err').count() === 0 && await page.locator('button:has-text("Sign in")').isEnabled(), await text(page, '.gate'));
  await page.unroute('**/api/auth/login');
  await page.click('button:has-text("Sign in")');
  check('and trying again signs in', await page.waitForSelector('.shell', { timeout: 8000 }).then(() => true, () => false), await text(page, 'body'));
  await ctx.close();
}

/** Small things in the shared parts: Escape in a dialog, an apostrophe in a search, the nightly refresh, the cache. */
async function shared(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'shared parts' });
  await register(page, base);
  await signIn(page, 'Manager');

  await page.goto(`${base}/#/calendar`);
  await page.click('.head button:has-text("Session")');
  await page.waitForSelector('.dialog');
  await page.fill('.dialog input', 'Typed before the menu');
  await page.click('.dialog .btn.pick >> nth=0');
  await page.waitForSelector('[role="menu"]');
  await page.keyboard.press('Escape');
  check('Escape with a menu open in a dialog closes the menu only', await until(async () => await page.locator('[role="menu"]').count() === 0, 2000) && await page.locator('.dialog').count() === 1 && await page.inputValue('.dialog input') === 'Typed before the menu');
  await page.keyboard.press('Escape');
  check('a second Escape closes the dialog', await until(async () => await page.locator('.dialog').count() === 0, 2000));

  const answers = [];
  page.on('response', (r) => { const u = new URL(r.url()); if (u.pathname === '/api/students' && u.search.includes('Souza')) answers.push(`${r.status()} ${u.search}`); });
  await page.keyboard.press('Control+k');
  await page.waitForSelector('.palette');
  await page.locator('.palette input').pressSequentially("D'Souza", { delay: 40 });
  check('a search for D\'Souza is answered, not refused as an unregistered device', await until(() => answers.some((a) => a.startsWith('200 ') && a.includes('D%27Souza')), 5000) && !answers.some((a) => a.startsWith('403')), answers.join(' | '));
  check('and the app is still open behind it', await page.locator('.shell').count() === 1 && await page.locator('.gate').count() === 0);
  await page.keyboard.press('Escape');

  // The cache: a screen seen a moment ago paints at once when it is opened again, even if the server is slow now.
  await page.goto(`${base}/#/students`);
  await page.waitForSelector('table tbody tr');
  const first = await text(page, 'table tbody tr >> nth=0');
  await page.click('.nav a[data-nav="pipeline"]');
  await page.waitForSelector('.view .head h1:has-text("Pipeline")');
  const slow = await inject(page, HUNG, (r) => new URL(r.url()).pathname.startsWith('/api/students'));
  await page.click('.nav a[data-nav="students"]');
  check('going back to a screen shows what it had at once, while it refreshes', await until(async () => (await text(page, 'table tbody tr >> nth=0')) === first, 1500) && slow.seen.length > 0, `${await text(page, '.view')} | ${slow.seen.join(', ')}`);
  // Another record's address never shows this list or an earlier record while its own answer is on the way.
  await page.locator('table tbody tr td').first().click().catch(() => {});
  await page.evaluate(() => { location.hash = '#/student/not-a-record-seen-before'; });
  await pause(700);
  const shown = await text(page, '.main');
  check('a record that has not loaded yet shows nothing of another one', !shown.includes(first.slice(0, 12)), shown);
  await slow.lift();

  // The demo's nightly refresh replaces every record: the app goes to the role's first screen and says why.
  await page.goto(`${base}/#/students`);
  await page.waitForSelector('table tbody tr');
  await page.locator('table tbody tr td').first().click();
  await page.waitForSelector('.record');
  const seen = calls(page);
  await live(page, 'reset');
  check('when the sample data is refreshed the app returns to the first screen', await until(async () => (await hash(page)) === '#/overview', 3000) && await page.waitForSelector('.overview', { timeout: 5000 }).then(() => true, () => false), await hash(page));
  check('and says so in one line', (await text(page, '.toasts')).includes('The sample data was refreshed. You are back on your first screen.'), await text(page, '.toasts'));
  check('and loads everything again', await until(() => count(seen, 'GET /api/me') >= 1 && count(seen, 'GET /api/overview') >= 1, 3000), seen.join(', '));
  await ctx.close();
}

/** A fault while one screen is being drawn: a calm card in its place, the menu still works, and the fault is reported. */
async function boundary(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'a screen that fails' });
  await register(page, base);
  await signIn(page, 'Manager');
  await page.waitForSelector('.view .head h1');
  const reports = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/client-event') reports.push(r.postData() || ''); });
  // Every screen with a date on it now fails as it draws.
  await page.evaluate(() => {
    const proto = Intl.DateTimeFormat.prototype;
    window.__real = [Object.getOwnPropertyDescriptor(proto, 'format'), Object.getOwnPropertyDescriptor(proto, 'formatToParts')];
    const fail = () => { throw new Error('a fault made for this test'); };
    Object.defineProperty(proto, 'format', { get: () => fail, configurable: true });
    Object.defineProperty(proto, 'formatToParts', { value: fail, configurable: true, writable: true });
  });
  await page.click('.nav a[data-nav="calendar"]');
  check('a screen that fails shows a calm card with Reload, not a blank page', await page.waitForSelector('.main .load-error:has-text("This screen hit a problem")', { timeout: 5000 }).then(() => true, () => false) && await page.locator('.main button:has-text("Reload")').count() === 1, await text(page, 'body'));
  check('the menu is still there', await page.locator('.nav a').count() >= 8 && await page.locator('.shell').count() === 1);
  check('the fault is reported to the server, without what was on screen', await until(() => reports.some((b) => { try { const j = JSON.parse(b); return j.type === 'error' && j.detail === 'The calendar screen stopped: a fault made for this test'; } catch { return false; } }), 3000), reports.join(' | '));
  await page.evaluate(() => { Object.defineProperty(Intl.DateTimeFormat.prototype, 'format', window.__real[0]); Object.defineProperty(Intl.DateTimeFormat.prototype, 'formatToParts', window.__real[1]); });
  await page.click('.nav a[data-nav="pipeline"]');
  check('another screen opens from the menu as usual', await page.waitForSelector('.view .head h1:has-text("Pipeline")', { timeout: 5000 }).then(() => true, () => false), await text(page, '.main'));
  await page.click('.nav a[data-nav="calendar"]');
  check('and the screen that failed opens again once the fault is gone', await page.waitForSelector('.main .grid', { timeout: 5000 }).then(() => true, () => false) && await page.locator('.load-error').count() === 0, await text(page, '.main'));

  // A fault in the frame around every screen (here, the mark drawn behind student lists) cannot leave a blank page.
  await page.evaluate(() => { const real = window.encodeURIComponent; window.encodeURIComponent = (v) => { if (String(v).startsWith('<svg')) throw new Error('a fault made for this test'); return real(v); }; });
  await page.click('.nav a[data-nav="students"]');
  check('a fault in the frame of the app shows a card with Reload, never a blank page', await page.waitForSelector('.gate h1:has-text("EduCRM hit a problem")', { timeout: 5000 }).then(() => true, () => false) && await page.locator('button:has-text("Reload")').count() === 1, await text(page, 'body'));
  await page.click('button:has-text("Reload")');
  check('Reload brings the app back, still signed in', await page.waitForSelector('table tbody tr', { timeout: 10_000 }).then(() => true, () => false) && await page.locator('.shell').count() === 1, await text(page, 'body'));
  await ctx.close();
}

/** Losing the connection itself is the one case where the person is asked to look at it. */
async function offline(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'offline' });
  const fault = await inject(page, 'an HTML 502 page');
  await page.goto(base);
  await page.waitForSelector('.gate h1:has-text("EduCRM is starting")');
  await ctx.setOffline(true);
  check('offline at start-up: the card says so and asks to check the connection', await until(async () => (await text(page, '.gate h1')) === 'You are offline' && /Check the connection/.test(await text(page, '.gate')), 5000), await text(page, '.gate'));
  await fault.lift();
  await ctx.setOffline(false);
  check('back online: it carries on by itself', await page.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")', { timeout: 15_000 }).then(() => true, () => false), await text(page, 'body'));
  await page.click('button:has-text("Register this browser")');
  await page.waitForSelector('text=Work email');
  await signIn(page, 'Manager');
  await page.goto(`${base}/#/students`);
  await page.waitForSelector('table tbody tr');
  await ctx.setOffline(true);
  await page.click('.nav a[data-nav="pipeline"]');
  check('offline in the app: the banner says changes will not be saved', await until(async () => (await text(page, '.conn')) === 'You are offline. Changes will not be saved.', 15_000), await text(page, '.conn'));
  await ctx.setOffline(false);
  check('back online: the banner goes and the screen loads by itself', await until(async () => await page.locator('.conn').count() === 0, 20_000) && await page.waitForSelector('.view .head h1:has-text("Pipeline")', { timeout: 10_000 }).then(() => true, () => false), `${await text(page, '.conn')} | ${await text(page, '.main')}`);
  await ctx.close();
}

/** A browser whose clock is hours out still gets in, and dates on screen are the office's, not the browser's. */
async function clocks(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'wrong clock' });
  // 8 PM UTC is already tomorrow in India and still today in Los Angeles; it is also some hours away from the true time.
  const fake = new Date(); fake.setUTCHours(20, 0, 0, 0);
  await page.clock.install({ time: fake });
  const seen = calls(page);
  await register(page, base);
  await signIn(page, 'Manager');
  await page.goto(`${base}/#/students`);
  check(`a browser whose clock is ${Math.round(Math.abs(fake - Date.now()) / 60_000)} minutes out registers, signs in and loads data`, await page.waitForSelector('table tbody tr', { timeout: 8000 }).then(() => true, () => false), await text(page, 'body'));
  check('without one extra request for the time', count(seen, 'GET /public/time') === 0, seen.join(', '));
  seen.length = 0;
  await page.reload();
  check('and comes back with one start-up request, signed with the difference it kept', await page.waitForSelector('table tbody tr', { timeout: 8000 }).then(() => true, () => false) && count(seen, 'GET /api/gate') === 1 && count(seen, 'GET /public/time') === 0, seen.join(', '));
  const india = `${new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' }).format(fake)} ${new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', year: 'numeric' }).format(fake)}`;
  const mark = await page.evaluate(() => decodeURIComponent(document.querySelector('.wm').style.backgroundImage));
  check(`the date on the screen is the office's (${india}) in a browser set to ${TZ}`, mark.includes(india), mark.slice(-120));
  await ctx.close();
}

/** Outside the demo nothing about the demo is shown: a real office's first card is the one it always was. */
async function realOffice(browser) {
  const server = await serve(Number(process.env.PORT || 19705) + 1, { EDUCRM_DEMO: '0', EDUCRM_MANAGER_EMAIL: 'head@office.example' });
  try {
    const { ctx, page } = await visitor(browser, { name: 'real office' });
    await page.goto(server.base);
    await page.waitForSelector('.gate h1');
    check('a real office: the first card is the refusal it always was', (await text(page, '.gate h1')) === "This device can't open EduCRM" && /Attempt logged · .* · Ref \d+/.test(await text(page, '.gate footer')), await text(page, '.gate'));
    check('a real office: nothing about a demo, and no one-click registration', !/demo|reviewer/i.test(await text(page, '.gate')) && await page.locator('button:has-text("Register this browser")').count() === 0 && await page.locator('.gate button').count() === 1);
    await page.click('text=Enter an enrolment code');
    check('a real office: the code step offers no code', await page.locator('.demo').count() === 0 && await page.locator('text=Register device').count() === 1);
    await ctx.close();
  } finally { await server.end(); }
}

(async () => {
  const server = await serve();
  const browser = await chromium.launch();
  const parts = { startUp, liveUpdates, oneFailing, streamAndHeartbeat, tabs, signOut, pausedAccounts, refusedSignIn, shared, boundary, offline, clocks };
  try {
    for (const [name, run] of Object.entries(parts)) {
      if (process.env.ONLY && process.env.ONLY !== name) continue;
      await run(browser, server.base).catch((e) => check(`${name}: ran to the end`, false, e.message));
    }
    if (!process.env.ONLY || process.env.ONLY === 'realOffice') await realOffice(browser).catch((e) => check('realOffice: ran to the end', false, e.message));
  } finally { await browser.close(); await server.end(); }
  done();
})();
