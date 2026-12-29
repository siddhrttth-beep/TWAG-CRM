// Answers that arrive late, get lost or cross each other. One person's sessions are never shown under another's name; a
// save that ends after its dialog was closed leaves the next dialog alone; Escape closes only what is on top; a call can
// always be ended, on a phone too, and its notes are kept once; "Show earlier" never drops an entry; a list whose last
// page has emptied shows the page before it; a long conversation follows its newest message; and every student can be
// opened from the keyboard.
const { start, finish, check, group, signIn, call, gate, toasts, open, sideways, shot, live, sleep } = require('./lib.cjs');

const record = async (page, id) => (await call(page, 'GET', `/api/students/${id}`)).json;
let serial = 0;
const phone = () => `72${String(++serial).padStart(8, '0')}`;
const add = async (page, name, extra = {}) => (await call(page, 'POST', '/api/students', { name, phone: phone(), consent: true, source: 'Referral', ...extra })).json.id;

(async () => {
  await start();
  const c = await signIn('Counsellor');
  const m = await signIn('Manager');
  const id = await add(c, 'Races Student');

  await group('calendar: whose week it is', async () => {
    await open(m, '/calendar', '.week');
    await m.waitForSelector('.week:not(.wait) .evt');
    const everyone = await m.locator('.week .evt').count();
    const g = await gate(m, (method, path) => method === 'GET' && path.startsWith('/api/calendar'), 'hold');
    const pick = m.locator('.head .picker button, .head button[aria-haspopup]').first();
    await pick.click();
    const names = m.locator('.menu [role="option"], .menu button');
    const name = (await names.nth(1).innerText()).trim();
    await names.nth(1).click();
    await sleep(400);
    check(`while ${name}'s sessions load, nobody else's are shown as theirs`, await m.locator('.week .evt').count() === 0, `${await m.locator('.week .evt').count()} of ${everyone} still drawn`);
    check('and the week says it is loading', await m.locator('.week[aria-busy="true"]').count() === 1);
    await shot(m, 'calendar-owner-loading');
    g.mode = 'pass'; g.release();
    await m.waitForSelector('.week:not(.wait)');
    const path = g.seen.at(-1).path;
    const want = (await call(m, 'GET', path)).json.rows.length;
    await sleep(200);
    const got = await m.locator('.week .evt').count();
    check('then only theirs', /owner=/.test(path) && got <= want && (want === 0 || got > 0), `${got} drawn of ${want}`);
    await pick.click();
    await m.locator('.menu [role="option"], .menu button').nth(0).click();
    await m.waitForFunction((n) => document.querySelectorAll('.week .evt').length === n, everyone);
    check('Everyone brings all of them back', true);
  });

  await group('a save that ends after its dialog was closed', async () => {
    await open(c, `/student/${id}`, '.record');
    const g = await gate(c, (method, path) => method !== 'GET' && /\/(session|appointments|payments)/.test(path), 'hold');
    await c.click('button[aria-label="Record a payment"]');
    await c.fill('.dialog input.num', '5000');
    await c.click('.dialog .btn.primary');
    await sleep(200);
    check('the payment is on its way', g.seen.length === 1, `${g.seen.length} sent`);
    await c.keyboard.press('Escape');
    await c.waitForSelector('.dialog', { state: 'detached' });
    await c.click('button[title^="Escalate to"]');
    await c.fill('.dialog textarea', 'The family asks for the fee in three parts.');
    g.mode = 'pass'; g.release();
    await sleep(900);
    check('the dialog opened since stays open', await c.locator('.dialog textarea').count() === 1);
    check('with what was typed in it', await c.locator('.dialog textarea').inputValue().catch(() => '') === 'The family asks for the fee in three parts.');
    check('and the payment is on the record', (await record(c, id)).fees.received === 5000);
    await c.keyboard.press('Control+k');
    await c.waitForSelector('.palette input');
    await c.keyboard.press('Escape');
    await c.waitForSelector('.palette', { state: 'detached' });
    check('Escape in quick search closes the search and not the dialog under it', await c.locator('.dialog textarea').count() === 1);
    await c.keyboard.press('Escape');
    await c.waitForSelector('.dialog', { state: 'detached' });
    check('the next Escape closes the dialog', true);
  });

  await group('ending a call', async () => {
    for (const width of [360, 375, 412]) {
      await c.setViewportSize({ width, height: 780 });
      await open(c, `/student/${id}`, '.record');
      if (width === 360) await c.click('button[aria-label="Call"]');
      await c.waitForSelector('.callbar');
      const box = await c.locator('.callbar .btn').boundingBox();
      const notes = await c.locator('.callbar input').boundingBox();
      check(`${width} px: End call is whole and on the screen, with room for notes`, box.x >= 0 && box.x + box.width <= width && notes.width >= 150 && await sideways(c) === 0, `button ends at ${Math.round(box.x + box.width)}, notes ${Math.round(notes.width)} wide`);
      if (width === 375) await shot(c, 'callbar-375');
    }
    await c.setViewportSize({ width: 1440, height: 900 });
    await open(c, `/student/${id}`, '.callbar');
    const callId = (await record(c, id)).call.id;
    await c.fill('.callbar input', 'Wants the hostel fee in writing.');
    // The request arrives and is carried out; the connection goes before the answer comes back.
    let lost = 0;
    await c.route('**/api/calls/*/end', async (route) => { if (lost++) return route.fallback(); await route.fetch(); return route.abort('connectionreset'); });
    await c.click('.callbar .btn');
    await c.waitForSelector('.toast:has-text("saved")');
    const said = (await toasts(c)).find((t) => t.includes('saved'));
    check('a lost answer is not reported as "not saved"', /may not have been saved/.test(said), said);
    if (await c.locator('.callbar .btn').count()) await c.click('.callbar .btn', { timeout: 1500 }).catch(() => {});
    await c.waitForSelector('.callbar', { state: 'detached' });
    await sleep(1200);
    const after = await record(c, id);
    check('the call ends, with the notes on it', after.call === null && after.timeline.find((i) => i.id === callId)?.body === 'Wants the hostel fee in writing.');
    check('and they are not put in the note box as well', !(await c.locator('.composer textarea').inputValue()).includes('hostel'), await c.locator('.composer textarea').inputValue());
    await c.unroute('**/api/calls/*/end');
  });

  await group('a next step typed while a colleague sets one', async () => {
    const other = await add(c, 'Next Step Student');
    await open(c, `/student/${other}`, '.record');
    if (await c.locator('button[aria-label="Edit the next step"]').count()) { await c.locator('.next-form, .task').first().waitFor(); }
    const field = c.locator('input[aria-label="Next step"]');
    if (!await field.count()) await c.click('button[aria-label="Edit the next step"]');
    await field.fill('Send the brochure');
    check('the colleague sets one', (await call(m, 'PATCH', `/api/students/${other}`, { nextStep: 'Ring the parents', nextDueAt: Date.now() + 86_400_000 })).status === 200);
    await live(c, 'interaction', { studentId: other });
    await sleep(2500);
    check('what was being typed is still there', await field.inputValue().catch(() => '(gone)') === 'Send the brochure', await field.inputValue().catch(() => '(gone)'));
    await c.locator('.next-form button:has-text("Cancel")').click();
    await c.waitForSelector('.task:has-text("Ring the parents")');
    check('Cancel shows the one that was set', true);
  });

  await group('Show earlier while a new entry arrives', async () => {
    const long = await add(c, 'Long Record');
    for (let i = 0; i < 104; i++) await call(c, 'POST', `/api/students/${long}/note`, { body: `Entry number ${i}.` });
    await open(c, `/student/${long}`, '.thread .earlier');
    const g = await gate(c, (method, path) => path.includes('?before='), 'hold');
    await c.click('.thread .earlier');
    await sleep(200);
    for (const n of [104, 105]) await call(c, 'POST', `/api/students/${long}/note`, { body: `Entry number ${n}.` });
    await live(c, 'interaction', { studentId: long });
    await c.waitForSelector('.thread :text("Entry number 105.")');
    g.mode = 'pass'; g.release();
    await c.waitForSelector('.thread :text("Entry number 0.")');
    const seen = await c.locator('.thread').innerText();
    const numbers = [...seen.matchAll(/Entry number (\d+)\./g)].map((x) => Number(x[1]));
    check('every entry is there once, in order', numbers.length === 106 && numbers.every((n, i) => n === i), `${numbers.length} entries; missing ${Array.from({ length: 106 }, (_, i) => i).filter((n) => !numbers.includes(n)).join(', ') || 'none'}`);
  });

  await group('the last page of the list empties', async () => {
    await open(m, '/students', '.tbl tbody tr');
    const lists = await gate(m, (method, path) => method === 'GET' && path.startsWith('/api/students?'));
    const next = m.locator('.pages button').last();
    while (await next.isEnabled()) { const before = lists.seen.length; await next.click(); while (lists.seen.length === before) await sleep(50); await m.waitForSelector('.tbl[aria-busy="false"]'); }
    const path = new URL(lists.seen.at(-1).path, 'http://x');
    const page = Number(path.searchParams.get('page'));
    // The answer to this page now says there is one page fewer, as it does when its last student has moved on.
    await m.route('**/api/students?**', async (route) => {
      const url = new URL(route.request().url());
      if (route.request().headers()['x-test'] || Number(url.searchParams.get('page')) !== page) return route.fallback();
      const r = await route.fetch(); const body = await r.json();
      return route.fulfill({ response: r, json: { ...body, rows: [], pages: page - 1, total: body.total - body.rows.length } });
    });
    await live(m, 'queue');
    await m.waitForFunction((n) => new RegExp(`Page ${n} of `).test(document.querySelector('.pages')?.innerText || ''), page - 1);
    await m.waitForSelector('.tbl tbody tr');
    check(`page ${page} emptied: page ${page - 1} is shown, not "No students found"`, await m.locator('text=No students found').count() === 0);
    await m.unroute('**/api/students?**');
  });

  await group('a long conversation', async () => {
    const people = (await call(m, 'GET', '/api/chat')).json;
    const lead = people.threads.find((p) => p.role === 'lead' || p.role === 'counsellor');
    for (let i = 0; i < 90; i++) await call(m, 'POST', `/api/chat/${lead.id}`, { body: `Message ${i}` });
    await open(m, `/messages/${lead.id}`, '.thread-card textarea');
    await call(m, 'POST', `/api/chat/${lead.id}`, { body: 'The newest one' });
    await m.waitForSelector('text=The newest one');
    await sleep(300);
    const seen = await m.locator('text=The newest one').last().evaluate((el) => { const r = el.getBoundingClientRect(); const box = el.closest('.thread').getBoundingClientRect(); return r.bottom <= box.bottom + 1 && r.top >= box.top; });
    check('past eighty messages, a new one is still scrolled into view', seen);
  });

  await group('opening a student from the keyboard', async () => {
    await open(c, '/students', '.tbl tbody tr');
    const link = c.locator('.tbl tbody tr a[href^="#/student/"]').first();
    const href = await link.getAttribute('href');
    await c.locator('.tbl').evaluate((el) => el.closest('.view').querySelector('input').focus());
    for (let i = 0; i < 20 && !await link.evaluate((el) => el === document.activeElement); i++) await c.keyboard.press('Tab');
    check('Tab reaches the first student', await link.evaluate((el) => el === document.activeElement));
    await shot(c, 'students-focus');
    await c.keyboard.press('Enter');
    await c.waitForSelector('.record');
    check('Enter opens their record', new URL(c.url()).hash.startsWith(href), c.url());
    await open(c, '/pipeline', '.deal');
    const deal = c.locator('.deal').first();
    await deal.focus();
    check('a card on the pipeline takes the focus', await deal.evaluate((el) => el === document.activeElement));
    await c.keyboard.press('Enter');
    await c.waitForSelector('.record');
    check('and Enter opens it', /#\/student\//.test(c.url()));
  });

  for (const [who, p] of [['counsellor', c], ['manager', m]]) check(`no page errors for the ${who}`, p.errors.length === 0, p.errors.join(' | '));
  await finish();
})().catch(async (e) => { console.error(e); check('the script ran to its end', false, e.message); await finish(); });
