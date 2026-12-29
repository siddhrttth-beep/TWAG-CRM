// What a person sees when the host or the network fails between the browser and the server: each fault, in each of the
// four places it can strike. Nothing here may end on a blank page, a write is never sent twice, what was typed stays,
// and everything carries on by itself once the fault is gone.
// Usage: node test/browser/core/faults.cjs   (after `cd web && npm run build`)
const { chromium } = require('playwright');
const { serve } = require('./serve.cjs');
const { check, done, visitor, register, signIn, text, hash, until, inject, FAULTS, HUNG, SIGNED_OUT, WRITES } = require('./kit.cjs');

const NOT_ANSWERED = 'EduCRM is starting up and did not answer. Try again in a moment.';
const AT_THE_GATE = { 'a JSON 500': 'The server hit a problem. Try again in a moment.', [SIGNED_OUT]: 'You were signed out. Sign in to carry on.' };
const NOT_SAVED = {
  'an HTML 502 page': 'EduCRM is restarting, so that may not have been saved. Try again in a moment.',
  'an HTML 503 page': 'EduCRM is restarting, so that may not have been saved. Try again in a moment.',
  'a reply cut off half way': 'EduCRM is restarting, so that may not have been saved. Try again in a moment.',
  'a refused connection': 'The server could not be reached, so that may not have been saved. Try again.',
  'a JSON 500': 'The server hit a problem. Try again in a moment.',
  [HUNG]: 'The server took too long to answer, so that may not have been saved. Check before you try again.',
};
const blank = (page) => page.evaluate(() => !document.querySelector('#root')?.textContent?.trim());

/** A first visit while the server does not answer: the opening screen, then a card that says so and keeps trying. */
async function firstLoad(browser, base, kind, byHand) {
  const at = `${kind}, first load`;
  const { ctx, page } = await visitor(browser, { name: at });
  await page.clock.install();
  const fault = await inject(page, kind);
  await page.goto(base);
  check(`${at}: something is on the page at once`, !(await blank(page)));
  if (kind === HUNG) {
    await page.waitForSelector('.opening');
    await page.clock.fastForward(6000);
    check(`${at}: after a few seconds it says the server is waking up`, await until(async () => /waking up/.test(await text(page, '.opening-card'))), await text(page, '.opening-card'));
    await page.clock.fastForward(45_000);
  }
  const card = await page.waitForSelector('.gate h1:has-text("EduCRM is starting")', { timeout: 15_000 }).then(() => true, () => false);
  check(`${at}: the card says the server is starting, with Try again`, card && await page.locator('.gate button:has-text("Try")').count() === 1, await text(page, 'body'));
  check(`${at}: it does not blame the connection`, !/offline|connection/i.test(await text(page, '.gate')));
  check(`${at}: only the start-up request was made, not /api/me`, fault.seen.includes('GET /api/gate') && !fault.seen.includes('GET /api/me'), fault.seen.join(', '));
  await fault.lift();
  if (byHand) await page.click('.gate button:has-text("Try again")', { timeout: 60_000 }).catch(() => {}); else await page.clock.fastForward(13_000);
  const through = await page.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")', { timeout: 20_000 }).then(() => true, () => false);
  check(`${at}: it carries on ${byHand ? 'with Try again' : 'by itself'} once the server answers`, through, await text(page, 'body'));
  await ctx.close();
}

/** Registering and signing in while the server does not answer: a sentence on the card, nothing lost, nothing sent twice. */
async function atTheGate(browser, base, kind) {
  const at = `${kind}, at the gate`;
  const want = AT_THE_GATE[kind] || NOT_ANSWERED;
  const { ctx, page } = await visitor(browser, { name: at });
  await page.clock.install();
  await page.goto(base);
  await page.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")');
  const pass = async (press, busyLabel) => {
    const fault = await inject(page, kind, WRITES);
    await press();
    if (kind === HUNG) {
      check(`${at}: the button waits (${busyLabel})`, await until(async () => await page.locator(`.gate button:has-text("${busyLabel}")`).isDisabled().catch(() => false)));
      await page.clock.fastForward(7000);
      check(`${at}: a slow answer is said to be slow`, await until(async () => /slow to answer/.test(await text(page, '.conn'))), await text(page, '.conn'));
      await page.clock.fastForward(90_000);
    }
    const said = await until(async () => (await text(page, '.gate .err')) === want);
    check(`${at}: the card says "${want}"`, said, await text(page, '.gate'));
    check(`${at}: it was sent once`, fault.seen.length === 1, fault.seen.join(', '));
    await fault.lift();
    // The test moved this browser's clock forward; the app reads the server's clock again before it signs anything else.
    if (kind === HUNG) { const read = page.waitForResponse((r) => r.url().endsWith('/public/time') && r.ok(), { timeout: 30_000 }).catch(() => {}); await page.clock.fastForward(16_000); await read; }
  };
  await pass(() => page.click('button:has-text("Register this browser")'), 'Registering');
  check(`${at}: still on the first card, ready to try again`, await page.locator('button:has-text("Register this browser")').isEnabled());
  await page.click('button:has-text("Register this browser")');
  await page.waitForSelector('text=Work email');
  await page.click('.demo .chip:has-text("Manager")');
  await pass(() => page.click('button:has-text("Sign in")'), 'Signing in');
  check(`${at}: the email typed is still there`, await page.inputValue('input[type=email]') === 'manager@educrm.test');
  await page.click('button:has-text("Sign in")');
  check(`${at}: signing in works once the server answers`, await page.waitForSelector('.shell', { timeout: 15_000 }).then(() => true, () => false), await text(page, 'body'));
  await ctx.close();
}

