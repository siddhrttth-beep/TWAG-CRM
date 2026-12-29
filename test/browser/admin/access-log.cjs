// The access log: a search waits for a pause in the typing and for two characters, the new "narrowed a search" entry
// is named in plain words, times are the office's in any browser zone, and a check that fails says so.
const { OFFICE, ELSEWHERE, open, visit, hold, fail, outage, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const AUDIT = /\/api\/audit\?/;
const two = (n) => String(n).padStart(2, '0');
// India time has no summer time: five and a half hours ahead of UTC all year.
const officeClock = (t) => { const d = new Date(t + 330 * 60_000); return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`; };
const column = (page, n) => page.$$eval(`.tbl tbody tr td:nth-child(${n})`, (cells) => cells.map((c) => c.innerText.replace(/\s+/g, ' ').trim()));

run('Access log', async () => {
  const india = await open('Manager', { zone: OFFICE });
  const abroad = await open('Manager', { zone: ELSEWHERE });

  await check('a search waits half a second after the last key, needs two characters, and is asked once', async () => {
    await visit(india, '/access-log'); await india.waitForSelector('.tbl tbody tr');
    const asked = [];
    const listen = (r) => { if (AUDIT.test(r.url())) asked.push({ at: Date.now(), q: new URL(r.url()).searchParams.get('q'), page: new URL(r.url()).searchParams.get('page') }); };
    india.on('request', listen);
    const box = india.locator('input[aria-label="Search the log"]');
    await box.evaluate((el) => el.addEventListener('input', () => { window.lastKey = Date.now(); }));
    await box.pressSequentially('V');
    await india.waitForTimeout(900);
    same(asked, [], 'requests for one character');
    await box.pressSequentially('ikram', { delay: 120 }); // each key well inside the half second
    const typed = await india.evaluate(() => window.lastKey);
    await india.waitForResponse((r) => AUDIT.test(r.url()) && r.url().includes('q=Vikram'));
    await india.waitForTimeout(700);
    same(asked.map((a) => [a.q, a.page]), [['Vikram', '1']], 'requests while typing a word');
    truthy(asked[0].at - typed >= 450 && asked[0].at - typed <= 1500, `the search left ${asked[0].at - typed} ms after the last key`);
    asked.length = 0;
    await box.fill('V'); // back under two characters: the whole log again, once
    await india.waitForResponse((r) => AUDIT.test(r.url()) && !r.url().includes('q='));
    await india.waitForTimeout(700);
    same(asked.map((a) => a.q), [null], 'requests after the search was cut back to one character');
    await box.fill('');
    await india.waitForTimeout(700);
    same(asked.length, 1, 'requests after the box was emptied');
    india.off('request', listen);
  });

  await check('the rows on screen stay, marked as busy, while another period loads', async () => {
    const before = await column(india, 1);
    const slow = await hold(india, 'GET', /^\/api\/audit\?.*days=7/);
    await india.locator('.filters button.pick', { hasText: 'Today' }).click();
    await india.click('[role="menu"] [role="menuitemradio"]:has-text("Last 7 days")');
    await india.waitForSelector('.card.scroll[aria-busy="true"]');
    same(await column(india, 1), before, 'the rows while the next ones are on their way');
    slow.release();
    await india.waitForSelector('.card.scroll[aria-busy="false"]');
    await slow.stop();
    truthy((await india.locator('.tbl tbody tr td:first-child small').count()) > 0, 'no date under the time when more than one day is listed');
  });

  await check('"students.refine" reads "Narrowed a search", and times are the office\'s in both zones', async () => {
    let body;
    const same7 = async (route) => {
      if (!body) {
        const real = await route.fetch();
        body = await real.json();
        body.rows.unshift({ ...body.rows[0], seq: body.rows[0].seq + 1, action: 'students.refine', detail: '"sharma" · 4 found', target: null, targetId: null });
        body.rows[1] = { ...body.rows[1], at: Date.UTC(2026, 11, 31, 18, 29, 59) }; // one second before midnight in the office, 10:29:59 AM in Los Angeles
        body.rows[2] = { ...body.rows[2], at: Date.UTC(2026, 11, 31, 18, 30, 0) }; // midnight, the first second of the office's new year
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    };
    for (const page of [india, abroad]) {
      await page.route(AUDIT, same7);
      await visit(page, '/overview'); await page.waitForSelector('.figures');
      await visit(page, '/access-log');
      await page.waitForSelector('.tbl tbody tr');
      await page.locator('.filters button.pick', { hasText: 'Today' }).click();
      await page.click('[role="menu"] [role="menuitemradio"]:has-text("Last 7 days")');
      await page.waitForSelector('.tbl tbody tr td:first-child small');
    }
    same((await column(india, 3))[0], 'Narrowed a search "sharma" · 4 found', 'the new entry');
    const [here, there] = [await column(india, 1), await column(abroad, 1)];
    same(there, here, 'the Time column in Los Angeles against India');
    same(there.map((t) => t.split(' ')[0]), body.rows.map((r) => officeClock(r.at)), 'the times against the office clock');
    same([there[1].split(' ')[0], there[2].split(' ')[0]], ['23:59:59', '00:00:00'], 'the two sides of midnight');
    truthy(/31/.test(there[1]) && /\b1\b/.test(there[2]) && !/31/.test(there[2]), `the dates beside midnight read "${there[1]}" and "${there[2]}"`);
    await shot(abroad, 'access-log-1440-day-los-angeles');
    for (const page of [india, abroad]) await page.unroute(AUDIT, same7);
  });

  await check('a check of the log that fails says so and can be tried again', async () => {
    const broken = await fail(india, 'POST', /^\/api\/audit\/verify$/);
    const button = india.locator('.head button.state');
    await button.click();
    await india.waitForSelector('.toast:has-text("Something went wrong")');
    await broken.stop();
    await india.waitForFunction(() => !document.querySelector('.head button.state').disabled);
    // The host's own error page is not an answer the app can read: it is told as plainly, and nothing is thrown.
    const down = await outage(india, 'POST', /^\/api\/audit\/verify$/, 'the host answers 502 with its own page');
    await button.click();
    await india.waitForSelector('.toast:has-text("Could not reach the server")');
    await down.stop();
    await india.waitForFunction(() => !document.querySelector('.head button.state').disabled);
    same(india.faults, [], 'script errors');
    const held = await hold(india, 'POST', /^\/api\/audit\/verify$/);
    await button.dblclick();
    await india.waitForTimeout(150);
    truthy(await button.isDisabled(), 'the check can be started again while it runs');
    held.release();
    await india.waitForSelector('.toast:has-text("Nothing was altered")');
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks');
  });

  await check('on a phone the filters wrap and the page does not scroll sideways', async () => {
    const phone = await open('Manager', { size: [390, 844], zone: ELSEWHERE });
    await visit(phone, '/access-log'); await phone.waitForSelector('.tbl tbody tr');
    same(await overflow(phone), { sideways: 0, out: [] }, 'sideways overflow');
    await shot(phone, 'access-log-390-day');
    same(phone.faults, [], 'errors');
  });

  await check('no script errors on the way', async () => { same([...india.faults, ...abroad.faults], [], 'errors'); });
});
