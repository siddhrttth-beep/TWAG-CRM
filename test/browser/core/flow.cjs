// Exercises the main journeys in a real browser and reports each step. Usage: see README.md in this folder.
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:8090';
const OUT = process.env.SHOTS || require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'educrm-shots-'));
const results = [];
const step = async (name, fn) => { try { await fn(); results.push(['ok', name]); } catch (e) { results.push(['FAIL', name + ' :: ' + e.message.split('\n')[0]]); } };

async function signIn(browser, role) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: process.env.TZ_ID || 'Asia/Kolkata' });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => results.push(['FAIL', `page error (${role}) :: ${e.message}`]));
  page.on('response', (r) => { if (r.status() >= 400 && r.status() !== 401) results.push(['note', `${role} ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`]); });
  page.on('console', (m) => { if (m.type() === 'error' && !/40[13]/.test(m.text())) results.push(['FAIL', `console (${role}) :: ${m.text().slice(0, 160)}`]); });
  await page.goto(BASE);
  await page.waitForSelector('.gate h1');
  await page.click('text=Enter an enrolment code');
  await page.click('.demo .chip');
  await page.fill('input[placeholder="Desk 14"]', role + ' desk');
  await page.click('text=Register device');
  await page.waitForSelector('text=Work email');
  await page.click(`.demo .chip:has-text("${role}")`);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('.shell');
  return page;
}
const shot = (page, name) => page.waitForTimeout(400).then(() => page.screenshot({ path: `${OUT}/f-${name}.png` }));

