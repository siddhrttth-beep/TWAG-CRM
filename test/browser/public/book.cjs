// The booking page, as a visitor meets it when the server misbehaves or they are in another country. See lib.cjs for
// how to run this.
const { run, check, equal, truthy, visitor, intercept, hostErrorPage, refusal, json, cut, never, layout, fieldError, shot } = require('./lib.cjs');

const RETRYING = 'Our system is not answering just now. Trying again…';
const DOWN_FORM = 'Our system is still not answering. Everything you entered is still here. Try again in a minute.';
const DOWN_LOAD = 'Our system is not answering, so the free times could not be loaded.';
const NO_TIMES = 'There are no free times';
const PHONE = (n) => `97${String(10000000 + n)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) { if (await fn()) return; await sleep(25); }
  throw new Error(`waited ${ms} ms for: ${what}`);
}
const words = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); return el && !el.hidden ? el.textContent : ''; }, selector);
const chips = (page, kind) => page.locator(`[data-${kind}]`).allInnerTexts();
/** What the visitor has put in: the fields, and the day and time that are pressed. */
const filled = (page) => page.evaluate(() => {
  const f = document.querySelector('#book form');
  const pressed = (k) => document.querySelector(`[data-${k}][aria-pressed="true"]`)?.innerText || '';
  return f ? { name: f.elements.name.value, phone: f.elements.phone.value, course: f.elements.course.value, consent: f.elements.consent.checked, kind: pressed('kind'), day: pressed('day'), slot: pressed('slot') } : null;
});
/** Opens the page and fills the form in, with the second day and its second time chosen. */
async function ready(browser, base, o = {}) {
  const page = await visitor(browser, base, o);
  if (o.clock) await page.clock.install();
  await page.goto(`${base}/book.html`);
  await page.waitForSelector('#book form');
  await page.locator('[data-kind=video]').click();
  await page.locator('[data-day]').nth(1).click();
  await page.locator('[data-slot]').nth(1).click();
  await page.fill('input[name=name]', o.name ?? 'Ravi Kumar');
  await page.fill('input[name=phone]', o.phone ?? PHONE(1));
  await page.selectOption('select[name=course]', { index: 2 });
  await page.check('input[name=consent]');
  return page;
}

run(async ({ browser, base }) => {
  const offered = await (await fetch(`${base}/public/book/options`)).json();
  const inZone = (zone) => ({
    days: offered.days.map((d) => new Intl.DateTimeFormat('en-IN', { timeZone: zone, weekday: 'short', day: 'numeric', month: 'short' }).format(d.day)),
    slots: offered.days[0].slots.map((s) => new Intl.DateTimeFormat('en-IN', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(s)),
  });

  // ── Loading the free times ─────────────────────────────────────────────────────────────────────────────────────
  await check('times: an error page from the host is not "no free times": the page says it is trying, then offers a button', async () => {
    const page = await visitor(browser, base);
    await page.clock.install();
    const options = await intercept(page, '/public/book/options', hostErrorPage);
    await page.goto(`${base}/book.html`);
    await until('the page to say it is trying again', async () => (await words(page, '#book .state')) === RETRYING);
    truthy((await page.innerText('#book h1')).startsWith('Book a session'), 'the heading is missing while loading');
    await shot(page, 'book-times-retrying-1440');
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => options.n === n); }
    await until('the page to stop trying', async () => (await words(page, '#book .err')) === DOWN_LOAD);
    equal(options.n, 4, 'tries');
    equal(await page.getAttribute('#book .err', 'role'), 'alert', 'role of the message');
    truthy(!(await page.innerText('#book')).includes(NO_TIMES), 'the visitor is told there are no free times');
    await layout(page);
    await shot(page, 'book-times-not-answering-1440');
    await page.clock.fastForward(120000);
    await sleep(200);
    equal(options.n, 4, 'tries once the button is offered (it must not keep asking)');
    options.how = null; // the server is back
    await page.click('#retry');
    await page.waitForSelector('#book form');
    equal(page.faults, [], 'page errors');
  });

  await check('times: a request that never returns shows "Loading" at once, and a page that is not ours is "not answering"', async () => {
    const page = await visitor(browser, base, { size: [390, 844] });
    await page.clock.install();
    const options = await intercept(page, '/public/book/options', never);
    await page.goto(`${base}/book.html`);
    await until('the loading line', async () => (await words(page, '#book .state')) === 'Loading the free times…');
    equal(await page.getAttribute('#book .state', 'role'), 'status', 'role of the loading line');
    await shot(page, 'book-times-loading-390');
    options.how = (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Starting</title><p>Service is starting' });
    await page.clock.fastForward(15000);
    await until('the page to say it is trying again', async () => (await words(page, '#book .state')) === RETRYING);
    for (const wait of [2000, 5000, 10000]) { await page.clock.fastForward(wait); await sleep(150); }
    await until('the page to stop trying', async () => (await words(page, '#book .err')) === DOWN_LOAD);
    truthy(!(await page.innerText('#book')).includes(NO_TIMES), 'the visitor is told there are no free times');
    equal(page.faults, [], 'page errors');
    await layout(page);
    await shot(page, 'book-times-not-answering-390');
    options.how = cut;
    await page.click('#retry');
    await until('the page to say it is trying again', async () => (await words(page, '#book .state')) === RETRYING);
    options.how = refusal(429, 'slow_down');
    await page.clock.fastForward(2000);
    await until('the busy message', async () => (await words(page, '#book .err')) === 'A lot of people are looking at this page just now. Please try again in a few minutes.');
    options.how = null;
    await page.evaluate(() => window.dispatchEvent(new Event('online'))); // the connection is back: no need to press the button
    await page.waitForSelector('#book form');
  });

  // ── Booking ────────────────────────────────────────────────────────────────────────────────────────────────────
  await check('book: with nothing chosen, each missing thing is named beside its field and nothing is sent', async () => {
    const page = await visitor(browser, base, { size: [390, 844] });
    const book = await intercept(page, '/public/book');
    await page.goto(`${base}/book.html`);
    await page.waitForSelector('#book form');
    await page.click('#book form .btn.primary');
    await fieldError(page, 'slot', 'Pick a time.');
    await fieldError(page, 'name', 'Enter your full name.');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    await fieldError(page, 'consent', 'Tick this box so we can reply to you.');
    truthy(await page.evaluate(() => document.activeElement?.hasAttribute('data-slot')), 'the cursor is not on the first time');
    equal(book.n, 0, 'requests sent');
    await layout(page);
    await shot(page, 'book-missing-390');
    await page.locator('[data-slot]').first().click();
    equal(await words(page, '#err-slot'), '', 'the message once a time is picked');
    await fieldError(page, 'name', 'Enter your full name.');
    truthy(await page.evaluate(() => document.activeElement?.getAttribute('aria-pressed') === 'true'), 'the pressed time lost the cursor');
    await page.fill('input[name=name]', 'Nine Digits');
    await page.fill('input[name=phone]', '98765 4321');
    await page.check('input[name=consent]');
    await page.click('#book form .btn.primary');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    equal((await filled(page)).name, 'Nine Digits', 'the name');
    equal(book.n, 0, 'requests sent');
  });

  await check('book: an error page from the host is "not answering", is tried again by itself, then offers a button, and keeps every choice', async () => {
    const page = await ready(browser, base, { clock: true });
    const before = await filled(page);
    const book = await intercept(page, '/public/book', hostErrorPage);
    await page.click('#book form .btn.primary');
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    truthy(await page.isDisabled('#book form .btn.primary'), 'the button is not switched off while the booking is on its way');
    equal(await page.innerText('#book form .btn.primary'), 'Booking…', 'the button while waiting');
    await shot(page, 'book-retrying-1440');
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => book.n === n); }
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_FORM);
    equal(await page.getAttribute('#problem', 'role'), 'alert', 'role of the message');
    equal(await page.innerText('#book form .btn.primary'), 'Try again', 'the button');
    equal(await filled(page), before, 'the form');
    truthy(!(await page.innerText('#book')).includes('Check your name'), 'the visitor is told their entry is wrong');
    truthy(book.bodies.every((b) => typeof b.once === 'string' && b.once.length >= 8 && b.once === book.bodies[0].once), 'every try must carry the same once key');
    await layout(page);
    await shot(page, 'book-not-answering-1440');
    book.how = null;
    await page.click('#book form .btn.primary');
    await page.waitForSelector('.booked');
    truthy((await page.innerText('.booked .when')).startsWith(`Video session · ${before.day} · ${before.slot}`), `booked "${await page.innerText('.booked .when')}" and not ${before.day} ${before.slot}`);
    equal(page.faults, [], 'page errors');
  });

  await check('book: a request that never returns and a cut connection keep every choice', async () => {
    const page = await ready(browser, base, { clock: true, size: [390, 844], phone: PHONE(2) });
    const before = await filled(page);
    const book = await intercept(page, '/public/book', never);
    await page.click('#book form .btn.primary');
    await until('the first try', () => book.n === 1);
    await shot(page, 'book-booking-390');
    await page.clock.fastForward(15000);
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    book.how = cut;
    for (const wait of [2000, 5000, 10000]) { await page.clock.fastForward(wait); await sleep(150); }
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_FORM);
    equal(await filled(page), before, 'the form');
    await layout(page);
    await shot(page, 'book-not-answering-390');
  });

  await check('book: a refusal names the field or says why, is not tried again, and keeps every choice', async () => {
    const page = await ready(browser, base, { phone: PHONE(3) });
    const before = await filled(page);
    const book = await intercept(page, '/public/book', refusal(400, 'bad_phone'));
    await page.click('#book form .btn.primary');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    book.how = refusal(400, 'bad_form');
    await page.click('#book form .btn.primary');
    await until('the general message', async () => (await words(page, '#problem')) === 'Check your name and a 10-digit mobile number, then try again.');
    book.how = refusal(429, 'slow_down');
    await page.click('#book form .btn.primary');
    await until('the busy message', async () => (await words(page, '#problem')) === 'Too many bookings were made from this connection just now. Please try again in a few minutes.');
    await sleep(300);
    equal(book.n, 3, 'requests (one per click, none repeated)');
    equal(await filled(page), before, 'the form');
    await shot(page, 'book-busy-1440');
  });

  await check('book: a time someone else just took is said so, the times are fetched again and the rest is kept', async () => {
    const page = await ready(browser, base, { phone: PHONE(4) });
    const before = await filled(page);
    const options = await intercept(page, '/public/book/options');
    await intercept(page, '/public/book', refusal(409, 'slot_taken'));
    await page.click('#book form .btn.primary');
    await fieldError(page, 'slot', 'That time is no longer free. Please pick another.');
    await until('the free times to be fetched again', () => options.n === 1);
    await until('the cursor to go to the times', () => page.evaluate(() => !!document.activeElement?.hasAttribute('data-slot')));
    equal({ ...(await filled(page)), slot: before.slot }, before, 'the form');
    await shot(page, 'book-taken-1440');
  });

  await check('book: a time that was just taken is said at once, with the button back, even while the times cannot be fetched again', async () => {
    const page = await ready(browser, base, { clock: true, size: [390, 844], phone: PHONE(9) });
    const before = await filled(page);
    const options = await intercept(page, '/public/book/options', hostErrorPage);
    await intercept(page, '/public/book', refusal(409, 'slot_taken'));
    await page.click('#book form .btn.primary');
    await fieldError(page, 'slot', 'That time is no longer free. Please pick another.');
    await until('the free times to be asked for again', () => options.n === 1);
    equal(await page.innerText('#book form .btn.primary'), 'Book this time', 'the button while the times are being fetched again');
    truthy(!(await page.isDisabled('#book form .btn.primary')), 'the button stays switched off while the times are being fetched again');
    truthy(await page.evaluate(() => !!document.activeElement?.hasAttribute('data-slot')), 'the cursor is not on the times');
    await layout(page);
    await shot(page, 'book-taken-times-not-answering-390');
    // The visitor carries on while the page keeps trying: the cursor is not taken from the box they are typing in.
    await page.focus('input[name=name]');
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => options.n === n); }
    await sleep(200);
    equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'name', 'the field with the cursor once the page stopped trying');
    await fieldError(page, 'slot', 'That time is no longer free. Please pick another.');
    equal({ ...(await filled(page)) }, before, 'the form');
    equal(page.faults, [], 'page errors');
  });

  await check('keyboard: after Try again and after Book another the cursor is on the page, not lost', async () => {
    const page = await visitor(browser, base);
    await page.clock.install();
    const options = await intercept(page, '/public/book/options', hostErrorPage);
    await page.goto(`${base}/book.html`);
    const giveUp = async (from) => {
      await until('the first try', () => options.n === from + 1);
      for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => options.n === from + n); }
      await page.waitForSelector('#retry');
    };
    const cursor = () => page.evaluate(() => { const el = document.activeElement; return el === document.body ? 'nowhere' : el.id || (el.dataset.kind ? 'the first choice' : el.tagName); });
    await giveUp(0);
    await page.focus('#retry');
    await page.keyboard.press('Enter');
    await giveUp(4);
    equal(options.n, 8, 'tries so far');
    equal(await cursor(), 'retry', 'the cursor after the times could not be loaded a second time');
    const ring = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return `${s.outlineStyle} ${s.outlineWidth}`; });
    truthy(/^solid [2-9]/.test(ring), `Try again has the cursor but shows no outline: ${ring}`);
    options.how = null; // the server is back
    await page.keyboard.press('Enter');
    await page.waitForSelector('#book form');
    await until('the cursor to land', async () => (await cursor()) !== 'nowhere');
    equal(await cursor(), 'the first choice', 'the cursor once the times came');
    // The cursor is left alone when the visitor moved it while the times were loading.
    options.how = hostErrorPage;
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await giveUp(9);
    await page.focus('#retry');
    await page.keyboard.press('Enter');
    await until('the next try', () => options.n === 14);
    await page.waitForSelector('#book .state');
    await page.focus('header nav a');
    options.how = null;
    await page.clock.fastForward(2000);
    await page.waitForSelector('#book form');
    equal(await page.evaluate(() => document.activeElement?.tagName), 'A', 'the cursor the visitor moved to the header');
    // Book, then "Book another": the button that was pressed is gone, and the cursor goes to the first choice.
    await page.locator('[data-slot]').first().click();
    await page.fill('input[name=name]', 'Kiran Keyboard');
    await page.fill('input[name=phone]', PHONE(10));
    await page.check('input[name=consent]');
    await page.focus('#book form .btn.primary');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.booked');
    await page.focus('#again');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#book form');
    equal(await cursor(), 'the first choice', 'the cursor after Book another');
    await sleep(300); // the times are fetched again underneath: the cursor stays
    equal(await cursor(), 'the first choice', 'the cursor once the times were fetched again');
    equal(page.faults, [], 'page errors');
  });

  await check('book: a double click books once, and the button is off until the answer is in', async () => {
    const page = await ready(browser, base, { name: 'Esha Doublebook', phone: PHONE(5) });
    const before = await filled(page);
    let held;
    const book = await intercept(page, '/public/book', (route) => { held = route; });
    await page.dblclick('#book form .btn.primary');
    await until('the request', () => book.n === 1);
    await page.evaluate(() => document.querySelector('#book form').requestSubmit()); // Enter in a field while it is on its way
    await sleep(300);
    equal(book.n, 1, 'requests while the first is held');
    truthy(await page.isDisabled('#book form .btn.primary'), 'the button is not switched off');
    book.how = null;
    await held.continue();
    await page.waitForSelector('.booked');
    equal(book.n, 1, 'requests in all');
    truthy((await page.innerText('.booked .when')).includes(before.slot), 'the booked time is not the chosen one');
    truthy((await page.innerText('.booked')).includes('Times are India time.'), 'the confirmation does not say which clock');
    await layout(page);
    await shot(page, 'book-done-1440');
    await page.click('#again');
    await page.waitForSelector('#book form');
    equal((await filled(page)).name, '', 'the name on the next form');
    await page.locator('[data-slot]').first().click();
    await page.fill('input[name=name]', 'Esha Doublebook');
    await page.fill('input[name=phone]', PHONE(6));
    await page.check('input[name=consent]');
    await page.click('#book form .btn.primary');
    await page.waitForSelector('.booked');
    truthy(book.bodies[1].once && book.bodies[1].once !== book.bodies[0].once, 'the next booking needs a once key of its own');
  });

  await check('book: the form survives a change of language and a reload', async () => {
    const page = await ready(browser, base, { phone: PHONE(7) });
    const before = await filled(page);
    await page.click('[data-lang=hi]');
    const hindi = await filled(page);
    equal([hindi.name, hindi.phone, hindi.course, hindi.consent], [before.name, before.phone, before.course, before.consent], 'the fields after switching to Hindi');
    truthy(hindi.slot && hindi.day, 'the chosen day and time were dropped by the language switch');
    truthy((await page.innerText('#book')).includes('समय भारतीय समय के अनुसार हैं।'), 'the Hindi page does not say which clock');
    await layout(page);
    await shot(page, 'book-hindi-1440');
    await page.click('[data-lang=en]');
    await page.reload();
    await page.waitForSelector('#book form');
    equal(await filled(page), before, 'the form after a reload');
  });

  // ── Times are the office's ─────────────────────────────────────────────────────────────────────────────────────
  await check('zone: a visitor in Los Angeles sees the same days and times as one in India, and the page says they are India time', async () => {
    const want = inZone('Asia/Kolkata');
    for (const zone of ['Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Auckland']) {
      const page = await visitor(browser, base, { zone, size: zone === 'America/Los_Angeles' ? [390, 844] : [1440, 900] });
      await page.goto(`${base}/book.html`);
      await page.waitForSelector('#book form');
      equal(await page.evaluate(() => new Date(2026, 0, 1).getTimezoneOffset()), { 'Asia/Kolkata': -330, 'America/Los_Angeles': 480, 'Pacific/Auckland': -780 }[zone], `minutes between the browser's clock in ${zone} and UTC`);
      equal(await chips(page, 'day'), want.days, `day chips in ${zone}`);
      equal(await chips(page, 'slot'), want.slots, `time chips in ${zone}`);
      equal((await page.innerText('#book')).split('Times are India time.').length, 2, `times the page names the clock in ${zone}`);
      if (zone === 'America/Los_Angeles') await shot(page, 'book-los-angeles-390');
    }
    truthy(/^(10:00|[1-4]:[03]0|1[12]:[03]0) [ap]m$/.test(want.slots[0]), `the first time offered is not an office hour: ${want.slots[0]}`);
  });

  await check('zone: a booking made from Los Angeles is confirmed in India time', async () => {
    const page = await ready(browser, base, { zone: 'America/Los_Angeles', phone: PHONE(8) });
    const before = await filled(page);
    const want = inZone('Asia/Kolkata');
    equal(before.day, want.days[1], 'the chosen day');
    await page.click('#book form .btn.primary');
    await page.waitForSelector('.booked');
    equal(await page.innerText('.booked .when'), `Video session · ${before.day} · ${before.slot}`, 'the confirmation');
    await shot(page, 'book-done-los-angeles-1440');
  });

  await check('zone: when the server names another office zone, the times follow it and the page names it', async () => {
    const page = await visitor(browser, base, { zone: 'America/Los_Angeles' });
    await intercept(page, '/public/book/options', json({ ...offered, zone: 'Asia/Dubai' }));
    await page.goto(`${base}/book.html`);
    await page.waitForSelector('#book form');
    equal(await chips(page, 'slot'), inZone('Asia/Dubai').slots, 'time chips');
    truthy(!(await page.innerText('#book')).includes('India time'), 'the page still says India time');
    truthy(/Times are [A-Z][^.]+\./.test(await page.innerText('#book')), 'the page does not name the clock');
  });

  // ── How it looks and reads ─────────────────────────────────────────────────────────────────────────────────────
  await check('layout: nothing overflows, every control is 44px tall and the keyboard focus can be seen, at 390 and 1440', async () => {
    for (const size of [[390, 844], [1440, 900]]) {
      const page = await visitor(browser, base, { size });
      await page.goto(`${base}/book.html`);
      await page.waitForSelector('#book form');
      await layout(page);
      await shot(page, `book-${size[0]}`);
      const rings = [];
      for (let i = 0; i < 30; i++) {
        await page.keyboard.press('Tab');
        if (await page.evaluate(() => document.activeElement === document.body)) break; // past the last control: how many there are depends on the free times left today
        rings.push(await page.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return `${el.tagName.toLowerCase()}${el.name ? `[${el.name}]` : ''}: ${s.outlineStyle} ${s.outlineWidth}`; }));
      }
      truthy(rings.every((r) => /: solid [2-9]/.test(r)), `a focused control has no visible outline at ${size[0]}px: ${rings.join(', ')}`);
    }
  });
});
