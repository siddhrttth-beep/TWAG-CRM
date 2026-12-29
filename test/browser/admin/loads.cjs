// A screen that could not load says so and offers another try. It is never drawn blank, as an empty list, or as
// "not found"; while it is still loading it keeps its heading and a quiet placeholder.
const { open, visit, hold, fail, outage, OUTAGES, mode, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const SCREENS = [
  { role: 'Manager', hash: '/overview', api: /^\/api\/overview$/, what: 'the overview', ready: '.figures', heading: /^Good / },
  { role: 'Manager', hash: '/team', api: /^\/api\/team$/, what: 'the team', ready: '.tbl tbody tr', heading: /^Team$/ },
  { role: 'Manager', hash: '/staff', api: /^\/api\/staff$/, what: 'the staff list', ready: '.tbl.staff tbody tr', heading: /^Staff$/ },
  { role: 'Manager', hash: '/devices', api: /^\/api\/admin\/security$/, what: 'the devices and limits', ready: '.tbl tbody tr', heading: /^Devices and limits$/ },
  { role: 'Manager', hash: '/setup', api: /^\/api\/admin\/setup$/, what: 'the setup checklist', ready: '.checklist .li', heading: /^Setup$/ },
  { role: 'Manager', hash: '/access-log', api: /^\/api\/audit\?/, what: 'the access log', ready: '.tbl tbody tr', heading: /^Access log$/, never: ['No entries'] },
  { role: 'Manager', hash: '/messages', api: /^\/api\/chat$/, what: 'your conversations', ready: '.people .li', heading: /^Team chat$/ },
  { role: 'Counsellor', hash: '/calendar', api: /^\/api\/calendar\?/, what: 'this week', ready: '.evt', heading: /^\w+ \d{4}$/, never: ['Nothing else this week'] },
];
/** Another screen, freshly loaded: a screen that was open a moment ago paints from memory, and a new page has none. */
const fresh = async (page) => { await visit(page, '/pipeline'); await page.reload(); await page.waitForSelector('.view .deal, .view .lane'); };
/** Try again, unless the screen came back by itself before the click. */
const tryAgain = (alert) => alert.locator('button', { hasText: 'Try again' }).click({ timeout: 1000 }).catch(() => {});
const heading = (page) => page.locator('.view .head h1').innerText().then((t) => t.replace(/\s+/g, ' ').trim());

run('First loads that fail', async () => {
  const pages = { Manager: await open('Manager'), Counsellor: await open('Counsellor') };
  const phone = await open('Manager', { size: [390, 844] });

  for (const s of SCREENS) {
    const page = pages[s.role];
    await check(`${s.hash}: a failed first load is said, with a way to try again that works`, async () => {
      await fresh(page);
      const broken = await fail(page, 'GET', s.api);
      await visit(page, s.hash);
      const alert = page.locator('.view .load-error');
      await alert.waitFor();
      truthy(s.heading.test(await heading(page)), `the heading is "${await heading(page)}"`);
      const said = (await alert.innerText()).replace(/\s+/g, ' ');
      truthy(said.startsWith(`Couldn't load ${s.what}`), `it says "${said}"`);
      truthy(!/server_error|undefined|null/.test(said), `a raw code reached the screen: "${said}"`);
      const text = await page.locator('.view').innerText();
      for (const lie of s.never || []) truthy(!text.includes(lie), `the screen also says "${lie}"`);
      truthy(broken.count() >= 1, 'the request was never made');
      await shot(page, `load-failed-1440-day-${s.hash.slice(1)}`);
      await broken.stop();
      await tryAgain(alert);
      await page.waitForSelector(s.ready);
      same(await page.locator('.view .load-error').count(), 0, 'the failure after a good load');
    });
    await check(`${s.hash}: while loading, the heading and a placeholder are there`, async () => {
      await fresh(page);
      const slow = await hold(page, 'GET', s.api);
      await visit(page, s.hash);
      // The calendar keeps its empty grid, drawn fainter, so the week does not jump when it arrives.
      await page.waitForSelector(s.hash === '/calendar' ? '.week.wait[aria-busy="true"]' : '.view [role="status"]');
      truthy(s.heading.test(await heading(page)), `the heading is "${await heading(page)}"`);
      const text = await page.locator('.view').innerText();
      for (const lie of s.never || []) truthy(!text.includes(lie), `the screen says "${lie}" before anything has arrived`);
      slow.release();
      await page.waitForSelector(s.ready);
      await slow.stop();
    });
  }

  for (const how of Object.keys(OUTAGES)) {
    await check(`when ${how}, every screen still says it could not load and recovers on Try again`, async () => {
      for (const s of SCREENS) {
        const page = pages[s.role];
        await fresh(page);
        const down = await outage(page, 'GET', s.api, how);
        await visit(page, s.hash);
        const alert = page.locator('.view .load-error');
        await alert.waitFor();
        const said = (await alert.innerText()).replace(/\s+/g, ' ');
        truthy(said.startsWith(`Couldn't load ${s.what}`) && !/Unexpected|JSON|token|fetch|undefined/i.test(said), `${s.hash} says "${said}"`);
        const text = await page.locator('.view').innerText();
        for (const lie of s.never || []) truthy(!text.includes(lie), `${s.hash} also says "${lie}"`);
        truthy(down.count() >= 1, `${s.hash}: the request was never made`);
        await down.stop();
        await tryAgain(alert);
        await page.waitForSelector(s.ready);
        same(page.faults, [], `script errors on ${s.hash}`);
      }
    });
  }

  const m = pages.Manager;
  await check('a conversation behind a failing host is not called "not available" either', async () => {
    for (const how of Object.keys(OUTAGES)) {
      await fresh(m); await visit(m, '/messages'); await m.waitForSelector('.people .li'); // a conversation opened before is shown from memory, so each round starts without one
      const down = await outage(m, 'GET', /^\/api\/chat\/[^/]+$/, how);
      await m.locator('.people .li', { hasText: 'Anita Kapoor' }).click();
      await m.waitForSelector('.thread-card .load-error');
      const said = (await m.locator('.thread-card').innerText()).replace(/\s+/g, ' ');
      truthy(said.startsWith("Couldn't load this conversation") && !said.includes('not available'), `when ${how} it says "${said}"`);
      await down.stop();
      await tryAgain(m.locator('.thread-card .load-error'));
      await m.waitForSelector('textarea[aria-label="Message"]');
    }
    same(m.faults, [], 'script errors');
  });

  await check('a conversation that failed to load is not called "not available"; one that does not exist is', async () => {
    await fresh(m); await visit(m, '/messages'); await m.waitForSelector('.people .li');
    const broken = await fail(m, 'GET', /^\/api\/chat\/[^/]+$/);
    await m.locator('.people .li').nth(1).click();
    await m.waitForSelector('.thread-card .load-error');
    const said = (await m.locator('.thread-card').innerText()).replace(/\s+/g, ' ');
    truthy(said.startsWith("Couldn't load this conversation") && !said.includes('not available'), `it says "${said}"`);
    await shot(m, 'load-failed-1440-day-conversation');
    await broken.stop();
    await tryAgain(m.locator('.thread-card .load-error'));
    await m.waitForSelector('.thread-card .composer textarea');
    await visit(m, '/messages/u_nobody');
    await m.waitForSelector('.thread-card .empty');
    truthy((await m.locator('.thread-card .empty').innerText()).startsWith('That conversation is not available'), 'a missing conversation is not said to be missing');
    same(await m.locator('.thread-card .load-error').count(), 0, 'a missing conversation offers to try again');
    await m.click('.thread-card .empty a:has-text("All conversations")');
    await m.waitForSelector('.thread-card.pick .empty:has-text("Choose a conversation")');
  });

  await check('the escalations card says when it could not load, on Team and on a counsellor\'s Today', async () => {
    for (const [page, hash] of [[m, '/team'], [pages.Counsellor, '/today']]) {
      await fresh(page);
      const broken = await fail(page, 'GET', /^\/api\/escalations$/);
      await visit(page, hash);
      const card = page.locator('.card', { hasText: 'Escalations' }).locator('.load-error');
      await card.waitFor();
      truthy((await card.innerText()).startsWith("Couldn't load the escalations"), 'the card does not say what failed');
      await broken.stop();
      await tryAgain(card);
      await card.waitFor({ state: 'detached' });
    }
  });

  await check('the access log keeps its filters and says so when a search fails, instead of showing the old rows', async () => {
    await visit(m, '/access-log'); await m.waitForSelector('.tbl tbody tr');
    const before = await m.locator('.tbl tbody tr').count();
    truthy(before > 0, 'needs rows to start from');
    const broken = await fail(m, 'GET', /^\/api\/audit\?.*q=/);
    await m.fill('input[aria-label="Search the log"]', 'Vikram');
    await m.waitForSelector('.card.scroll .load-error');
    same(await m.locator('.tbl tbody tr').count(), 0, 'rows from the earlier search still on screen');
    same(await m.inputValue('input[aria-label="Search the log"]'), 'Vikram', 'what was typed');
    await broken.stop();
    await tryAgain(m.locator('.card.scroll .load-error'));
    await m.waitForSelector('.tbl tbody tr');
    await m.fill('input[aria-label="Search the log"]', '');
  });

  await check('Setup: "Add a person" waits for the teams, opens complete, and says when they could not be loaded', async () => {
    const add = m.locator('.checklist button', { hasText: 'Add a person' });
    await fresh(m);
    const slow = await hold(m, 'GET', /^\/api\/staff$/);
    await visit(m, '/setup'); await add.waitFor();
    truthy(await add.isDisabled() && await add.getAttribute('aria-busy') === 'true', 'the button can be pressed before the teams have arrived');
    slow.release();
    await add.click(); // waits for the button, as a person would
    same(await m.locator('.dialog input[type="email"]').count(), 1, 'the form, in the dialog as it opens');
    await slow.stop();
    await m.keyboard.press('Escape');

    await fresh(m);
    const broken = await fail(m, 'GET', /^\/api\/staff$/);
    await visit(m, '/setup'); await add.waitFor();
    await add.click();
    await m.waitForSelector('.dialog .load-error');
    truthy((await m.locator('.dialog .load-error').innerText()).startsWith("Couldn't load the teams and roles"), 'what the dialog says');
    await broken.stop();
    await tryAgain(m.locator('.dialog .load-error'));
    await m.waitForSelector('.dialog input[type="email"]');
    await m.keyboard.press('Escape');
  });

  await check('on a phone, in day and night, a failed screen fits and can be read', async () => {
    for (const s of SCREENS.filter((x) => x.role === 'Manager')) {
      await fresh(phone);
      const broken = await fail(phone, 'GET', s.api);
      await visit(phone, s.hash);
      await phone.waitForSelector('.view .load-error');
      same(await overflow(phone), { sideways: 0, out: [] }, `${s.hash}: sideways overflow`);
      await shot(phone, `load-failed-390-day-${s.hash.slice(1)}`);
      if (s.hash === '/staff' || s.hash === '/overview') { await mode(phone, true); await shot(phone, `load-failed-390-night-${s.hash.slice(1)}`); await mode(phone, false); }
      await broken.stop();
      await phone.click('.view .load-error button');
      await phone.waitForSelector(s.ready);
    }
  });

  await check('no script errors on the way', async () => { same([...m.faults, ...pages.Counsellor.faults, ...phone.faults], [], 'errors'); });
});
