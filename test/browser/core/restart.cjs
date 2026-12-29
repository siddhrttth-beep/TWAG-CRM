// The demo host starts from an empty disk after every stop: registered devices, sessions and data are all gone, and
// the sample data comes back with new ids. This really stops the server, deletes its data folder and starts it again,
// and checks what each kind of visitor then sees. Nobody may be told their device cannot open EduCRM, nobody may be
// left looking at old data as if it were live, and one sign-in must be all it costs.
// Usage: node test/browser/core/restart.cjs   (after `cd web && npm run build`)
const { chromium } = require('playwright');
const { serve } = require('./serve.cjs');
const { check, done, visitor, tab, register, signIn, text, hash, until } = require('./kit.cjs');

const RESTARTED = 'The demo server restarted, so sign in again. Sample data is fresh.';
const REFUSAL = "This device can't open EduCRM";
// Keeps every headline a card has shown in this tab, so a refusal that only flashed by is still caught.
const watch = () => {
  window.__headlines = [];
  new MutationObserver(() => { const t = document.querySelector('.gate h1')?.textContent; if (t && window.__headlines.at(-1) !== t) window.__headlines.push(t); }).observe(document, { childList: true, subtree: true, characterData: true });
};
const headlines = (page) => page.evaluate(() => window.__headlines);
const signInCard = (page, ms = 45_000) => page.waitForSelector('text=Work email', { timeout: ms }).then(() => true, () => false);

