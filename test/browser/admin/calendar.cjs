// The calendar: one week drawn the same in any browser time zone, a grid that grows to hold its sessions, session
// details that stay on the screen of a phone, and a session that can be moved, set back, and refused a clashing time.
const { OFFICE, ELSEWHERE, open, visit, call, hold, fail, mode, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const MIN = 60_000, HOUR_PX = 72;
const CALENDAR = /\/api\/calendar\?/;
// The office is on India time, which has no summer time: five and a half hours ahead of UTC all year.
const SHIFT = 330 * MIN;
const wall = (t) => { const d = new Date(t + SHIFT); return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), weekday: d.getUTCDay() }; };
const instant = (year, month, day, hour = 0, minute = 0) => Date.UTC(year, month - 1, day, hour, minute) - SHIFT;
const monday = (t) => { const p = wall(t); return instant(p.year, p.month, p.day - ((p.weekday + 6) % 7)); };
const label = (hour, minute) => `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;

/** What the week looks like, in terms that do not depend on the window: which column, which line, how tall. */
const layout = (page) => page.evaluate(() => {
  const text = (el) => el.innerText.replace(/\s+/g, ' ').trim();
  return {
    title: text(document.querySelector('.head h1')),
    days: [...document.querySelectorAll('.week-h > div')].slice(1).map((d) => `${d.firstChild.textContent} ${d.querySelector('b').textContent}`),
    hours: [...document.querySelectorAll('.hours > div:not(.t)')].map((d) => d.textContent.trim()),
    month: [...document.querySelectorAll('.mini-g button')].map((b) => `${b.getAttribute('aria-label')}|${b.className.replace(/\s*now/, '')}`),
    blocks: [...document.querySelectorAll('.daycol')].flatMap((col, day) => [...col.querySelectorAll('.evt')].map((e) => ({ day, top: parseFloat(e.style.top), height: parseFloat(e.style.height), title: e.title }))),
  };
});
/** Every block inside its own day column, and no two blocks of a column on top of each other. */
const faults = (page) => page.evaluate(() => {
  const out = [];
  for (const col of document.querySelectorAll('.daycol')) {
    const c = col.getBoundingClientRect();
    const boxes = [...col.querySelectorAll('.evt')].map((e) => [e.title, e.getBoundingClientRect()]);
    for (const [title, b] of boxes) if (b.top < c.top - 0.5 || b.bottom > c.bottom + 0.5 || b.left < c.left - 0.5 || b.right > c.right + 0.5) out.push(`outside its column: ${title}`);
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const [a, b] = [boxes[i][1], boxes[j][1]];
      if (a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5) out.push(`drawn over each other: ${boxes[i][0]} and ${boxes[j][0]}`);
    }
  }
  return out;
});
const week = async (page, steps) => {
  for (let i = 0; i < Math.abs(steps); i++) {
    const loaded = page.waitForResponse((r) => r.url().includes('/api/calendar'));
    await page.click(`button[aria-label="${steps > 0 ? 'Next' : 'Previous'} week"]`);
    await loaded;
  }
  await page.waitForSelector('.week:not(.wait)');
};
const choose = async (page, field, text) => {
  await page.locator('.dialog .field', { hasText: field }).locator('button.pick').click();
  await page.locator('[role="menu"] [role="menuitemradio"]').filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).first().click();
};
const queue = (page) => page.evaluate(() => window.dispatchEvent(new CustomEvent('educrm', { detail: { event: 'queue', data: {} } })));

run('Calendar', async () => {
  const india = await open('Counsellor', { zone: OFFICE });
  const abroad = await open('Counsellor', { zone: ELSEWHERE });
  const thisWeek = monday(Date.now());
  let rows = [];

  await check('the week is drawn the same in India and in Los Angeles', async () => {
    const answer = india.waitForResponse((r) => r.url().includes('/api/calendar'));
    await visit(india, '/calendar'); await india.waitForSelector('.evt');
    rows = (await (await answer).json()).rows;
    await visit(abroad, '/calendar'); await abroad.waitForSelector('.evt');
    truthy((await abroad.evaluate(() => new Date().getTimezoneOffset())) > 0, 'the second browser is not west of UTC');
    const [a, b] = [await layout(india), await layout(abroad)];
    truthy(a.blocks.length >= 5, `expected the sample week to have sessions, saw ${a.blocks.length}`);
    same(b, a, 'the Los Angeles browser against the India one');
    await shot(india, 'calendar-1440-day-india'); await shot(abroad, 'calendar-1440-day-los-angeles');
  });

  await check('every session sits on the line of its office time, inside the grid', async () => {
    const seen = await layout(abroad);
    const first = Number(seen.hours[0].split(' ')[0]) % 12 + (seen.hours[0].endsWith('PM') ? 12 : 0);
    const want = rows.map((r) => { const p = wall(r.startAt); return { day: (p.weekday + 6) % 7, top: (p.hour + p.minute / 60 - first) * HOUR_PX + 1 }; });
    const key = (x) => `${x.day}:${x.top}`;
    same(seen.blocks.map(key).sort(), want.map(key).sort(), 'column and line of each block');
    same(await faults(abroad), [], 'blocks out of place');
    same(seen.days.length, rows.some((r) => wall(r.startAt).weekday === 0) ? 7 : 6, 'day columns');
  });

  // Three weeks on, where the sample data has nothing, book a Sunday, a 6:15 AM and a 9:30 PM session.
  const far = wall(thisWeek + 21 * 24 * 60 * MIN + 12 * 60 * MIN);
  const day = (n, hour, minute) => instant(far.year, far.month, far.day + n, hour, minute);
  const students = [...new Set(rows.map((r) => r.studentId))];
  await check('a Sunday column and earlier and later hours appear only for the week that needs them', async () => {
    truthy(students.length >= 3, 'needs three students with sessions');
    for (const [i, startAt, minutes] of [[0, day(6, 11, 0), 30], [1, day(1, 6, 15), 30], [2, day(2, 21, 30), 60]]) {
      const made = await call(india, 'POST', '/api/appointments', { studentId: students[i], kind: 'video', minutes, startAt });
      same(made.status, 200, 'booking a session for the check');
    }
    for (const page of [india, abroad]) { await week(page, 3); await page.waitForFunction(() => document.querySelectorAll('.evt').length === 3); }
    const [a, b] = [await layout(india), await layout(abroad)];
    same(b, a, 'the Los Angeles browser against the India one');
    same(a.days.length, 7, 'day columns');
    truthy(a.days[6].startsWith('Sun'), `the seventh column is ${a.days[6]}`);
    same([a.hours[0], a.hours[a.hours.length - 1]], ['6 AM', '10 PM'], 'first and last hour');
    same(a.blocks.map((x) => `${x.day}:${x.top}`).sort(), ['1:19', '2:1117', '6:361'], 'column and line of each block');
    same(await faults(india), [], 'blocks out of place');
    same(await india.evaluate(() => { const g = document.querySelector('.daycol'); return [g.offsetHeight, document.querySelectorAll('.hours > div:not(.t)').length]; }), [17 * HOUR_PX, 17], 'grid height and hour labels');
    await shot(india, 'calendar-1440-day-sunday-and-long-hours');
    await week(india, 1);
    const plain = await layout(india);
    same([plain.days.length, plain.hours[0], plain.hours[plain.hours.length - 1], plain.blocks.length], [6, '9 AM', '5 PM', 0], 'an ordinary week');
    await week(india, -1);
  });

  await check('sessions at the same time are drawn side by side', async () => {
    const extra = [0, 15, 30].map((minute, i) => ({ id: `side${i}`, kind: 'call', startAt: day(3, 10, minute), minutes: 45, status: 'booked', place: null, studentId: students[0], name: `Side ${i}`, course: null }));
    const handler = async (route) => { const real = await route.fetch(); const body = await real.json(); await route.fulfill({ response: real, json: { rows: [...body.rows, ...extra] } }); };
    await india.route(CALENDAR, handler);
    await queue(india);
    await india.waitForFunction(() => document.querySelectorAll('.evt').length === 6);
    same(await faults(india), [], 'blocks out of place');
    const widths = await india.$$eval('.evt.shared', (els) => els.map((e) => Math.round(e.getBoundingClientRect().width / e.parentElement.getBoundingClientRect().width * 100)));
    truthy(widths.length === 3 && widths.every((w) => w >= 28 && w <= 34), `three blocks a third of the column each, saw ${widths}`);
    await shot(india, 'calendar-1440-day-side-by-side');
    await india.unroute(CALENDAR, handler);
    await queue(india);
    await india.waitForFunction(() => document.querySelectorAll('.evt').length === 3);
  });

  await check('a click on an empty line opens a new session at that office time, whatever the browser zone', async () => {
    for (const page of [india, abroad]) {
      const col = page.locator('.daycol').nth(3); // Thursday of the far week, which is empty
      await col.click({ position: { x: 20, y: (14.25 - 6) * HOUR_PX + 4 } }); // the grid starts at 6 AM this week
      await page.waitForSelector('.dialog');
      const time = await page.locator('.dialog .field', { hasText: 'Time' }).locator('button.pick').innerText();
      same(time.trim(), '2:15 PM', 'the time the dialog opens on');
      await page.keyboard.press('Escape');
      await page.waitForSelector('.dialog', { state: 'detached' });
    }
  });

  await check('details open beside the session, with Move, Done and Cancel, and close on Escape or a click away', async () => {
    await india.locator('.evt').first().click();
    const box = await india.locator('.pop').boundingBox();
    truthy(box.x >= 216 && box.x + box.width <= 1440 && box.y >= 0 && box.y + box.height <= 900, `details outside the window: ${JSON.stringify(box)}`);
    same(await india.locator('.pop .btn').allInnerTexts(), ['Open student', 'Move', 'Done', 'Cancel'], 'actions');
    await shot(india, 'calendar-1440-day-details');
    await india.keyboard.press('Escape');
    same(await india.locator('.pop').count(), 0, 'details after Escape');
    await india.locator('.evt').first().click();
    await india.locator('.head h1').click();
    same(await india.locator('.pop').count(), 0, 'details after a click away');
    for (const i of [0, 1, 2]) { // the lowest and the latest sessions too
      await india.locator('.evt').nth(i).click();
      const b = await india.locator('.pop').boundingBox();
      const card = await india.locator('.week').boundingBox();
      truthy(b.x >= card.x - 1 && b.x + b.width <= card.x + card.width + 1, `details of session ${i} leave the calendar card sideways`);
      await india.keyboard.press('Escape');
    }
  });

  // From here on the Los Angeles browser does the work, so every time it sends is made far from the office zone.
  const target = day(4, 15, 30); // Friday 3:30 PM of the far week
  await check('a session is moved to another day and time, from a browser in another zone', async () => {
    await abroad.locator('.evt').nth(1).click(); // the Wednesday 9:30 PM session
    await abroad.click('.pop button:has-text("Move")');
    await abroad.waitForSelector('.dialog');
    truthy(await abroad.locator('.dialog button.primary').isDisabled(), 'Move session is offered before anything changed');
    const p = wall(target);
    const dayText = await abroad.evaluate((t) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(t), target);
    await choose(abroad, 'Date', dayText);
    await choose(abroad, 'Time', label(p.hour, p.minute));
    await shot(abroad, 'calendar-1440-day-move');
    const sent = abroad.waitForRequest((r) => r.method() === 'PATCH' && r.url().includes('/api/appointments/'));
    await abroad.click('.dialog button.primary');
    same((await sent).postDataJSON(), { startAt: target }, 'what was sent');
    await abroad.waitForSelector('.dialog', { state: 'detached' });
    await abroad.waitForFunction((top) => [...document.querySelectorAll('.daycol')][4]?.querySelector('.evt')?.style.top === top, `${(15.5 - 6) * HOUR_PX + 1}px`);
    truthy((await abroad.locator('.toast').allInnerTexts()).some((t) => /^Moved to .*3:30 PM\.$/.test(t)), 'no "Moved to" message');
    await india.waitForFunction(() => [...document.querySelectorAll('.daycol')][4]?.querySelectorAll('.evt').length === 1); // the other browser follows by itself
    same((await layout(india)).blocks, (await layout(abroad)).blocks, 'both browsers after the move');
  });

  await check('a time that clashes is explained beside the choice and nothing typed is lost', async () => {
    // The clash rule for a moved session is being added on the server; until it is there the refusal is played here.
    const refusal = await fail(abroad, 'PATCH', /^\/api\/appointments\//, 409, 'slot_taken');
    await abroad.locator('.evt').nth(0).click(); // the Tuesday 6:15 AM session
    await abroad.click('.pop button:has-text("Move")');
    await choose(abroad, 'Time', '3:30 PM');
    await abroad.click('.dialog button.primary');
    await abroad.waitForSelector('.dialog .err');
    same(await abroad.locator('.dialog .err').innerText(), 'That time overlaps another session.', 'the reason');
    same(await abroad.locator('.dialog .field', { hasText: 'Time' }).locator('button.pick').innerText(), '3:30 PM', 'the time that was chosen');
    same(await abroad.locator('.toast', { hasText: 'overlaps' }).count(), 0, 'a second copy of the reason as a toast');
    truthy(await abroad.locator('.dialog button.primary').isEnabled(), 'the button did not come back after the refusal');
    await shot(abroad, 'calendar-1440-day-move-clash');
    await choose(abroad, 'Time', '4:30 PM');
    same(await abroad.locator('.dialog .err').count(), 0, 'the reason after another time was chosen');
    await refusal.stop();
    await abroad.keyboard.press('Escape');
    await abroad.waitForSelector('.dialog', { state: 'detached' });
    same((await layout(abroad)).blocks.map((x) => `${x.day}:${x.top}`).sort(), ['1:19', '4:685', '6:361'], 'the sessions after a refused move');
  });

  await check('a time that has passed cannot be chosen', async () => {
    if (wall(Date.now()).hour < 9) return; // before the first time on the list has passed there is nothing to refuse
    await week(abroad, -3);
    try {
      const upcoming = abroad.locator('.evt:not(.done)');
      truthy(await upcoming.count(), 'needs a session that is not done');
      await upcoming.first().click();
      await abroad.click('.pop button:has-text("Move")');
      const today = await abroad.evaluate((t) => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' }).format(t), Date.now());
      await choose(abroad, 'Date', `Today, ${today}`);
      await choose(abroad, 'Time', '8:00 AM');
      same(await abroad.locator('.dialog .err').innerText(), 'Choose a time in the future.', 'the reason');
      truthy(await abroad.locator('.dialog button.primary').isDisabled(), 'Move session can be pressed for a time that has passed');
    } finally {
      await abroad.keyboard.press('Escape');
      await week(abroad, 3);
    }
  });

  await check('Done is sent once on a double click, and Not done sets it back', async () => {
    const held = await hold(abroad, 'PATCH', /^\/api\/appointments\//);
    await abroad.locator('.evt').nth(0).click();
    await abroad.locator('.pop button:has-text("Done")').dblclick();
    await abroad.waitForFunction(() => document.querySelector('.pop button[aria-busy="true"]'));
    truthy(await abroad.locator('.pop button:has-text("Cancel")').isDisabled(), 'Cancel can be pressed while Done is on its way');
    await shot(abroad, 'calendar-1440-day-details-busy');
    held.release();
    await abroad.waitForSelector('.evt.done');
    await held.stop();
    same(held.sent, [{ status: 'done' }], 'what was sent');
    await abroad.locator('.evt.done').click();
    same(await abroad.locator('.pop .btn').allInnerTexts(), ['Open student', 'Not done'], 'actions of a done session');
    const sent = abroad.waitForRequest((r) => r.method() === 'PATCH');
    await abroad.click('.pop button:has-text("Not done")');
    same((await sent).postDataJSON(), { status: 'booked' }, 'what was sent');
    await abroad.waitForSelector('.evt.done', { state: 'detached' });
    same(await abroad.locator('.evt').count(), 3, 'sessions after Not done');
  });

  await check('a session that has gone from the server is let go of calmly', async () => {
    // As after the nightly rebuild of the demo data: the session on screen no longer exists.
    const gone = await fail(abroad, 'PATCH', /^\/api\/appointments\//, 404, 'not_found');
    await abroad.locator('.evt').nth(0).click();
    await abroad.click('.pop button:has-text("Done")');
    await abroad.waitForSelector('.toast:has-text("That session is no longer on the calendar.")');
    same(await abroad.locator('.pop').count(), 0, 'details still open');
    same(await abroad.locator('.toast', { hasText: 'no longer exists' }).count(), 0, 'the raw refusal as a toast');
    await gone.stop();
    const handler = (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"rows":[]}' });
    await abroad.locator('.evt').nth(0).click();
    await abroad.route(CALENDAR, handler);
    await queue(abroad);
    await abroad.waitForFunction(() => !document.querySelector('.evt') && !document.querySelector('.pop'));
    await abroad.unroute(CALENDAR, handler);
    await queue(abroad);
    await abroad.waitForFunction(() => document.querySelectorAll('.evt').length === 3);
    same(await abroad.locator('.pop').count(), 0, 'the details came back with the sessions');
    await abroad.locator('.evt').nth(0).click();
    await abroad.click('.pop button:has-text("Move")');
    await abroad.waitForSelector('.dialog');
    await abroad.route(CALENDAR, handler);
    await queue(abroad);
    await abroad.waitForSelector('.dialog', { state: 'detached' });
    await abroad.unroute(CALENDAR, handler);
    await queue(abroad);
    await abroad.waitForFunction(() => document.querySelectorAll('.evt').length === 3);
  });

  await check('on a Sunday the calendar opens on that week when the Sunday has a session, and on the next week when not', async () => {
    const sunday = day(6, 0, 0);
    for (const [at, want] of [[sunday + 10 * 60 * MIN, wall(sunday).day], [sunday + 7 * 24 * 60 * MIN + 10 * 60 * MIN, wall(sunday + 8 * 24 * 60 * MIN).day]]) {
      const page = await open('Counsellor', { zone: ELSEWHERE });
      await page.clock.install({ time: at });
      await page.reload();
      await page.waitForSelector('.shell');
      await visit(page, '/calendar');
      await page.waitForSelector('.week:not(.wait)');
      const seen = await layout(page);
      if (at < sunday + 24 * 60 * MIN) {
        same([seen.days.length, seen.days[6]], [7, `Sun ${want}`], 'the Sunday of a week with a Sunday session');
        truthy(seen.blocks.some((b) => b.day === 6), 'the Sunday session is not drawn');
      } else {
        same([seen.days.length, seen.days[0]], [6, `Mon ${want}`], 'the Monday after an empty Sunday');
      }
      await page.context().close();
    }
  });

  const phone = await open('Counsellor', { zone: ELSEWHERE, size: [390, 844] });
  await check('on a phone the details are a sheet that stays on the screen, for every day column', async () => {
    await week(abroad, -3);
    await visit(phone, '/calendar'); await phone.waitForSelector('.evt');
    same(await overflow(phone), { sideways: 0, out: [] }, 'sideways overflow');
    same((await layout(phone)).blocks, (await layout(abroad)).blocks, 'the phone against the desktop');
    same(await faults(phone), [], 'blocks out of place');
    const columns = await phone.locator('.daycol').count();
    let opened = 0;
    for (let i = 0; i < columns; i++) {
      const block = phone.locator('.daycol').nth(i).locator('.evt').last();
      if (!(await block.count())) continue;
      await block.scrollIntoViewIfNeeded();
      await block.click();
      const sheet = await phone.locator('.pop').boundingBox();
      truthy(sheet.x >= 56 && sheet.x + sheet.width <= 390 && sheet.y >= 0 && sheet.y + sheet.height <= 844, `column ${i}: the sheet is not whole on the screen: ${JSON.stringify(sheet)}`);
      for (const b of await phone.locator('.pop .btn').all()) { const r = await b.boundingBox(); truthy(r.x >= 56 && r.x + r.width <= 390 && r.y + r.height <= 844, `column ${i}: a button of the sheet is off the screen`); }
      if (!opened++) await shot(phone, 'calendar-390-day-sheet');
      await phone.mouse.click(200, 120); // a tap on the veil, outside the sheet
      await phone.waitForSelector('.pop', { state: 'detached' });
    }
    truthy(opened >= 5, `expected sessions on most days, opened ${opened}`);
    same(await phone.locator('.dialog').count(), 0, 'a tap outside the sheet opened a new session');
    await mode(phone, true);
    await phone.locator('.evt').first().click();
    await shot(phone, 'calendar-390-night-sheet');
    await phone.mouse.click(200, 120);
    await mode(phone, false);
  });

  await check('on a phone a session is moved from the sheet', async () => {
    await phone.locator('.evt:not(.done)').last().click();
    await phone.click('.pop button:has-text("Move")');
    await phone.waitForSelector('.dialog');
    const box = await phone.locator('.dialog').boundingBox();
    truthy(box.x >= 0 && box.x + box.width <= 390, 'the move dialog is wider than the phone');
    await shot(phone, 'calendar-390-day-move');
    await phone.keyboard.press('Escape');
    same(await overflow(phone), { sideways: 0, out: [] }, 'sideways overflow');
  });

  await check('on a phone a manager and a team lead reach every button above the week, and no time is cut in half', async () => {
    for (const role of ['Manager', 'Team lead']) {
      const narrow = await open(role, { size: [360, 780] });
      await visit(narrow, '/calendar');
      await narrow.waitForSelector('.week .evt');
      for (const b of await narrow.locator('.head .acts > *').all()) { const r = await b.boundingBox(); truthy(r.x >= 0 && r.x + r.width <= 360, `${role}: "${await b.innerText()}" ends at ${Math.round(r.x + r.width)} of 360`); }
      same(await overflow(narrow), { sideways: 0, out: [] }, `${role}: sideways overflow`);
      same(await narrow.locator('.evt.shared span:visible').count(), 0, `${role}: times in shared lanes`);
      await shot(narrow, `calendar-360-day-${role === 'Manager' ? 'manager' : 'lead'}`);
      same(narrow.faults, [], 'errors');
    }
  });

  await check('no script errors on the way', async () => { same([...india.faults, ...abroad.faults, ...phone.faults], [], 'errors'); });
});