/** A signed-in screen nobody is touching: the banner says what is on screen may be old, the rows stay, and it reloads by itself. */
async function idle(browser, base, kind) {
  const at = `${kind}, idle screen`;
  const { ctx, page } = await visitor(browser, { name: at });
  await page.clock.install();
  await register(page, base);
  await signIn(page, 'Manager');
  await page.goto(`${base}/#/students`);
  await page.waitForSelector('table tbody tr');
  const rows = await page.locator('table tbody tr').count();
  if (kind === SIGNED_OUT) {
    // The session is gone on the server's side (as after a wipe): the live stream finds out when it next reconnects.
    await ctx.clearCookies();
    await page.clock.fastForward(61_000);
    const out = await page.waitForSelector('text=Work email', { timeout: 20_000 }).then(() => true, () => false);
    check(`${at}: the sign-in card comes by itself, without a click`, out, await text(page, 'body'));
    check(`${at}: it says why`, (await text(page, '.gate-note')) === 'You were signed out. Sign in to carry on.', await text(page, '.gate'));
    check(`${at}: no student data is left on screen`, await page.locator('table tbody tr').count() === 0);
    await signIn(page, 'Manager');
    check(`${at}: signing in returns to the same screen`, (await hash(page)) === '#/students' && await page.waitForSelector('table tbody tr').then(() => true, () => false), await hash(page));
    return ctx.close();
  }
  const fault = await inject(page, kind);
  await page.clock.fastForward(4 * 60_000 + 500); // the heartbeat of a tab that is on screen
  if (kind === HUNG) { await until(async () => fault.seen.includes('GET /public/time')); await page.clock.fastForward(9000); }
  const banner = await until(async () => /Reconnecting\. This may be out of date\./.test(await text(page, '.conn')), 15_000);
  check(`${at}: a banner says the screen may be out of date`, banner, `${await text(page, '.conn')} | ${fault.seen.join(', ')}`);
  check(`${at}: the rows stay on screen`, await page.locator('table tbody tr').count() === rows && await page.locator('.gate').count() === 0);
  const reloads = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/api/students') reloads.push(r.url()); });
  await fault.lift();
  await page.clock.fastForward(16_000);
  check(`${at}: the banner goes by itself`, await until(async () => await page.locator('.conn').count() === 0, 30_000), await text(page, '.conn'));
  check(`${at}: the list is loaded again without a click`, await until(() => reloads.length > 0), `${reloads.length} reloads`);
  check(`${at}: still signed in, on the same screen`, await page.locator('.shell').count() === 1 && (await hash(page)) === '#/students' && await page.locator('table tbody tr').count() > 0);
  await ctx.close();
}