(async () => {
  const server = await serve();
  const browser = await chromium.launch();
  try {
    // Before the stop: an open list (with a second tab of the same browser), an open record, two browsers that have
    // closed their tab, and one that got as far as the sign-in card.
    const list = await visitor(browser, { name: 'open list', init: watch });
    await register(list.page, server.base);
    await signIn(list.page, 'Manager');
    await list.page.goto(`${server.base}/#/students`);
    await list.page.waitForSelector('table tbody tr');
    const second = await tab(list.ctx, 'second tab');
    await second.goto(`${server.base}/#/pipeline`);
    await second.waitForSelector('.shell');

    const record = await visitor(browser, { name: 'open record', init: watch });
    await register(record.page, server.base);
    await signIn(record.page, 'Team lead');
    await record.page.goto(`${server.base}/#/students`);
    await record.page.locator('table tbody tr td').first().click();
    await record.page.waitForSelector('.record');
    const oldAddress = await hash(record.page);

    const returning = await visitor(browser, { name: 'returning browser', init: watch });
    await register(returning.page, server.base);
    await signIn(returning.page, 'Counsellor');
    await returning.page.close();

    const unlucky = await visitor(browser, { name: 'returning browser, registration refused', init: watch });
    await register(unlucky.page, server.base);
    await unlucky.page.close();

    const waiting = await visitor(browser, { name: 'at the sign-in card', init: watch });
    await register(waiting.page, server.base);
    await waiting.page.click('.demo .chip:has-text("Manager")');

    await server.stop();
    check('while the server is down: the open list says it may be out of date', await until(async () => /Reconnecting\. This may be out of date\./.test(await text(list.page, '.conn')), 20_000), await text(list.page, '.conn'));
    check('while the server is down: the rows stay, and no card takes the screen', await list.page.locator('table tbody tr').count() > 0 && await list.page.locator('.gate').count() === 0);
    server.wipe();
    await server.start();

    // The open list: by itself to the sign-in card, with one line that says why.
    check('open list: the sign-in card comes by itself', await signInCard(list.page), await text(list.page, 'body'));
    check('open list: it says the demo server restarted', (await text(list.page, '.gate-note')) === RESTARTED, await text(list.page, '.gate'));
    check('open list: the old rows are gone from the screen', await list.page.locator('table tbody tr').count() === 0);
    check('open list: it was never told the device cannot open EduCRM', !(await headlines(list.page)).includes(REFUSAL), (await headlines(list.page)).join(' > '));
    check('open list: the browser kept its name', /Office device · Reviewer laptop/.test(await text(list.page, '.gate')), await text(list.page, '.gate'));
    check('second tab: it follows to the sign-in card, with the same line', await signInCard(second) && (await text(second, '.gate-note')) === RESTARTED, await text(second, 'body'));
    await signIn(list.page, 'Manager');
    check('open list: one sign-in returns to the same screen, with fresh rows', (await hash(list.page)) === '#/students' && await list.page.waitForSelector('table tbody tr').then(() => true, () => false), await hash(list.page));
    check('second tab: it is signed in at once, where it was', await second.waitForSelector('.shell', { timeout: 10_000 }).then(() => true, () => false) && (await hash(second)) === '#/pipeline', await hash(second));
    check('second tab: it was never told the device cannot open EduCRM', !(await headlines(second)).includes(REFUSAL), (await headlines(second)).join(' > '));

    // The open record no longer exists: the list it came from is the nearest thing that does.
    check('open record: the sign-in card comes by itself, with the line', await signInCard(record.page) && (await text(record.page, '.gate-note')) === RESTARTED, await text(record.page, 'body'));
    check('open record: its address was kept until sign-in', (await hash(record.page)) === oldAddress, await hash(record.page));
    await signIn(record.page, 'Team lead');
    check('open record: after sign-in it opens the students list, not a record that is gone', (await hash(record.page)) === '#/students' && await record.page.waitForSelector('table tbody tr').then(() => true, () => false), `${await hash(record.page)} ${await text(record.page, '.view')}`);
    check('open record: it was never told the device cannot open EduCRM', !(await headlines(record.page)).includes(REFUSAL), (await headlines(record.page)).join(' > '));

    // A browser that comes back later.
    const back = await tab(returning.ctx, 'returning browser');
    await back.goto(server.base);
    check('returning browser: straight to the sign-in card, with the line', await signInCard(back) && (await text(back, '.gate-note')) === RESTARTED, await text(back, 'body'));
    check('returning browser: it was never told the device cannot open EduCRM', !(await headlines(back)).includes(REFUSAL), (await headlines(back)).join(' > '));
    await signIn(back, 'Counsellor');
    check('returning browser: one sign-in and it is on its first screen', (await hash(back)) === '#/today', await hash(back));

    // The same, when registering again is refused (a room of people can use up the ten registrations an address is
    // allowed in ten minutes): one try, no loop, and a card that offers the way in.
    const tries = [];
    const again = await tab(unlucky.ctx, 'returning browser, registration refused');
    const refuse = (route) => { tries.push(Date.now()); return route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"slow_down"}' }); };
    await again.route('**/api/gate/enrol', refuse);
    await again.goto(server.base);
    check('registration refused: the demo welcome card, not the refusal', await again.waitForSelector('.gate h1:has-text("Welcome to the EduCRM demo")', { timeout: 15_000 }).then(() => true, () => false), await text(again, 'body'));
    await again.waitForTimeout(4000);
    check('registration refused: it was tried once, not in a loop', tries.length === 1, `${tries.length} tries`);
    await again.unroute('**/api/gate/enrol', refuse);
    await again.click('button:has-text("Register this browser")');
    check('registration refused: one click registers it once the server allows', await signInCard(again, 15_000), await text(again, 'body'));

    // Someone who had the sign-in card open the whole time presses Sign in.
    await waiting.page.click('button:has-text("Sign in")');
    check('at the sign-in card: the line appears instead of an error', await until(async () => (await text(waiting.page, '.gate-note')) === RESTARTED, 15_000) && await waiting.page.locator('.gate .err').count() === 0, await text(waiting.page, '.gate'));
    check('at the sign-in card: what was typed is still there', await waiting.page.inputValue('input[type=email]') === 'manager@educrm.test');
    check('at the sign-in card: it was never told the device cannot open EduCRM', !(await headlines(waiting.page)).includes(REFUSAL), (await headlines(waiting.page)).join(' > '));
    await waiting.page.click('button:has-text("Sign in")');
    check('at the sign-in card: the second press signs in', await waiting.page.waitForSelector('.shell', { timeout: 15_000 }).then(() => true, () => false), await text(waiting.page, 'body'));

    // Each browser registered itself again exactly once: five browsers, five devices, whatever the number of tabs.
    await waiting.page.goto(`${server.base}/#/devices`);
    await waiting.page.waitForSelector('tr:has-text("Reviewer laptop")');
    const devices = await waiting.page.locator('tr:has-text("Reviewer laptop")').count();
    check('five browsers are five devices after the restart, however many tabs they had', devices === 5, `${devices} devices`);
  } finally { await browser.close(); await server.end(); }
  done();
})();
