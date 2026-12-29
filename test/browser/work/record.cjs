// A student's record. A revealed contact stays for the time the manager set and the dialog says the same number; the
// boxes stop at the lengths the server keeps; typing a reply does not draw the whole thread again; "Today, 5 PM" is not
// offered once it is 4:30 PM at the office; an escalation decided by someone else appears without a reload; and every
// time on the screen is office time, whatever zone the browser is in (run it again with TZ_ID=America/Los_Angeles).
const { start, finish, check, group, signIn, call, gate, open, shot, live, sleep, office, officeAt, officeText, TZ } = require('./lib.cjs');

const until = (t) => sleep(Math.max(0, t - Date.now()));
const record = async (page, id) => (await call(page, 'GET', `/api/students/${id}`)).json;

/** Counts, commit by commit, how many entries of the thread were drawn again. React reports each commit to this hook. */
function countThreadRenders() {
  const seen = { before: new WeakSet(), entries: 0 };
  window.__thread = seen;
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, renderers: new Map(), inject: () => 1, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
    onCommitFiberRoot(_id, root) {
      const now = new WeakSet();
      const todo = [root.current];
      while (todo.length) {
        const f = todo.pop();
        now.add(f);
        // A component that ran in this commit is a fiber that was not in the tree last time and is marked as having done work.
        let up = f.return;
        while (up && up.tag === 7) up = up.return; // 7 is a fragment: the list of entries sits in one
        const inThread = up && up.stateNode instanceof Element && up.stateNode.classList.contains('thread');
        if (inThread && typeof f.type !== 'string' && !seen.before.has(f) && (f.flags & 1)) seen.entries++;
        if (f.sibling) todo.push(f.sibling);
        if (f.child) todo.push(f.child);
      }
      seen.before = now;
    },
  };
}