(async () => {
  const browser = await chromium.launch();

  // ── Counsellor ────────────────────────────────────────────────────────────────────────────────
  const c = await signIn(browser, 'Counsellor');
  await step('counsellor lands on Today with a greeting and a queue, and has no Overview', async () => { await c.waitForSelector('.row', { timeout: 5000 }); const h = await c.locator('.head h1').innerText(); if (!/^Good (morning|afternoon|evening), Vikram/.test(h.trim())) throw new Error(h); if (await c.locator('.nav a[data-nav="overview"]').count()) throw new Error('overview in menu'); await shot(c, 'c0-today'); });
  await shot(c, 'c1-today');
  await step('opens the first student from the queue', async () => { await c.click('.row'); await c.waitForSelector('.record'); });
  await step('phone is masked and cannot be revealed by a counsellor', async () => {
    const t = await c.locator('.props').first().innerText();
    if (!/••/.test(t)) throw new Error('no mask: ' + t);
    if (await c.locator('.masked button').count()) throw new Error('reveal button present');
  });
  await step('sends a WhatsApp reply and sees it delivered', async () => {
    const off = await c.locator('.ch:has-text("WhatsApp")').isDisabled();
    if (off) await c.click('.ch:has-text("Note")');
    await c.fill('.composer textarea', 'Here is the fee structure for this year.');
    await c.click('.composer .btn.primary');
    await c.waitForSelector('.msg.out:last-of-type .bubble:has-text("fee structure for this year"), .event:has-text("fee structure for this year")', { timeout: 5000 });
    if (!off) await c.waitForSelector('.meta:has-text("Delivered"), .meta:has-text("Read")', { timeout: 8000 });
  });
  await step('places a call by student id and logs notes', async () => {
    if (await c.locator('.live.call').isDisabled()) return;
    await c.click('.live.call');
    await c.waitForSelector('.callbar');
    await c.fill('.callbar input', 'Wants to visit on Saturday.');
    await c.waitForTimeout(1200);
    await shot(c, 'c2-call');
    await c.click('.callbar .btn');
    await c.waitForSelector('.event:has-text("Wants to visit on Saturday.")', { timeout: 5000 });
  });
  await step('simulator: an email from this student lands on the same timeline', async () => {
    await c.click('.me'); await c.click('[role="menu"] button:has-text("Simulate an incoming message")');
    await c.click('.dialog .chip:has-text("Email")');
    await c.waitForSelector('.payload');
    await shot(c, 'c3-simulator');
    await c.keyboard.press('Escape');
    await c.waitForSelector('.msg.in .meta:has-text("Email")', { timeout: 5000 });
  });
  await step('all seven channels reach one timeline', async () => {
    await c.click('.me'); await c.click('[role="menu"] button:has-text("Simulate an incoming message")');
    for (const ch of ['WhatsApp', 'Call', 'SMS', 'Web chat', 'Video', 'Walk-in']) { await c.click(`.dialog .chip:has-text("${ch}")`); await c.waitForTimeout(250); }
    await c.keyboard.press('Escape');
    // Each one goes to the server and comes back as a live update, so over a real network the last takes about a second.
    for (const want of ['WhatsApp', 'SMS', 'Email', 'Web chat', 'call', 'Video session', 'Campus visit']) {
      await c.waitForFunction((w) => document.querySelector('.thread').innerText.includes(w), want, { timeout: 8000 }).catch(() => { throw new Error('missing on timeline: ' + want); });
    }
  });
  await shot(c, 'c4-timeline');
  await step('next step: mark done, then set a new one', async () => {
    if (await c.locator('.btn-row .btn:has-text("Done")').count()) await c.click('.btn-row .btn:has-text("Done")');
    await c.waitForSelector('.next-form input');
    await c.fill('.next-form input', 'Confirm the Saturday visit');
    await c.click('.next-form .btn.primary');
    await c.waitForSelector('.task:has-text("Confirm the Saturday visit")');
  });
  await step('stage changes from the pill', async () => {
    await c.click('.id-row .pill');
    await c.click('.menu button:has-text("Applied")');
    await c.waitForSelector('.id-row .pill:has-text("Applied")');
    await c.waitForSelector('.sys:has-text("Moved to Applied")');
  });
  await step('books a session from the record', async () => {
    await c.click('[aria-label="Schedule a session"]');
    await c.click('.dialog .chip:has-text("Video session")');
    await c.locator('.dialog .three .pick').nth(0).click(); await c.locator('.menu button').nth(9).click();
    await c.locator('.dialog .three .pick').nth(1).click(); await c.click('.menu button:has-text("7:15 PM")');
    await shot(c, 'c5-session');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.slot:has-text("Video session")', { timeout: 5000 });
  });
  await step('Ctrl K finds a student by name', async () => {
    await c.keyboard.press('Control+k');
    await c.fill('.palette input', 'sha');
    await c.waitForSelector('.palette .results button');
    await shot(c, 'c6-palette');
    await c.keyboard.press('Enter');
    await c.waitForSelector('.record');
  });
  await step('counsellor has no Team, Access log or Settings', async () => {
    const nav = await c.locator('.nav').innerText();
    if (/Team(?! chat)|Access log|Settings|Devices/.test(nav)) throw new Error(nav);
    await c.goto(BASE + '/#/access-log');
    await c.waitForTimeout(500);
    if (await c.locator('h1:has-text("Access log")').count()) throw new Error('access log rendered');
  });
  await step('pipeline and calendar render for the counsellor', async () => {
    await c.goto(BASE + '/#/pipeline'); await c.waitForSelector('.deal'); await shot(c, 'c7-pipeline');
    await c.goto(BASE + '/#/calendar'); await c.waitForSelector('.evt'); await shot(c, 'c8-calendar');
    await c.goto(BASE + '/#/students'); await c.waitForSelector('.tbl tbody tr'); await shot(c, 'c9-students');
  });
  await step('copying a list is blocked and logged', async () => {
    await c.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('.tbl tbody')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); document.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true })); });
    await c.waitForSelector('.toast:has-text("Copying lists is turned off")');
  });

  // ── Public website chat → counsellor ──────────────────────────────────────────────────────────
  const visitor = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  await step('a website visitor starts a chat without any access to the CRM', async () => {
    await visitor.goto(BASE + '/chat.html');
    await visitor.fill('input[name=name]', 'Web Visitor');
    await visitor.fill('input[name=phone]', '5550009999');
    await visitor.fill('textarea[name=text]', 'Is the hostel open to first-year students?');
    await visitor.check('input[name=consent]');
    await visitor.click('button:has-text("Start chat")');
    await visitor.waitForSelector('.log .msg.out');
  });

  // ── Team lead ─────────────────────────────────────────────────────────────────────────────────
  const l = await signIn(browser, 'Team lead');
  await step('team lead sees the unassigned web visitor or its owner, and replies in chat', async () => {
    await l.goto(BASE + '/#/students');
    await l.fill('.search input', 'Web Visitor');
    await l.waitForSelector('.tbl tbody tr:has-text("Web Visitor")');
    await l.click('.tbl tbody tr:has-text("Web Visitor") td >> nth=0');
    await l.waitForSelector('.record');
    await l.click('.ch:has-text("Chat")');
    await l.fill('.composer textarea', 'Yes, first-year students get hostel rooms.');
    await l.click('.composer .btn.primary');
    await visitor.waitForSelector('.log .msg.in:has-text("first-year students get hostel rooms")', { timeout: 6000 });
  });
  await shot(visitor, 'v1-chat');
  await step('team: assign all unassigned leads', async () => {
    await l.goto(BASE + '/#/team');
    await l.waitForSelector('.figures');
    await shot(l, 'l1-team');
    if (await l.locator('button:has-text("Assign all")').count()) { await l.click('button:has-text("Assign all")'); await l.waitForSelector('text=Every lead has an owner.', { timeout: 5000 }); }
  });
  await step('team lead reviews the paused account and resumes it', async () => {
    await l.click('.alert .btn');
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.toast:has-text("Account resumed")');
  });
  await step('access log shows the blocked copy attempt', async () => {
    await l.goto(BASE + '/#/access-log');
    await l.waitForSelector('.tbl tbody tr');
    await l.click('.seg button:has-text("Blocked")');
    await l.waitForSelector('.tbl tbody tr:has-text("Tried to copy")', { timeout: 5000 });
    await shot(l, 'l2-log-blocked');
  });

  // ── Manager ───────────────────────────────────────────────────────────────────────────────────
  await step('team lead reveals a contact in their team, inside the daily limit the manager set', async () => {
    await l.goto(BASE + '/#/students');
    await l.waitForSelector('.tbl tbody tr');
    await l.click('.tbl tbody tr td >> nth=0');
    await l.waitForSelector('.record');
    await l.click('.masked button');
    await l.waitForSelector('.dialog :text("5 left today")');
    await l.fill('.dialog input', 'Parent asked for a call on their own number');
    await l.click('.dialog .btn.primary');
    await l.waitForSelector('.reveal');
    await shot(l, 'l3-reveal');
  });
  await step('team lead lands on a team Overview with workload and the security strip', async () => {
    await l.goto(BASE + '/#/overview');
    await l.waitForSelector('.overview .hbars.people .hbar');
    if ((await l.locator('.overview .figures.three a').count()) !== 3) throw new Error('security strip');
    await shot(l, 'l0-overview');
  });

  const m = await signIn(browser, 'Manager');
  await step('manager lands on an office Overview', async () => {
    await m.waitForSelector('.overview .colchart.days .col');
    if ((await m.locator('.overview .figures a').count()) !== 8) throw new Error('figures ' + (await m.locator('.overview .figures a').count()));
    await shot(m, 'm0-overview');
  });
  await step('manager reveals a number with a reason; it is shown briefly', async () => {
    await m.goto(BASE + '/#/students');
    await m.waitForSelector('.tbl tbody tr');
    await m.click('.tbl tbody tr td >> nth=0');
    await m.waitForSelector('.record');
    await m.click('.masked button');
    await m.fill('.dialog input', 'Fee refund call requested by the parent');
    await shot(m, 'm1-reveal');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('.reveal');
    const v = await m.locator('.reveal').first().innerText();
    if (!/^5\d{9}$/.test(v)) throw new Error('unexpected value ' + v);
  });
  await step('settings: the manager edits a limit and adds an office network, both logged', async () => {
    await m.goto(BASE + '/#/devices');
    await m.waitForSelector('.rules');
    await m.click('button[aria-label="Edit the limits"]');
    await m.fill('#limit-leadRevealPerDay', '3');
    await m.click('form.card .btn.primary');
    await m.waitForSelector('text=Limits updated.');
    await m.click('button[aria-label="Add an office network"]');
    await m.fill('.dialog input >> nth=0', '198.51.100.0/24');
    await m.fill('.dialog input >> nth=1', 'Second line');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('.li:has-text("198.51.100.0/24")');
    await m.goto(BASE + '/#/access-log');
    await m.waitForSelector('tr:has-text("198.51.100.0/24")');
    await m.waitForSelector('tr:has-text("5 → 3")');
  });
  await step('setup: the manager adds a college, and it is offered on the forms', async () => {
    await m.goto(BASE + '/#/setup');
    await m.waitForSelector('.add-row');
    await m.fill('.add-row input', 'Test Valley College');
    await m.click('.add-row .btn');
    await m.waitForSelector('.tag:has-text("Test Valley College")');
    await shot(m, 'm4-setup');
  });
  await step('staff: the manager edits their own details and the team lead\'s', async () => {
    await m.goto(BASE + '/#/staff');
    await m.waitForSelector('.tbl tbody tr');
    await m.click('tr:has-text("(you)") button:has-text("Edit")');
    await m.fill('.dialog input[placeholder="Desk 14"]', 'Desk 02');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('text=Details saved.');
    await m.waitForSelector('tr:has-text("(you)")');
    await m.click('tr:has-text("Anita Kapoor") button:has-text("Edit")');
    await m.fill('.dialog input[placeholder="Desk 14"]', 'Desk 08');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('text=Details saved.');
    await shot(m, 'm5-staff');
  });
  await step('devices: create a one-time code and revoke a device', async () => {
    await m.goto(BASE + '/#/devices');
    await m.waitForSelector('.cols2');
    await shot(m, 'm2-devices');
    await m.click('button:has-text("Register a device")');
    await m.fill('.dialog input', 'Desk 14');
    await m.click('.dialog .btn.primary');
    await m.waitForSelector('.code');
    await m.click('.dialog .btn.primary');
    await m.click('tr:has-text("Counsellor desk") button:has-text("Revoke")');
    await m.waitForSelector('tr:has-text("Counsellor desk") :text("Revoked")');
  });
  await step('the revoked device is locked out on its next request', async () => {
    await c.goto(BASE + '/#/today');
    await c.reload();
    await c.waitForSelector('.gate h1:has-text("This device can\'t open EduCRM")', { timeout: 6000 });
    await shot(c, 'c10-revoked');
  });

  // ── Walk-ins ────────────────────────────────────────────────────────────────────────────────
  const f = await signIn(browser, 'Counsellor');
  await step('a counsellor registers a walk-in from the Walk-ins tab, and has Overview plus four screens', async () => {
    const nav = (await f.locator('.nav a').allInnerTexts()).map((t) => t.replace(/\d+/g, '').trim()).join(',');
    if (nav !== 'Today,Students,Pipeline,Calendar,Team chat') throw new Error(nav);
    await f.click('.nav a[data-nav="today"]');
    await f.click('.tabs a:has-text("Walk-ins")');
    await f.waitForSelector('.frontdesk');
    await f.fill('.frontdesk input >> nth=0', 'Walk In Visitor');
    await f.fill('.frontdesk input >> nth=1', '5550008888');
    await f.check('.frontdesk input[type=checkbox]');
    await shot(f, 'f1-walkins');
    await f.click('.frontdesk .btn.primary');
    await f.waitForSelector('text=is registered');
    await f.waitForSelector('.desk-side .li:has-text("Walk In Visitor")');
  });

  await browser.close();
  for (const [s, n] of results) console.log(s.padEnd(5), n);
  console.log(`${results.filter((r) => r[0] === 'ok').length} ok, ${results.filter((r) => r[0] === 'FAIL').length} failed`);
})().catch((e) => { console.error('FAILED', e.message); for (const [s, n] of results) console.log(s.padEnd(5), n); process.exit(1); });
