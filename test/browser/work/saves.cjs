// Saves on the working screens. For each one: the request is held back and the button is pressed again, and exactly
// one request goes out and one record is made; then the server is made to fail, and what was typed is still there
// with the reason on screen and no word of success; then it is let through and saved once.
const { start, finish, check, group, signIn, call, gate, toasts, open, shot, sleep } = require('./lib.cjs');

const is = (path) => (method, url) => method !== 'GET' && url.split('?')[0].endsWith(path);
const onceOf = (seen) => { try { return JSON.parse(seen.body || '{}').once; } catch { return undefined; } };
const goodKey = (k) => typeof k === 'string' && k.length >= 8 && k.length <= 64;
/** Presses the button, and presses it again a moment later the way a double click or an impatient second click does. */
async function twice(locator) {
  await locator.click();
  await locator.page().waitForTimeout(120);
  await locator.click({ force: true, timeout: 1500 }).catch(() => {});
}
const record = async (page, id) => (await call(page, 'GET', `/api/students/${id}`)).json;

(async () => {
  await start();
  const c = await signIn('Counsellor');
  const rows = (await call(c, 'GET', '/api/students?page=1')).json.rows.filter((r) => r.phone && !r.lostAt && r.stage !== 'Enrolled');
  let id = '';
  for (const r of rows) { const d = await record(c, r.id); if (d.student.consent.channels.includes('call') && d.student.consent.channels.includes('whatsapp')) { id = r.id; break; } }
  if (!id) throw new Error('no student with consent for calls and WhatsApp in the sample data');
  await open(c, `/student/${id}`, '.record');

  await group('payment', async () => {
    const g = await gate(c, is('/payments'), 'hold');
    await c.click('button[aria-label="Record a payment"]');
    await c.fill('.dialog input.num', '12345');
    await twice(c.locator('.dialog .btn.primary'));
    await c.keyboard.press('Enter').catch(() => {});
    await sleep(300);
    check('payment: one request while the first is on its way', g.seen.length === 1, `${g.seen.length} sent`);
    check('payment: the button is off and says it is working', await c.locator('.dialog .btn.primary').isDisabled() && /Recording/.test(await c.locator('.dialog .btn.primary').innerText()));
    check('payment: carries a once key', goodKey(onceOf(g.seen[0])));
    await shot(c, 'busy-payment');
    g.release();
    await c.waitForSelector('.dialog', { state: 'detached' });
    const fees = (await record(c, id)).fees;
    check('payment: recorded once', fees.payments.filter((p) => p.amount === 12345).length === 1, `received ${fees.received}`);

    g.mode = 502;
    await c.click('button[aria-label="Record a payment"]');
    await c.fill('.dialog input.num', '777');
    await c.fill('.dialog input[placeholder="UTR or receipt number"]', 'UTR 42');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('payment refused: dialog open, amount and reference kept', await c.inputValue('.dialog input.num') === '777' && await c.inputValue('.dialog input[placeholder="UTR or receipt number"]') === 'UTR 42');
    check('payment refused: no word of success', !(await toasts(c)).some((t) => /777 recorded/i.test(t)), (await toasts(c)).join(' | '));
    await shot(c, 'failed-payment');
    const firstKey = onceOf(g.seen.at(-1));
    g.mode = 'pass';
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog', { state: 'detached' });
    check('payment: the retry of the same entry carries the same key', onceOf(g.seen.at(-1)) === firstKey);
    check('payment: saved once after the retry', (await record(c, id)).fees.payments.filter((p) => p.amount === 777).length === 1);

    await c.click('button[aria-label="Record a payment"]');
    for (const bad of ['0', '99999999', '12a']) {
      await c.fill('.dialog input.num', bad);
      const before = g.seen.length;
      await c.click('.dialog .btn.primary');
      await c.waitForSelector('.dialog .field .err');
      check(`payment of "${bad}": stopped before it is sent, reason beside the amount`, g.seen.length === before, await c.locator('.dialog .field .err').innerText());
    }
    await shot(c, 'field-error-payment');
    await c.click('.dialog button:has-text("Cancel")');
    await c.unroute('**/api/**');
  });

  await group('campus visit', async () => {
    const g = await gate(c, is('/visit'), 502);
    await c.click('button[aria-label="More"]');
    await c.click('[role="menu"] button:has-text("Log a campus visit")');
    await c.fill('.dialog textarea', 'Toured the labs with her father');
    check('visit: the box stops at the 500 characters the server keeps', await c.getAttribute('.dialog textarea', 'maxlength') === '500');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('visit refused: dialog open and the text kept', await c.inputValue('.dialog textarea') === 'Toured the labs with her father');
    g.mode = 'hold';
    await twice(c.locator('.dialog .btn.primary'));
    await sleep(300);
    check('visit: one request while the first is on its way', g.seen.length === 2, `${g.seen.length - 1} sent`);
    check('visit: carries a once key, the same as the refused try', goodKey(onceOf(g.seen[1])) && onceOf(g.seen[1]) === onceOf(g.seen[0]));
    g.release();
    await c.waitForSelector('.dialog', { state: 'detached' });
    await c.waitForSelector('.event:has-text("Toured the labs")');
    check('visit: logged once', (await record(c, id)).timeline.filter((i) => i.kind === 'visit' && i.body === 'Toured the labs with her father').length === 1);
    await c.unroute('**/api/**');
  });

  await group('call', async () => {
    const g = await gate(c, (m, u) => m === 'POST' && /\/call$/.test(u), 'hold');
    await twice(c.locator('button[aria-label="Call"]'));
    await sleep(300);
    check('call: one request while the first is on its way', g.seen.length === 1, `${g.seen.length} sent`);
    g.release();
    await c.waitForSelector('.callbar');
    // A call needs no once key: while one is open, the server answers every further press with that same call.
    const open1 = (await record(c, id)).call;
    const again = await call(c, 'POST', `/api/students/${id}/call`, {});
    check('call: pressed again while it is open, it is the same call', !!open1 && again.status === 200 && again.json.id === open1.id, `${open1 && open1.id} then ${again.json && again.json.id}`);
    check('call: one row is ringing', (await record(c, id)).timeline.filter((i) => i.kind === 'call' && i.status === 'ringing').length === 1);
    await c.unroute('**/api/**');

    const end = await gate(c, (m, u) => m === 'POST' && /\/api\/calls\/.+\/end$/.test(u), 502);
    await c.fill('.callbar input', 'Asked about the hostel fee');
    await c.click('.callbar .btn');
    await c.waitForSelector('.toast');
    check('end call refused: the bar and the notes stay', await c.locator('.callbar').count() === 1 && await c.inputValue('.callbar input') === 'Asked about the hostel fee', (await toasts(c)).join(' | '));
    await shot(c, 'failed-end-call');
    end.mode = 'hold';
    await twice(c.locator('.callbar .btn'));
    await sleep(300);
    check('end call: one request while the first is on its way', end.seen.length === 2, `${end.seen.length - 1} sent`);
    end.release();
    await c.waitForSelector('.callbar', { state: 'detached' });
    await c.waitForSelector('.event:has-text("Asked about the hostel fee")');
    const calls = (await record(c, id)).timeline.filter((i) => i.kind === 'call');
    check('end call: the notes are on the call and nothing is left ringing', calls.some((i) => i.body === 'Asked about the hostel fee') && !calls.some((i) => i.status === 'ringing'));
    await c.unroute('**/api/**');
  });

  await group('a call left open comes back', async () => {
    await c.click('button[aria-label="Call"]');
    await c.waitForSelector('.callbar');
    await c.reload();
    await c.waitForSelector('.record');
    check('after a reload the call bar is back', await c.locator('.callbar').count() === 1);
    check('and Call is off while that call is open', await c.locator('button[aria-label="Call"]').isDisabled());
    await shot(c, 'call-bar-after-reload');
    await c.fill('.callbar input', 'Ended after the reload');
    await c.click('.callbar .btn');
    await c.waitForSelector('.callbar', { state: 'detached' });
    await c.waitForSelector('.event:has-text("Ended after the reload")');
    check('it can be ended, and nothing is left ringing', !(await record(c, id)).timeline.some((i) => i.kind === 'call' && i.status === 'ringing'));

    // A call that was closed somewhere else: the bar goes, and the notes typed here are not thrown away.
    await c.click('button[aria-label="Call"]');
    await c.waitForSelector('.callbar');
    await gate(c, (m, u) => m === 'POST' && /\/end$/.test(u), 404, { body: { error: 'not_found' } });
    await c.fill('.callbar input', 'Parent will call back');
    await c.click('.callbar .btn');
    await c.waitForSelector('.callbar', { state: 'detached' });
    check('a call already ended elsewhere: the notes move to the note box', await c.inputValue('.composer textarea') === 'Parent will call back' && await c.locator('.ch[aria-label="Note"]').getAttribute('aria-pressed') === 'true', (await toasts(c)).join(' | '));
    await c.unroute('**/api/**');
    await c.fill('.composer textarea', '');
    const left = (await record(c, id)).timeline.find((i) => i.kind === 'call' && i.status === 'ringing');
    if (left) await call(c, 'POST', `/api/calls/${left.id}/end`, { seconds: 0, notes: '' });
  });

  await group('note and message', async () => {
    const g = await gate(c, (m, u) => m === 'POST' && /\/(note|send)$/.test(u), 502);
    await c.click('.ch[aria-label="Note"]');
    await c.fill('.composer textarea', 'Father prefers a call after 6 pm');
    await c.click('.composer .btn.primary');
    await c.waitForSelector('.toast');
    check('note refused: the text is still in the box', await c.inputValue('.composer textarea') === 'Father prefers a call after 6 pm', (await toasts(c)).join(' | '));
    g.mode = 'hold';
    await twice(c.locator('.composer .btn.primary'));
    await c.keyboard.press('Control+Enter');
    await sleep(300);
    check('note: one request while the first is on its way', g.seen.length === 2, `${g.seen.length - 1} sent`);
    check('note: the button says it is saving, and the box cannot be changed meanwhile', /Saving/.test(await c.locator('.composer .btn.primary').innerText()) && await c.locator('.composer textarea').getAttribute('readonly') !== null);
    check('note: carries a once key, the same as the refused try', goodKey(onceOf(g.seen[1])) && onceOf(g.seen[1]) === onceOf(g.seen[0]));
    g.release();
    await c.waitForSelector('.event:has-text("Father prefers a call after 6 pm")');
    check('note: the box is cleared once it is saved', await c.inputValue('.composer textarea') === '');
    check('note: saved once', (await record(c, id)).timeline.filter((i) => i.kind === 'note' && i.body === 'Father prefers a call after 6 pm').length === 1);

    await c.click('.ch[aria-label="WhatsApp"]');
    await c.fill('.composer textarea', 'The brochure is on its way.');
    await twice(c.locator('.composer .btn.primary'));
    await sleep(300);
    g.release();
    await c.waitForSelector('.msg.out .bubble:has-text("The brochure is on its way.")');
    check('message: sent once', (await record(c, id)).timeline.filter((i) => i.kind === 'message' && i.body === 'The brochure is on its way.').length === 1);
    // The same words again are a new message, not a repeat of the first.
    g.mode = 'pass';
    await c.fill('.composer textarea', 'The brochure is on its way.');
    await c.click('.composer .btn.primary');
    await c.waitForFunction(() => document.querySelectorAll('.msg.out .bubble').length && [...document.querySelectorAll('.msg.out .bubble')].filter((b) => b.textContent.includes('The brochure is on its way.')).length === 2);
    check('message: the same words sent again are a second message with a new key', onceOf(g.seen.at(-1)) !== onceOf(g.seen.at(-2)));
    await c.unroute('**/api/**');
  });

  await group('next step', async () => {
    if (await c.locator('button[aria-label="Edit the next step"]').count()) await c.click('button[aria-label="Edit the next step"]');
    const g = await gate(c, (m, u) => m === 'PATCH', 502);
    await c.fill('.next-form input', 'Send the scholarship form');
    await c.click('.next-form .btn.primary');
    await c.waitForSelector('.next-form .err');
    check('next step refused: the form stays with the text and the reason', await c.inputValue('.next-form input') === 'Send the scholarship form', await c.locator('.next-form .err').innerText());
    await shot(c, 'failed-next-step');
    g.mode = 'hold';
    await twice(c.locator('.next-form .btn.primary'));
    await sleep(300);
    check('next step: one request while the first is on its way', g.seen.length === 2, `${g.seen.length - 1} sent`);
    check('next step: carries a once key', goodKey(onceOf(g.seen[1])));
    g.release();
    await c.waitForSelector('.task:has-text("Send the scholarship form")');
    check('next step: saved', (await record(c, id)).student.nextStep === 'Send the scholarship form');

    g.mode = 502;
    await c.click('.btn-row .btn:has-text("Done")');
    await c.waitForSelector('.toast');
    check('done refused: the step is still there and the failure is said', await c.locator('.task').count() === 1 && c.errors.length === 0, (await toasts(c)).join(' | '));
    await c.unroute('**/api/**');
  });

  await group('enquiry', async () => {
    const g = await gate(c, (m) => m === 'PATCH', 502);
    await c.click('button[aria-label="Edit the enquiry"]');
    await c.fill('.dialog input[placeholder="July 2027"]', 'January 2028');
    await c.fill('.dialog input[placeholder="86%, CBSE"]', '91%, ICSE');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('enquiry refused: dialog open and the edits kept', await c.inputValue('.dialog input[placeholder="July 2027"]') === 'January 2028' && await c.inputValue('.dialog input[placeholder="86%, CBSE"]') === '91%, ICSE');
    await shot(c, 'failed-enquiry');
    const before = g.seen.length;
    await c.fill('.dialog input[placeholder="180000"]', '99999999');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err:has-text("fee")');
    check('enquiry with a fee of 99999999: stopped before it is sent, with the limit named', g.seen.length === before, await c.locator('.dialog .err').innerText());
    g.mode = 'pass';
    await c.fill('.dialog input[placeholder="180000"]', '1,80,000');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog', { state: 'detached' });
    const d = await record(c, id);
    check('enquiry: saved, and a fee typed with commas is read as rupees', d.student.intake === 'January 2028' && d.fees.quoted === 180000, `intake ${d.student.intake}, quoted ${d.fees.quoted}`);
    await c.unroute('**/api/**');
  });

  await group('consent', async () => {
    const g = await gate(c, is('/consent'), 502);
    await c.click('button.fold-h');
    await c.click('button:has-text("Edit consent")');
    const sms = c.locator('.dialog .chip:has-text("SMS")');
    const was = await sms.getAttribute('aria-pressed');
    await sms.click();
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('consent refused: dialog open with the change still made', await sms.getAttribute('aria-pressed') !== was);
    g.mode = 'pass';
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog', { state: 'detached' });
    check('consent: saved', (await record(c, id)).student.consent.channels.includes('sms') === (was !== 'true'));
    await c.unroute('**/api/**');
  });

  await group('close as lost', async () => {
    const g = await gate(c, (m) => m === 'PATCH', 502);
    await c.click('.id-row .pill');
    await c.click('.menu button:has-text("Close as lost")');
    await c.fill('.dialog input[placeholder="Chose a college closer to home"]', 'Joined a college in Pune');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('close as lost refused: no word of success', !(await toasts(c)).some((t) => /closed as lost/i.test(t)), (await toasts(c)).join(' | '));
    check('close as lost refused: dialog open and the note kept', await c.inputValue('.dialog input[placeholder="Chose a college closer to home"]') === 'Joined a college in Pune');
    await shot(c, 'failed-lost');
    check('close as lost refused: nothing was saved', !(await record(c, id)).student.lostAt);
    g.mode = 'pass';
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.closed-note');
    check('close as lost: saved, and only then the line of success', !!(await record(c, id)).student.lostAt && (await toasts(c)).some((t) => /closed as lost/i.test(t)));
    g.mode = 502;
    await c.click('.closed-note .btn');
    await c.waitForSelector('.toast:has-text("server"), .toast:has-text("wrong"), .toast:has-text("busy")').catch(() => {});
    check('reopen refused: still closed, and no error thrown on the page', await c.locator('.closed-note').count() === 1 && c.errors.length === 0, (await toasts(c)).join(' | '));
    g.mode = 'pass';
    await c.click('.closed-note .btn');
    await c.waitForSelector('.closed-note', { state: 'detached' });
    await c.unroute('**/api/**');
  });

  await group('stage', async () => {
    const g = await gate(c, (m) => m === 'PATCH', 502);
    const before = (await record(c, id)).student.stage;
    const to = before === 'Applied' ? 'Offer' : 'Applied';
    await c.click('.id-row .pill');
    await c.click(`.menu button:has-text("${to}")`);
    await c.waitForSelector('.toast');
    check('stage change refused: the stage is unchanged, a toast says why, no error thrown on the page', (await c.locator('.id-row .pill').innerText()).trim() === before && c.errors.length === 0, (await toasts(c)).join(' | '));
    g.mode = 'pass';
    await c.click('.id-row .pill');
    await c.click(`.menu button:has-text("${to}")`);
    await c.waitForSelector(`.id-row .pill:has-text("${to}")`);
    await c.unroute('**/api/**');
  });

  await group('session', async () => {
    const g = await gate(c, is('/appointments'), 'hold');
    await c.click('[aria-label="Schedule a session"]');
    await c.locator('.dialog .three .pick').nth(0).click();
    await c.locator('.menu button').nth(12).click();
    await twice(c.locator('.dialog .btn.primary'));
    await sleep(300);
    check('session: one request while the first is on its way', g.seen.length === 1 && goodKey(onceOf(g.seen[0])), `${g.seen.length} sent`);
    g.release();
    await c.waitForSelector('.dialog', { state: 'detached' });
    check('session: booked once', (await record(c, id)).upcoming.length >= 1);
    const n = (await record(c, id)).upcoming.length;
    // The same slot again is refused by the server: the dialog stays with the reason.
    g.mode = 'pass';
    await c.click('[aria-label="Schedule a session"]');
    await c.locator('.dialog .three .pick').nth(0).click();
    await c.locator('.menu button').nth(12).click();
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('session in a taken slot: the dialog stays and says why', (await record(c, id)).upcoming.length === n, await c.locator('.dialog .err').innerText());
    await shot(c, 'failed-session');
    await c.click('.dialog button:has-text("Cancel")');
    await c.unroute('**/api/**');
  });

  await group('walk-in registration', async () => {
    await open(c, '/walk-ins', '.frontdesk');
    await c.waitForSelector('.desk-side .card-h');
    const g = await gate(c, (m, u) => m === 'POST' && /\/api\/students$/.test(u), 502);
    await c.fill('.frontdesk input >> nth=0', 'Ishaan Verma');
    await c.fill('.frontdesk input >> nth=1', '9812300456');
    await c.check('.frontdesk input[type=checkbox]');
    await c.click('.frontdesk .btn.primary');
    await c.waitForSelector('.frontdesk .err');
    check('walk-in refused: the form keeps the name and the number', await c.inputValue('.frontdesk input >> nth=0') === 'Ishaan Verma' && await c.inputValue('.frontdesk input >> nth=1') === '9812300456');
    check('walk-in refused: no word of success', !(await toasts(c)).some((t) => /registered/i.test(t)));
    await shot(c, 'failed-walk-in');
    g.mode = 'hold';
    await twice(c.locator('.frontdesk .btn.primary'));
    await sleep(300);
    check('walk-in: one request while the first is on its way, with a once key', g.seen.length === 2 && goodKey(onceOf(g.seen[1])), `${g.seen.length - 1} sent`);
    g.release();
    await c.waitForSelector('text=is registered');
    await c.waitForSelector('.desk-side .li:has-text("Ishaan Verma")');
    check('walk-in: registered once, and the form is cleared for the next visitor', await c.locator('.desk-side .li:has-text("Ishaan Verma")').count() === 1 && await c.inputValue('.frontdesk input >> nth=0') === '');
    await c.unroute('**/api/**');

    // Correcting the entry: a refusal keeps the dialog and what was typed.
    const fix = await gate(c, (m, u) => m === 'PATCH' && /\/walkins\/visits\//.test(u), 502);
    await c.click('.desk-side .li:has-text("Ishaan Verma") button');
    await c.fill('.dialog input >> nth=0', 'Ishaan K Verma');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .err');
    check('correction refused: dialog open and the new name kept', await c.inputValue('.dialog input >> nth=0') === 'Ishaan K Verma');
    fix.mode = 'pass';
    await c.fill('.dialog input >> nth=1', '98123 0045');
    const sent = fix.seen.length;
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .field .err');
    check('correction with a nine-digit number: stopped before it is sent', fix.seen.length === sent, await c.locator('.dialog .field .err').innerText());
    await c.fill('.dialog input >> nth=1', '');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog', { state: 'detached' });
    await c.waitForSelector('.desk-side .li:has-text("Ishaan K Verma")');
    check('correction: saved with a once key', goodKey(onceOf(fix.seen.at(-1))));
    await c.unroute('**/api/**');
  });

  await group('pipeline: move a card', async () => {
    await open(c, '/pipeline', '.deal');
    const lane = (n) => c.locator('.lane').nth(n);
    const from = await c.evaluate(() => [...document.querySelectorAll('.lane')].findIndex((l) => l.querySelectorAll('.deal').length >= 2));
    const to = from === 0 ? 1 : from - 1;
    const first = (await lane(from).locator('.deal b').nth(0).innerText()).trim();
    const second = (await lane(from).locator('.deal b').nth(1).innerText()).trim();
    const g = await gate(c, (m) => m === 'PATCH', 502);
    await lane(from).locator('.deal').nth(0).dragTo(lane(to).locator('.lane-h'));
    await c.waitForSelector('.toast');
    await sleep(400);
    check('move refused: the card is back in its lane, a toast says why, no error thrown on the page', g.seen.length === 1 && await lane(from).locator(`.deal:has-text("${first}")`).count() === 1 && c.errors.length === 0, (await toasts(c)).join(' | '));
    g.mode = 'hold';
    await lane(from).locator(`.deal:has-text("${first}")`).dragTo(lane(to).locator('.lane-h'));
    await sleep(200);
    check('move: the card is dimmed while it is on its way', await c.locator(`.deal:has-text("${first}")`).getAttribute('aria-busy') === 'true');
    await lane(from).locator(`.deal:has-text("${second}")`).dragTo(lane(to).locator('.lane-h'), { force: true });
    await sleep(300);
    check('move: a second drop while the first is on its way sends nothing', g.seen.length === 2, `${g.seen.length - 1} sent`);
    g.mode = 'pass';
    g.release();
    await lane(to).locator(`.deal:has-text("${first}")`).waitFor();
    check('move: the card is in its new lane, and the other one has not moved', await lane(from).locator(`.deal:has-text("${second}")`).count() === 1 && await c.locator(`.deal:has-text("${first}")`).getAttribute('aria-busy') !== 'true');
    await c.unroute('**/api/**');
  });

  // ── Team lead: a booked visitor arrives, and a contact is revealed ─────────────────────────────────────────────
  const l = await signIn('Team lead');
  await group('arrived', async () => {
    const mine = (await call(l, 'GET', '/api/students?page=1')).json.rows.find((r) => !r.lostAt && r.ownerId);
    let booked = false;
    for (const min of [3, 23, 43, 63]) { if ((await call(l, 'POST', '/api/appointments', { studentId: mine.id, kind: 'visit', minutes: 15, startAt: Date.now() + min * 60_000, place: 'Reception' })).status === 200) { booked = true; break; } }
    if (!booked) throw new Error('could not book a visit for today');
    await open(l, '/walk-ins', '.desk-side .li button:has-text("Arrived")');
    const before = (await call(l, 'GET', '/api/walkins/today')).json;
    const who = before.expected.find((e) => !e.arrived).name;
    const g = await gate(l, (m, u) => m === 'POST' && /\/walkins\/arrive\//.test(u), 502);
    const row = l.locator(`.desk-side .li:has-text("${who}"):has(button)`).first();
    await row.locator('button').click();
    await l.waitForSelector('.toast');
    check('arrived refused: the button is still there, and no word of success', await row.locator('button:has-text("Arrived")').count() === 1 && !(await toasts(l)).some((t) => /marked as arrived/.test(t)), (await toasts(l)).join(' | '));
    g.mode = 'hold';
    await twice(row.locator('button'));
    await sleep(300);
    check('arrived: one request while the first is on its way, with a once key', g.seen.length === 2 && goodKey(onceOf(g.seen[1])), `${g.seen.length - 1} sent`);
    await shot(l, 'busy-arrived');
    g.release();
    await l.waitForSelector('.toast:has-text("marked as arrived")');
    await sleep(400);
    const after = (await call(l, 'GET', '/api/walkins/today')).json;
    check('arrived: one visit added, one line of success', after.rows.length === before.rows.length + 1 && (await toasts(l)).filter((t) => /marked as arrived/.test(t)).length === 1, `${before.rows.length} -> ${after.rows.length}`);
    await l.unroute('**/api/**');
  });

  await group('reveal', async () => {
    const team = (await call(l, 'GET', '/api/students?page=1')).json.rows.find((r) => r.phone && !r.lostAt);
    await open(l, `/student/${team.id}`, '.record');
    const left = (await record(l, team.id)).reveal.left;
    const g = await gate(l, is('/reveal'), 502);
    await l.click('.masked button >> nth=0');
    await l.fill('.dialog input', 'Parent asked for a call back today');
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.dialog .err');
    check('reveal refused: dialog open with the reason kept, nothing shown', await l.inputValue('.dialog input') === 'Parent asked for a call back today' && await l.locator('.reveal').count() === 0);
    g.mode = 'hold';
    await twice(l.locator('.dialog .btn.primary'));
    await sleep(300);
    // Every reveal is written to the access log and counted, so it carries no once key: one press must be one request.
    check('reveal: one request while the first is on its way', g.seen.length === 2, `${g.seen.length - 1} sent`);
    g.release();
    await l.waitForSelector('.reveal');
    await sleep(400);
    check('reveal: one of today\'s reveals used, not two', (await record(l, team.id)).reveal.left === left - 1, `${left} -> ${(await record(l, team.id)).reveal.left}`);
    await l.unroute('**/api/**');
  });

  await group('assign from the list', async () => {
    await open(l, '/students', '.tbl tbody tr');
    await gate(l, is('/api/assign'), 502);
    await l.click('.tbl tbody tr >> nth=0 >> .owner.pickable');
    await l.click('.menu button[role="menuitemradio"]:not([aria-checked="true"]) >> nth=0');
    await l.waitForSelector('.toast');
    check('assign refused: a toast says why, no word of success, no error thrown on the page', !(await toasts(l)).some((t) => /is now with/.test(t)) && l.errors.length === 0, (await toasts(l)).join(' | '));
    await l.unroute('**/api/**');
  });

  // ── Manager: void a payment ───────────────────────────────────────────────────────────────────────────────────
  const m = await signIn('Manager');
  await group('void a payment', async () => {
    await open(m, `/student/${id}`, '.record');
    const g = await gate(m, (mm, u) => mm === 'POST' && /\/void$/.test(u), 502);
    await m.click('button[aria-label^="Void the payment of ₹777"]');
    await m.fill('.dialog input', 'Entered for the wrong student');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('.dialog .err');
    check('void refused: dialog open with the reason kept, no word of success', await m.inputValue('.dialog input') === 'Entered for the wrong student' && !(await toasts(m)).some((t) => /voided/i.test(t)));
    await shot(m, 'failed-void');
    g.mode = 'pass';
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('.dialog', { state: 'detached' });
    await m.waitForSelector('.pays li.void');
    check('void: saved', (await record(m, id)).fees.payments.some((p) => p.amount === 777 && p.voidedAt));
    await m.unroute('**/api/**');
  });

  check('no page threw an error', c.errors.length + l.errors.length + m.errors.length === 0, [...c.errors, ...l.errors, ...m.errors].join(' | '));
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
