// The new features end to end against the demo server: escalation up the three levels, notices, staff messages,
// least-workload assignment, Setup done in place, an added channel, and the limits without a fixed group.
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://localhost:8090'; const OUT = process.argv[2] || process.env.SHOTS || require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'educrm-shots-'));
const steps = []; const errs = [];
/** Waits for something to become true, up to eight seconds: over a real network an answer takes longer than on this machine. */
const within = async (is, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (await is().catch(() => false)) return true; return false; };
const ok = (name, cond, extra = '') => { steps.push(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ' — ' + extra : ''}`); };
async function signIn(b, role, ip) {
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, timezoneId: process.env.TZ_ID || 'Asia/Kolkata', reducedMotion: 'reduce', extraHTTPHeaders: { 'x-forwarded-for': ip } });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errs.push(role + ': ' + String(e.message).slice(0, 200)));
  p.on('console', (m) => m.type() === 'error' && !/401|423/.test(m.text()) && errs.push(role + ': ' + m.text().slice(0, 200)));
  await p.goto(BASE); await p.waitForSelector('.gate h1');
  if (await p.locator('text=Enter an enrolment code').count()) { await p.click('text=Enter an enrolment code'); await p.click('.demo .chip'); await p.fill('input[placeholder="Desk 14"]', 'New ' + role); await p.click('text=Register device'); }
  await p.waitForSelector('text=Work email'); await p.click(`.demo .chip:has-text("${role}")`); await p.click('button:has-text("Sign in")'); await p.waitForSelector('.shell');
  return p;
}
const shot = (p, name, sel) => (sel ? p.locator(sel).first().screenshot({ path: `${OUT}/${name}.png` }) : p.screenshot({ path: `${OUT}/${name}.png` }));
(async () => {
  const b = await chromium.launch();
  const c = await signIn(b, 'Counsellor', '203.0.113.31');
  // 1 · counsellor escalates a student
  await c.goto(`${BASE}/#/students`); await c.waitForSelector('table tbody tr'); await c.locator('table tbody tr td').first().click(); await c.waitForSelector('.record');
  const student = (await c.locator('.id-top h1').innerText()).trim();
  ok('record shows Escalate and Discuss', await c.locator('button:has-text("Escalate")').count() === 1 && await c.locator('a:has-text("Discuss")').count() === 1);
  await c.click('button:has-text("Escalate")'); await c.waitForSelector('.dialog'); await shot(c, 'c-escalate-dialog', '.dialog');
  await c.selectOption('.dialog select', 'Fee waiver or discount'); await c.fill('.dialog textarea', 'The family asks to pay the fee in three parts instead of two.');
  await c.click('.dialog button:has-text("Escalate")'); await c.waitForSelector('.card.esc.open');
  ok('escalation card on the record', /Escalated/.test(await c.locator('.card.esc').innerText()), (await c.locator('.card.esc').innerText()).replace(/\n/g, ' | ').slice(0, 140));
  ok('Escalate button gone while one is open', await c.locator('.head button:has-text("Escalate")').count() === 0);
  await shot(c, 'c-record');
  // 2 · counsellor messages the team lead, with a phone number that must not get through
  await c.click('a:has-text("Discuss")'); await c.waitForSelector('.chatgrid'); await shot(c, 'c-messages-pick');
  await c.click('.people .li:has-text("Anita Kapoor")'); await c.waitForSelector('.composer textarea');
  ok('student is attached to the message', (await c.locator('.attach').innerText()).includes(student));
  await c.fill('.composer textarea', 'Can you look at this one? Father is on 5550123456.'); await c.click('.composer button:has-text("Send")'); await c.waitForSelector('.msg.out .bubble:has-text("Can you look at this one?")');
  const sent = await c.locator('.msg.out .bubble').last().innerText();
  ok('phone number is taken out of the message', sent.includes('[number removed]') && !sent.includes('5550123456'), sent.replace(/\n/g, ' | '));
  await shot(c, 'c-messages');

  // 3 · team lead is told, sees it on Team, passes it to the manager
  const l = await signIn(b, 'Team lead', '203.0.113.32');
  ok('lead: bell shows a new notice', await within(async () => await l.locator('.bell .n.new').count() === 1), await l.locator('.bell').innerText());
  ok('lead: Messages shows an unread count', await within(async () => await l.locator('.nav a[data-nav="messages"] .n.new').count() === 1));
  await l.click('.bell'); await l.waitForSelector('.notices'); await shot(l, 'l-notices', '.notices');
  ok('lead: notice names the student', (await l.locator('.notices').innerText()).includes(student));
  await l.keyboard.press('Escape'); await l.goto(`${BASE}/#/team`); await l.waitForSelector('.esc-list'); await shot(l, 'l-team');
  ok('lead: Escalations card lists it with Decide', await l.locator('.esc-list .li:has-text("' + student + '") button:has-text("Decide")').count() === 1);
  await l.click('.esc-list button:has-text("Decide")'); await l.waitForSelector('.dialog'); await shot(l, 'l-decide-dialog', '.dialog');
  await l.fill('.dialog textarea', 'Above my limit, needs your call.'); await l.click('.dialog button:has-text("Pass to the manager")'); await l.waitForTimeout(600);
  ok('lead: after passing it shows as with the manager', await within(async () => /With the manager/.test(await l.locator('.esc-list').innerText())));
  await l.goto(`${BASE}/#/messages`); await l.waitForSelector('.people'); await l.click('.people .li:has-text("Vikram Singh")'); await l.waitForSelector('.msg.in');
  ok('lead: sees the message and the shared student link', await l.locator('.msg.in a.shared').count() === 1); await shot(l, 'l-messages');

  // 4 · manager settles it; counsellor gets the decision
  const m = await signIn(b, 'Manager', '203.0.113.33');
  ok('manager: Team shows a waiting count in the menu', await within(async () => await m.locator('.nav a[data-nav="team"] .n.new').count() === 1));
  await m.goto(`${BASE}/#/team`); await m.waitForSelector('.esc-list');
  await m.click('.esc-list button:has-text("Decide")'); await m.fill('.dialog textarea', 'Approved: three parts, the first before 10 January.'); await m.click('.dialog button:has-text("Send decision")'); await m.waitForTimeout(600);
  ok('manager: it moves to settled', /settled by Priya Menon/.test(await m.locator('.esc-list').innerText()));
  await c.goto(`${BASE}/#/students`); await c.waitForTimeout(300); await c.goBack(); await c.waitForTimeout(300);
  await c.goto(`${BASE}/#/today`); await c.waitForTimeout(500);
  await c.click('.bell'); await c.waitForSelector('.notices');
  ok('counsellor: is told the decision', /Decision on/.test(await c.locator('.notices').innerText())); await shot(c, 'c-notices', '.notices'); await c.keyboard.press('Escape');

  // 5 · manager: least-workload assignment
  await m.waitForSelector('.card:has(.card-h:has-text("Unassigned")) .li', { timeout: 8000 }).catch(() => {});
  const sugBtn = m.locator('.card:has(.card-h:has-text("Unassigned")) .li button').first();
  const sug = `${await sugBtn.innerText().catch(() => '')} | ${await sugBtn.getAttribute('title').catch(() => '')}`;
  ok('manager: the suggested owner is the one with the fewest open students', /Assign to \w+ \| .+ has the fewest open students \(\d+\)/.test(sug), sug);
  await shot(m, 'm-team');
  const before = await m.locator('.card:has(.card-h:has-text("Unassigned")) .li').count();
  await m.locator('label:has-text("Assign new leads automatically"), .card-h:has-text("Unassigned") input[type=checkbox], .card-h:has-text("Unassigned") button[role=switch]').first().click();
  await within(async () => await m.locator('.toast:has-text("assignment")').count() > 0 && await m.locator('.card:has(.card-h:has-text("Unassigned")) .li').count() === 0);
  const toastText = await m.locator('.toast').last().innerText().catch(() => '');
  const after = await m.locator('.card:has(.card-h:has-text("Unassigned")) .li').count();
  ok('manager: switching automatic assignment on hands out the waiting leads', before > 0 && after === 0 && /assigned/.test(toastText), `${before} → ${after} · ${toastText}`);
  await shot(m, 'm-team-auto');
  // 6 · manager: Setup acts in place, a channel is added
  await m.goto(`${BASE}/#/setup`); await m.waitForSelector('.checklist'); await shot(m, 'm-setup');
  ok('setup: no line sends the manager to another page', await m.locator('.checklist a.link').count() === 0 && await m.locator('.checklist button').count() >= 4, (await m.locator('.checklist button').allInnerTexts()).join(', '));
  await m.click('.checklist button:has-text("Add a network")'); await m.waitForSelector('.dialog'); ok('setup: the network dialog opens on the Setup page', /setup/.test(m.url())); await m.keyboard.press('Escape'); await m.waitForTimeout(200);
  if (await m.locator('.dialog').count()) await m.click('.dialog button:has-text("Cancel")');
  await m.click('.checklist button:has-text("Add a person")'); await m.waitForSelector('.dialog'); await shot(m, 'm-setup-person', '.dialog'); await m.click('.dialog button:has-text("Cancel")');
  await m.click('button:has-text("Add a channel")'); await m.waitForSelector('.dialog'); await m.fill('.dialog input >> nth=0', 'Instagram'); await m.fill('.dialog input >> nth=1', 'Meta Graph API'); await shot(m, 'm-setup-channel', '.dialog');
  await m.click('.dialog button:has-text("Add channel")'); await m.waitForTimeout(600);
  ok('setup: the new channel is listed with its webhook address', /gateway\/in\/x-instagram/.test(await m.locator('.chn-setup:has-text("Instagram")').innerText()));
  await shot(m, 'm-setup-after');
  // 7 · manager: limits
  await m.goto(`${BASE}/#/devices`); await m.waitForSelector('.rules'); const rules = await m.locator('.rules').innerText();
  ok('limits: no fixed "Always" group, and the new items are there', !/Always/.test(rules) && /Seconds a revealed contact/.test(rules) && /summary figures/.test(rules) && /escalation/.test(rules));
  await shot(m, 'm-limits', '.card:has(.rules)');
  await m.locator('.card:has(.rules) button:has-text("Edit"), .card:has(.rules) button[aria-label*="Edit"]').first().click(); await m.waitForSelector('.rules.editing');
  await m.selectOption('#limit-summaryDownload', '1'); await m.fill('#limit-revealSeconds', '15'); await shot(m, 'm-limits-edit', '.card:has(.rules)');
  await m.locator('.card:has(.rules) button:has-text("Save")').click(); await m.waitForTimeout(600);
  ok('limits: saved', await within(async () => { const now = await m.locator('.rules:not(.editing)').innerText({ timeout: 500 }); return /15/.test(now) && /On/.test(now); }));
  await m.goto(`${BASE}/#/overview`); await m.waitForSelector('.overview'); ok('overview: the counts-only download appears once switched on', await within(async () => await m.locator('.head button:has-text("Summary")').count() === 1)); await shot(m, 'm-overview');
  // 8 · night mode
  await m.click('.me'); await m.click('[role="menu"] button:has-text("Night mode")'); await m.waitForTimeout(300);
  ok('night mode: the page goes dark and the switch offers day mode', await m.evaluate(() => getComputedStyle(document.body).backgroundColor) !== 'rgb(246, 246, 247)' && await m.evaluate(() => document.documentElement.dataset.mode) === 'night');
  await shot(m, 'n-overview');
  for (const pg of ['today', 'students', 'pipeline', 'calendar', 'team', 'messages', 'setup', 'devices', 'access-log']) { await m.goto(`${BASE}/#/${pg}`); await m.waitForTimeout(600); await shot(m, 'n-' + pg); }
  await m.goto(`${BASE}/#/students`); await m.waitForSelector('table tbody tr'); await m.locator('table tbody tr td').first().click(); await m.waitForSelector('.record'); await m.waitForTimeout(400); await shot(m, 'n-record');
  await m.reload(); await m.waitForSelector('.shell'); ok('night mode: kept after a reload', await m.evaluate(() => document.documentElement.dataset.mode) === 'night');
  console.log(steps.join('\n')); console.log('errors:', errs.length ? errs.join(' | ') : 'none');
  await b.close();
})().catch((e) => { console.log(steps.join('\n')); console.log('CRASH', e.message.slice(0, 600)); process.exit(1); });