(async () => {
  await start();
  console.log(`browser time zone: ${TZ}`);
  const c = await signIn('Counsellor', { init: countThreadRenders });
  const l = await signIn('Team lead');
  const m = await signIn('Manager');
  const mine = (await call(c, 'GET', '/api/students?page=1')).json.rows.filter((r) => r.phone && !r.lostAt && r.stage !== 'Enrolled');
  const id = mine[0].id;

  // ── Reveal: started first, because the checks wait on the clock; other checks run meanwhile ───────────────────
  let longReveal = 0;
  await group('reveal: the time the manager set', async () => {
    check('the manager sets 25 seconds', (await call(m, 'POST', '/api/admin/limits', { revealSeconds: 25 })).status === 200);
    await open(l, `/student/${id}`, '.record');
    await l.click('.masked button >> nth=0');
    const said = await l.locator('.dialog .sub').innerText();
    check('the dialog says 25 seconds', /It shows for 25 seconds\./.test(said), said);
    check('the reason stops at the 200 characters the server keeps', await l.getAttribute('.dialog input', 'maxlength') === '200');
    await shot(l, 'reveal-dialog');
    await l.fill('.dialog input', 'Parent asked for a call back today');
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.reveal');
    longReveal = Date.now();
    await shot(l, 'reveal-shown');
  });

  await group('boxes stop at the lengths the server keeps', async () => {
    await open(c, `/student/${id}`, '.record');
    const box = '.composer textarea';
    await c.click('.ch[aria-label="WhatsApp"]');
    check('a message: 4,000', await c.getAttribute(box, 'maxlength') === '4000');
    await c.click('.ch[aria-label="Note"]');
    check('a note: 2,000', await c.getAttribute(box, 'maxlength') === '2000');
    await c.click('.ch[aria-label="Email"]');
    check('an email subject: 160', await c.getAttribute('.composer .subject', 'maxlength') === '160');
    await c.click('.ch[aria-label="WhatsApp"]');

    // Typing stops at the limit and a line says why.
    const g = await gate(c, (mm, u) => mm === 'POST' && /\/(send|note)$/.test(u));
    await c.fill(box, 'a'.repeat(3999));
    await c.locator(box).press('End');
    await c.locator(box).pressSequentially('bcd');
    check('typing stops at 4,000 characters', (await c.inputValue(box)).length === 4000);
    const line = await c.locator('.composer .limit').innerText();
    check('and a line says a message can be up to 4,000 characters', /A message can be up to 4,000 characters\./.test(line), line);
    await shot(c, 'composer-at-limit');
    // A long message turned into a note is over the note's limit: it is kept, not cut, and cannot be saved as it is.
    await c.click('.ch[aria-label="Note"]');
    const over = await c.locator('.composer .limit').innerText();
    check('4,000 characters switched to a note: nothing is cut, Save is off and the line says how long it is', (await c.inputValue(box)).length === 4000 && await c.locator('.composer .btn.primary').isDisabled() && /A note can be up to 2,000 characters\. This one is 4,000\./.test(over), over);
    await shot(c, 'composer-over-limit');
    await c.locator(box).press('Control+Enter');
    await sleep(300);
    check('Ctrl + Enter does not save it either', g.seen.length === 0);
    await c.click('.ch[aria-label="WhatsApp"]');
    await c.click('.composer .btn.primary');
    await c.waitForFunction(() => document.querySelector('.composer textarea').value === '');
    check('exactly 4,000 characters are sent and saved whole', (await record(c, id)).timeline.some((i) => i.kind === 'message' && i.body.length === 4000));
    await c.unroute('**/api/**');

    await c.click('button[aria-label="Call"]');
    await c.waitForSelector('.callbar');
    check('call notes: 2,000', await c.getAttribute('.callbar input', 'maxlength') === '2000');
    await c.click('.callbar .btn');
    await c.waitForSelector('.callbar', { state: 'detached' });
    if (await c.locator('button[aria-label="Edit the next step"]').count()) await c.click('button[aria-label="Edit the next step"]');
    check('a next step: 160', await c.getAttribute('.next-form input', 'maxlength') === '160');
  });

  await group('a call belongs to the browser that placed it', async () => {
    await c.click('button[aria-label="Call"]');
    await c.waitForSelector('.callbar');
    await c.reload();
    await c.waitForSelector('.callbar');
    check('the call bar comes back after a reload', true);
    const other = await signIn('Counsellor');
    await open(other, id);
    await other.waitForSelector('.composer');
    await sleep(500);
    check('another visitor on the same sample account does not see it', await other.locator('.callbar').count() === 0);
    await other.context().close();
    // Ended in a second tab of the same browser while notes are being typed in this one.
    const calls = (await record(c, id)).call;
    await c.fill('.callbar input', 'Asked about the hostel.');
    await call(c, 'POST', `/api/calls/${calls.id}/end`, { seconds: 5, notes: '' });
    await c.waitForSelector('.callbar', { state: 'detached' });
    check('a call ended elsewhere takes its bar with it, and the notes typed here are kept', await c.inputValue('.composer textarea') === 'Asked about the hostel.');
    await c.fill('.composer textarea', '');
  });

  await group('typing a reply does not draw the thread again', async () => {
    for (let i = 0; i < 120; i++) await call(c, 'POST', `/api/students/${id}/note`, { body: `Follow-up note ${i + 1}: spoke about fees, the hostel and the next deadline.` });
    await c.reload();
    await c.waitForSelector('.record');
    const count = () => c.locator('.thread > .event, .thread > .msg, .thread > .sys').count();
    check('the record opens with its newest hundred entries', await count() === 100, String(await count()));
    // The way to the rest: the entry the reader was looking at stays where it was, and nothing is shown twice.
    await c.evaluate(() => { document.querySelector('.thread').scrollTop = 0; });
    const top = () => c.evaluate(() => { const e = document.querySelector('.thread'); const a = [...e.querySelectorAll('.event')].find((x) => x.textContent.includes('Follow-up note 60:')); return a ? Math.round(a.getBoundingClientRect().top) : null; });
    const was = await top();
    await c.click('.thread .earlier');
    await c.waitForFunction(() => document.querySelectorAll('.thread > .event, .thread > .msg, .thread > .sys').length > 100);
    check('Show earlier adds the entries before them and leaves the reader in place', was !== null && Math.abs(await top() - was) <= 40, `${was} then ${await top()}`);
    const notes = await c.locator('.thread > .event p').allInnerTexts();
    check('every note is there once', [1, 21, 60, 120].every((n) => notes.filter((t) => t.startsWith(`Follow-up note ${n}:`)).length === 1), `${notes.length} entries with text`);
    check('and at the start there is nothing earlier to ask for', await c.locator('.thread .earlier').count() === 0);
    await call(c, 'POST', `/api/students/${id}/note`, { body: 'One more note, written elsewhere.' });
    await c.waitForSelector('.thread .event:has-text("One more note, written elsewhere.")');
    const after = await c.locator('.thread > .event p').allInnerTexts();
    check('a new entry leaves no gap between the earlier ones and the newest hundred', Array.from({ length: 120 }, (_, i) => i + 1).every((n) => after.filter((t) => t.startsWith(`Follow-up note ${n}:`)).length === 1));
    const entries = await count();
    await sleep(1500); // let the live updates from those notes pass
    const mounted = await c.evaluate(() => window.__thread.entries);
    check('the counter sees the thread being drawn', mounted >= entries && entries >= 120, `${entries} entries, ${mounted} drawn so far`);
    await c.click('.composer textarea');
    // A reload of the record in the middle of the typing draws the thread once, and rightly; only the keys are counted.
    const reloads = await gate(c, (mm, u) => mm === 'GET' && u === `/api/students/${id}`);
    await c.evaluate(() => { window.__thread.entries = 0; });
    const t0 = Date.now();
    await c.locator('.composer textarea').pressSequentially('Here is the fee structure for this year.', { delay: 15 });
    const drawn = await c.evaluate(() => window.__thread.entries);
    check('forty keys typed with over 120 entries above: no entry is drawn again', drawn <= reloads.seen.length * entries, `${drawn} entry renders in ${Date.now() - t0} ms, ${reloads.seen.length} reloads of the record meanwhile`);
    await c.unroute('**/api/**');
    await c.fill('.composer textarea', '');
    // A new copy of the record still redraws it: the thread is not frozen.
    await c.evaluate(() => { window.__thread.entries = 0; });
    await live(c, 'interaction', { studentId: id });
    await c.waitForFunction(() => window.__thread.entries > 0);
    check('a reload of the record draws the thread again', true);
  });

  await group('reveal: still there after 21 seconds, gone after 25', async () => {
    if (!longReveal) throw new Error('the reveal did not start');
    await until(longReveal + 21_500);
    check('shown at 21.5 seconds (it used to go at 20 whatever the setting)', await l.locator('.reveal').count() === 1);
    await until(longReveal + 26_500);
    check('hidden at 26.5 seconds', await l.locator('.reveal').count() === 0 && await l.locator('.masked button').count() >= 1);
  });

  await group('reveal: a shorter time', async () => {
    check('the manager sets 10 seconds', (await call(m, 'POST', '/api/admin/limits', { revealSeconds: 10 })).status === 200);
    await l.reload();
    await l.waitForSelector('.record');
    await l.click('.masked button >> nth=0');
    const said = await l.locator('.dialog .sub').innerText();
    check('the dialog says 10 seconds', /It shows for 10 seconds\./.test(said), said);
    await l.fill('.dialog input', 'Second look: the number was misheard');
    const before = (await record(l, id)).reveal.left;
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.reveal');
    const t0 = Date.now();
    await until(t0 + 8_500);
    check('shown at 8.5 seconds', await l.locator('.reveal').count() === 1);
    await until(t0 + 11_500);
    check('hidden at 11.5 seconds', await l.locator('.reveal').count() === 0);
    check('a second look is a second reveal, with its own reason in the log', (await record(l, id)).reveal.left === before - 1);

    // The answer's own time wins when it differs from what the record said when it was opened.
    await gate(l, (mm, u) => mm === 'POST' && /\/reveal$/.test(u), 200, { body: { value: '+91 90000 00000', hideAfterMs: 2000, left: 2 } });
    await l.click('.masked button >> nth=0');
    await l.fill('.dialog input', 'Checking the time on the answer');
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.reveal');
    const t1 = Date.now();
    await until(t1 + 1_200);
    const early = await l.locator('.reveal').count();
    await until(t1 + 3_000);
    check('an answer that says 2 seconds is hidden after 2 seconds', early === 1 && await l.locator('.reveal').count() === 0);
    await l.unroute('**/api/**');
    await call(m, 'POST', '/api/admin/limits', { revealSeconds: 20 });
  });

  await group('an escalation decided by someone else', async () => {
    await open(c, `/student/${id}`, '.record');
    await c.evaluate(() => { window.__sameVisit = true; });
    const { reasons } = (await call(c, 'GET', '/api/escalations')).json;
    const raised = await call(c, 'POST', `/api/students/${id}/escalate`, { reason: reasons[0], note: 'Family asks for the fee in three parts.' });
    check('the counsellor escalates (through the API, so the screen is not told)', raised.status === 200, JSON.stringify(raised.json));
    await sleep(700);
    const already = await c.locator('.card.esc.open').count();
    await live(c, 'interaction', { studentId: id });
    await c.waitForSelector('.card.esc.open');
    check('the record\'s own event brings the "Escalated" card', true, already ? 'the server already sends this event' : 'not shown until the event');
    await shot(c, 'escalation-open');

    const waiting = (await call(l, 'GET', '/api/escalations')).json.rows.find((e) => e.studentId === id && e.status === 'open');
    const settled = await call(l, 'POST', `/api/escalations/${waiting.id}/settle`, { note: 'Approved: three parts, the first one this week.' });
    check('the team lead decides it', settled.status === 200, JSON.stringify(settled.json));
    await sleep(700);
    const shown = await c.locator('.card.esc.done').count();
    await live(c, 'interaction', { studentId: id });
    await c.waitForSelector('.card.esc.done:has-text("Approved: three parts")');
    check('the event brings the decision to the open record', await c.locator('.card.esc.open').count() === 0, shown ? 'the server already sends this event' : 'not shown until the event');
    check('without a reload of the page', await c.evaluate(() => window.__sameVisit === true));
    await shot(c, 'escalation-decided');
  });

  await group('times are office time', async () => {
    const now = Date.now();
    await open(c, `/student/${id}`, '.record');
    await c.click('.ch[aria-label="Note"]');
    await c.fill('.composer textarea', 'Checked the clock on this note');
    await c.click('.composer .btn.primary');
    await c.waitForSelector('.event:has-text("Checked the clock on this note")');
    const item = (await record(c, id)).timeline.find((i) => i.body === 'Checked the clock on this note');
    const want = officeText(item.at, { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
    const got = await c.locator('.event:has-text("Checked the clock on this note") time').innerText();
    check('a note shows the office clock time', got === want, `screen ${got}, office ${want}`);

    // A next step for "Tomorrow" is due at 10 AM at the office, not at 10 AM where the browser is.
    if (await c.locator('button[aria-label="Edit the next step"]').count()) await c.click('button[aria-label="Edit the next step"]');
    await c.fill('.next-form input', 'Call about the hostel');
    await c.click('.next-form .pick');
    await c.click('.menu button:has-text("Tomorrow")');
    await c.click('.next-form .btn.primary');
    await c.waitForSelector('.task:has-text("Call about the hostel")');
    const o = office(now);
    const dueAt = (await record(c, id)).student.nextDueAt;
    check('"Tomorrow" is saved as 10 AM tomorrow at the office', dueAt === officeAt(o.year, o.month, o.day + 1, 10), `saved ${new Date(dueAt).toISOString()}`);

    // The session dialog: its days are office days, and the time picked is that time at the office.
    const g = await gate(c, (mm, u) => mm === 'POST' && u === '/api/appointments');
    await c.click('[aria-label="Schedule a session"]');
    await c.locator('.dialog .three .pick').nth(0).click();
    const first = await c.locator('.menu button').nth(0).innerText();
    const today = `Today, ${officeText(now, { weekday: 'short', day: 'numeric', month: 'short' })}`;
    check('the first day offered is today at the office', first.trim() === today, `screen "${first.trim()}", office "${today}"`);
    await c.locator('.menu button').nth(3).click();
    await c.locator('.dialog .three .pick').nth(1).click();
    await c.click('.menu button:has-text("7:15 PM")');
    await shot(c, 'session-dialog');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog', { state: 'detached' });
    const sent = JSON.parse(g.seen[0].body).startAt;
    check('7:15 PM three days on is sent as that time at the office', sent === officeAt(o.year, o.month, o.day + 3, 19, 15), new Date(sent).toISOString());
    await c.unroute('**/api/**');
    const up = await c.locator('.card:has(.card-h:has-text("Upcoming"))').innerText();
    check('and the record shows it as 7:15 PM', /7:15 PM/.test(up), up);
  });

  // ── "Today, 5 PM": a page whose clock is set by hand. Nothing is sent from it while the clock is wrong. ────────
  await group('next step: today, 5 PM', async () => {
    const t = await signIn('Counsellor');
    const free = mine.find((r) => r.id !== id);
    await open(t, `/student/${free.id}`, '.record');
    if (await t.locator('button[aria-label="Edit the next step"]').count()) await t.click('button[aria-label="Edit the next step"]');
    const g = await gate(t, () => true, 'drop');
    const o = office(Date.now());
    const offered = async () => { await t.click('.next-form .pick'); const all = await t.locator('.menu button').allInnerTexts(); await t.keyboard.press('Escape'); return all.map((x) => x.trim()); };

    await t.clock.setFixedTime(officeAt(o.year, o.month, o.day, 16, 29));
    await t.fill('.next-form input', 'Ring the parent');
    let all = await offered();
    check('at 4:29 PM office time "Today, 5 PM" is offered', all[0] === 'Today, 5 PM' && all.length === 4, all.join(' | '));
    await t.click('.next-form .pick');
    await t.click('.menu button:has-text("Today, 5 PM")');
    check('and can be chosen', /Today, 5 PM/.test(await t.locator('.next-form .pick').innerText()));

    await t.clock.setFixedTime(officeAt(o.year, o.month, o.day, 16, 31));
    await t.fill('.next-form input', 'Ring the parent today');
    all = await offered();
    check('at 4:31 PM it is not offered', !all.includes('Today, 5 PM') && all.join('|') === 'Tomorrow|In 3 days|Next week', all.join(' | '));
    check('and the form has moved to Tomorrow', /Tomorrow/.test(await t.locator('.next-form .pick').innerText()));
    await shot(t, 'next-step-after-430');

    // The form is left open over 5 PM with "Today, 5 PM" still showing: saving says so and sends nothing.
    await t.clock.setFixedTime(officeAt(o.year, o.month, o.day, 16, 0));
    await t.fill('.next-form input', 'Ring the parent');
    await t.click('.next-form .pick');
    await t.click('.menu button:has-text("Today, 5 PM")');
    await t.clock.setFixedTime(officeAt(o.year, o.month, o.day, 17, 5));
    const sentBefore = g.seen.filter((s) => s.method === 'PATCH').length;
    await t.click('.next-form .btn.primary');
    await t.waitForSelector('.next-form .err');
    const said = await t.locator('.next-form .err').innerText();
    check('a form left open past 5 PM does not save an overdue step', /Today, 5 PM has passed/.test(said) && g.seen.filter((s) => s.method === 'PATCH').length === sentBefore && await t.inputValue('.next-form input') === 'Ring the parent', said);
    await shot(t, 'next-step-passed');
    await t.context().close();
  });

  check('no page threw an error', c.errors.length + l.errors.length + m.errors.length === 0, [...c.errors, ...l.errors, ...m.errors].join(' | '));
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