let phone = 5550100000;
/** A save while the server does not answer: it is not saved, it says so, what was typed stays, and it is never sent twice. */
async function saving(browser, base, kind) {
  const at = `${kind}, during a save`;
  const { ctx, page } = await visitor(browser, { name: at });
  await page.clock.install();
  await register(page, base);
  await signIn(page, 'Counsellor');
  await page.goto(`${base}/#/walk-ins`);
  await page.waitForSelector('.frontdesk');
  const name = `Fault Visitor ${++phone % 1000}`;
  await page.fill('.frontdesk input >> nth=0', name);
  await page.fill('.frontdesk input >> nth=1', String(phone));
  await page.check('.frontdesk input[type=checkbox]');
  if (kind === SIGNED_OUT) {
    await ctx.clearCookies();
    await page.click('.frontdesk .btn.primary');
    const out = await page.waitForSelector('text=Work email', { timeout: 15_000 }).then(() => true, () => false);
    check(`${at}: the sign-in card says the session ended`, out && (await text(page, '.gate-note')) === 'You were signed out. Sign in to carry on.', await text(page, 'body'));
    await signIn(page, 'Counsellor');
    check(`${at}: signing in returns to the form, not to the first screen`, (await hash(page)) === '#/walk-ins' && await page.waitForSelector('.frontdesk').then(() => true, () => false), await hash(page));
    return ctx.close();
  }
  const fault = await inject(page, kind);
  await page.click('.frontdesk .btn.primary');
  if (kind === HUNG) {
    await until(async () => fault.seen.includes('POST /api/students'));
    await page.clock.fastForward(7000);
    check(`${at}: a slow save is said to be slow`, await until(async () => /slow to answer/.test(await text(page, '.conn'))), await text(page, '.conn'));
    await page.clock.fastForward(90_000);
  }
  const said = await until(async () => (await text(page, '.frontdesk')).includes(NOT_SAVED[kind]), 15_000);
  check(`${at}: the form says "${NOT_SAVED[kind]}"`, said, await text(page, '.frontdesk'));
  check(`${at}: what was typed is still there`, await page.inputValue('.frontdesk input >> nth=0') === name);
  const sent = fault.seen.filter((s) => s === 'POST /api/students').length;
  check(`${at}: the save was sent once, never again by itself`, sent === 1, `${sent} times`);
  await fault.lift();
  await page.clock.fastForward(16_000);
  await until(async () => await page.locator('.conn').count() === 0, 30_000);
  check(`${at}: nothing was sent again when the server came back`, fault.seen.filter((s) => s === 'POST /api/students').length === 1);
  await page.click('.frontdesk .btn.primary');
  check(`${at}: saving again works`, await page.waitForSelector('text=is registered', { timeout: 15_000 }).then(() => true, () => false), await text(page, '.frontdesk'));
  check(`${at}: the visitor is on the list once`, await until(async () => await page.locator(`.desk-side .li:has-text("${name}")`).count() === 1), `${await page.locator(`.desk-side .li:has-text("${name}")`).count()} times`);
  await ctx.close();
}

/** Before the script has arrived (a slow line, or a script that fails to load) the page is not white. */
async function beforeTheScript(browser, base) {
  const { ctx, page } = await visitor(browser, { name: 'before the script' });
  await page.route('**/assets/main-*.js', (route) => route.abort());
  await page.goto(base);
  check('before the script arrives: the opening screen is in the page itself', (await text(page, '#root .opening-card')).startsWith('Opening EduCRM') && await page.locator('#root .opening img').isVisible());
  check('before the script arrives: the page is not white', await page.evaluate(() => getComputedStyle(document.querySelector('.opening')).backgroundImage.includes('gradient')));
  check('before the script arrives: the slow-line hint waits its turn', await page.evaluate(() => getComputedStyle(document.querySelector('.opening-late')).visibility) === 'hidden');
  // The script never comes (a restart cut it off): after fifteen seconds the page itself offers a way out.
  await page.waitForTimeout(15_500);
  check('the script never arrives: the page says so and offers a link that reloads it', await page.locator('.opening-late').isVisible() && await page.locator('.opening-late a[href="/"]').isVisible(), await text(page, '#root'));
  await page.unroute('**/assets/main-*.js');
  await page.click('.opening-late a');
  check('the link loads the app', await page.waitForSelector('.gate h1', { timeout: 10_000 }).then(() => true, () => false), await text(page, 'body'));
  await ctx.close();
}

(async () => {
  const server = await serve();
  const browser = await chromium.launch();
  try {
    await beforeTheScript(browser, server.base);
    let n = 0;
    for (const kind of Object.keys(FAULTS)) {
      if (process.env.ONLY && !kind.includes(process.env.ONLY)) continue;
      for (const [name, run] of [['first', () => firstLoad(browser, server.base, kind, n++ % 2 === 1)], ['gate', () => atTheGate(browser, server.base, kind)], ['idle', () => idle(browser, server.base, kind)], ['save', () => saving(browser, server.base, kind)]]) {
        if (process.env.PLACE && process.env.PLACE !== name) continue;
        await run().catch((e) => check(`${kind}, ${name}: ran to the end`, false, e.message));
      }
    }
  } finally { await browser.close(); await server.end(); }
  done();
})();
