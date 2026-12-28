// Layout of the working screens at 1440 x 900 and at 390 x 844, in day and in night mode. A pasted link of 140
// characters and a name of 60 letters without a space must wrap inside their cards, the walk-in rows must stay readable
// on a phone, and no screen may scroll sideways. With SHOTS=<folder> every screen is saved as a picture to look at.
const { start, finish, check, group, signIn, call, gate, open, sideways, shot, night } = require('./lib.cjs');

const LONG_NAME = 'Sivaramakrishnavenkatasubramanianbalasubramaniamiyerchettiar'; // 60 letters
const LINK = `https://admissions.example.com/portal/apply?ref=${'a1b2c3d4e5'.repeat(9)}x`; // 140 characters
const SIZES = [['desk', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]];

/** Everything on the page that sticks out of the window or out of its own card. */
const overflows = (page) => page.evaluate(() => {
  const W = window.innerWidth;
  const clipped = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) return true; return false; };
  const out = [];
  for (const el of document.body.querySelectorAll('*')) {
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || getComputedStyle(el).visibility === 'hidden') continue;
    if ((b.right > W + 1 || b.left < -1) && !clipped(el)) out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} ${Math.round(b.left)}..${Math.round(b.right)} of ${W}`);
  }
  // Text boxes that scroll sideways inside themselves hide the end of what they hold.
  // (The students table is the one card meant to scroll inside itself on a phone.)
  for (const el of document.querySelectorAll('.thread, .event, .event p, .id-top, .id-top h1, .card:not(.scroll), .task, .dialog, .li, .results button, .toast')) if (el.scrollWidth > el.clientWidth + 1) out.push(`${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0]} holds ${el.scrollWidth}px in ${el.clientWidth}px`);
  return out.slice(0, 6);
});
/** One screen in one size: nothing sticks out, by day and by night, and a picture of each. */
async function look(page, size, name) {
  await page.waitForTimeout(250);
  const out = await overflows(page);
  check(`${name} at ${size}: nothing sticks out and the page does not scroll sideways`, out.length === 0 && await sideways(page) === 0, out.join(' ; '));
  const whole = size === 'phone' && await page.locator('.dialog, .palette').count() === 0;
  await shot(page, `${name}-${size}-day`, whole);
  await night(page);
  await shot(page, `${name}-${size}-night`, whole);
  await night(page, false);
}

(async () => {
  await start();
  const seed = await signIn('Counsellor');
  const made = await call(seed, 'POST', '/api/students', { name: LONG_NAME, phone: '9833312345', email: `${'verylongmailboxname'.repeat(3)}@example.com`, course: '', college: '', source: 'Referral', consent: true });
  const id = made.json.id;
  check('a student with a 60-letter name is on file', made.status === 200 && !!id, JSON.stringify(made.json));
  await call(seed, 'POST', `/api/students/${id}/note`, { body: `Portal link for the fee: ${LINK}` });
  await call(seed, 'POST', `/api/students/${id}/visit`, { minutes: 30, purpose: `Collected the form from ${LINK}` });
  const rung = await call(seed, 'POST', `/api/students/${id}/call`, {});
  await call(seed, 'POST', `/api/calls/${rung.json.id}/end`, { seconds: 65, notes: `Read out ${LINK}` });
  await call(seed, 'PATCH', `/api/students/${id}`, { nextStep: `Send ${'thescholarshipformandthehostelrules'.repeat(4)}`, nextDueAt: Date.now() - 3_600_000 });
  await call(seed, 'PATCH', `/api/students/${id}`, { intake: 'Julytwothousandtwentysevenorlater', city: 'Thiruvananthapuramnorthcentralwesteasts', marks: 'Ninetyonepointfivepercentintheboardexamination' });
  const walk = await call(seed, 'POST', '/api/students', { name: 'Ananya Raghunathan', phone: '9833367890', course: '', college: '', purpose: `Came with her father to ask about ${LINK}`, consent: true, source: 'Walk-in', channels: ['call', 'whatsapp', 'sms'] });
  check('a walk-in with a long reason is on file', walk.status === 200, JSON.stringify(walk.json));
  await call(seed, 'POST', '/api/students', { name: LONG_NAME.split('').reverse().join(''), phone: '9833354321', course: '', college: '', purpose: 'Fees', consent: true, source: 'Walk-in', channels: ['call'] });
  await seed.context().close();

  for (const [size, viewport] of SIZES) {
    const c = await signIn('Counsellor', { viewport });
    const phone = size === 'phone';

    await group(`record at ${size}`, async () => {
      await open(c, `/student/${id}`, '.record');
      await c.waitForSelector(`.event:has-text("Portal link")`);
      const edge = await c.evaluate(() => { const p = [...document.querySelectorAll('.event p')].find((x) => x.textContent.includes('Portal link')); const card = p.closest('.event'); return { text: Math.round(p.getBoundingClientRect().right), card: Math.round(card.getBoundingClientRect().right), lines: Math.round(p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight)), scroll: document.querySelector('.thread').scrollWidth - document.querySelector('.thread').clientWidth }; });
      check(`record at ${size}: the 140-character link wraps inside its note`, edge.text <= edge.card && edge.lines >= 2 && edge.scroll <= 0, JSON.stringify(edge));
      const head = await c.evaluate(() => { const h = document.querySelector('.id-top h1').getBoundingClientRect(); const card = document.querySelector('.id-top').closest('.card').getBoundingClientRect(); return { name: Math.round(h.right), card: Math.round(card.right), window: window.innerWidth }; });
      check(`record at ${size}: the 60-letter name stays inside its card`, head.name <= head.card && head.card <= head.window, JSON.stringify(head));
      await look(c, size, 'record');
      // The dialogs of the record.
      await c.click('button[aria-label="Record a payment"]');
      await c.fill('.dialog input.num', '12a');
      await c.click('.dialog .btn.primary');
      await c.waitForSelector('.dialog .field .err');
      await look(c, size, 'payment-dialog');
      await c.click('.dialog button:has-text("Cancel")');
      await c.click('[aria-label="Schedule a session"]');
      await c.waitForSelector('.dialog .slot');
      await look(c, size, 'session-dialog-with-student');
      await c.click('.dialog button:has-text("Cancel")');
      await c.click('button[aria-label="Edit the enquiry"]');
      await look(c, size, 'enquiry-dialog');
      await c.click('.dialog button:has-text("Cancel")');
    });

    await group(`students at ${size}`, async () => {
      await open(c, '/students', '.tbl tbody tr');
      await look(c, size, 'students');
      await c.fill('.search input', 'Sivarama');
      await c.waitForFunction(() => document.querySelectorAll('.tbl tbody tr').length === 1);
      await look(c, size, 'students-search');
      await c.click('button:has-text("Add student")');
      await c.fill('.dialog .field:has-text("Mobile number") input', '98765 4321');
      await c.fill('.dialog .field:has-text("Full name") input', 'Meera Pillai');
      await c.check('.dialog input[type=checkbox]');
      await c.click('.dialog .btn.primary');
      await c.waitForSelector('.dialog .field .err');
      await look(c, size, 'add-student-dialog');
      await c.click('.dialog button:has-text("Cancel")');
      await gate(c, (m, u) => m === 'GET' && /^\/api\/students\?/.test(u), 502);
      await c.fill('.search input', 'Zz');
      await c.waitForSelector('.load-error');
      await look(c, size, 'students-failed');
      await c.unroute('**/api/**');
    });

    await group(`today at ${size}`, async () => {
      await open(c, '/today', '.row');
      await look(c, size, 'today');
    });

    await group(`pipeline at ${size}`, async () => {
      await open(c, '/pipeline', '.deal');
      await look(c, size, 'pipeline');
    });

    await group(`walk-ins at ${size}`, async () => {
      await open(c, '/walk-ins', '.desk-side .li');
      await look(c, size, 'walk-ins');
      await c.fill('.frontdesk .field:has-text("Mobile number") input', '----------');
      await c.fill('.frontdesk .field:has-text("full name") input', 'Dev Malhotra');
      await c.check('.frontdesk input[type=checkbox]');
      await c.click('.frontdesk .btn.primary');
      await c.waitForSelector('.frontdesk .field .err');
      await look(c, size, 'walk-ins-bad-number');
    });

    await group(`quick search at ${size}`, async () => {
      await open(c, '/today', '.row');
      await c.click('button.find');
      await c.waitForSelector('.palette input');
      await c.fill('.palette input', 'Sivarama');
      await c.waitForSelector('.palette .results button');
      await look(c, size, 'palette');
      const hit = await c.evaluate(() => { const b = document.querySelector('.palette .results button'); const box = document.querySelector('.palette').getBoundingClientRect(); return { hit: Math.round(b.getBoundingClientRect().right), box: Math.round(box.right), pill: !!b.querySelector('.pill') && b.querySelector('.pill').getBoundingClientRect().right <= box.right }; });
      check(`quick search at ${size}: a 60-letter name is cut with its stage still in view`, hit.hit <= hit.box && hit.pill, JSON.stringify(hit));
      await c.keyboard.press('Escape');
    });
    await c.context().close();

    // The front desk as the team lead sees it: each row names who the visitor is with, or that they are waiting.
    const l = await signIn('Team lead', { viewport });
    await group(`walk-ins for a team lead at ${size}`, async () => {
      await open(l, '/walk-ins', '.desk-side .li.visit');
      const rows = await l.evaluate(() => [...document.querySelectorAll('.desk-side .li.visit')].map((li) => { const name = li.querySelector('b'); const small = li.querySelector('small'); return { row: Math.round(li.getBoundingClientRect().width), name: Math.round(name.parentElement.closest('div').getBoundingClientRect().width), lines: Math.round(small.getBoundingClientRect().height / parseFloat(getComputedStyle(small).lineHeight)), letters: small.textContent.length, text: name.textContent.slice(0, 14) }; }));
      // The time and, on an entry that can still be corrected, the pen take the rest: the name keeps at least half.
      const narrow = rows.filter((r) => r.name < r.row * 0.5);
      check(`walk-ins at ${size}: every row gives the name at least half of its width (${rows.length} rows)`, rows.length > 0 && narrow.length === 0, JSON.stringify(narrow.slice(0, 3)));
      const thin = rows.filter((r) => r.lines > 1 && r.letters / r.lines < 15);
      check(`walk-ins at ${size}: the details run across the row, not a word on each line`, thin.length === 0, JSON.stringify(thin.slice(0, 3)));
      await look(l, size, 'walk-ins-lead');
      await open(l, '/pipeline', '.deal');
      await look(l, size, 'pipeline-lead');
      await open(l, '/students', '.tbl tbody tr');
      await look(l, size, 'students-lead');
    });
    await l.context().close();
  }
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
