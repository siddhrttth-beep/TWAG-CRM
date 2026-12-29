// A paused account always has a way back: from its row on Team and from its row on Staff, after "Keep paused" too.
// And a review that somebody else finished first ends quietly, not with an error.
const { open, visit, hold, fail, mode, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const RESUME = /^\/api\/staff\/[^/]+\/resume$/;
/**
 * Watches POST /api/staff/:id/resume. The request goes to the server; only where the server does not have the route
 * yet (it answers 404 for an account that is on the screen) is the answer played here, with the account marked active
 * in what the lists say next, the way the route will leave it.
 */
async function resumes(page) {
  const sent = [];
  const active = new Set();
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'POST' && RESUME.test(url.pathname)) {
      sent.push({ id: url.pathname.split('/')[3], body: request.postData() });
      const real = await route.fetch();
      if (real.status() !== 404) return route.fulfill({ response: real });
      active.add(url.pathname.split('/')[3]);
      return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
    }
    if (request.method() === 'GET' && active.size && (url.pathname === '/api/team' || url.pathname === '/api/staff')) {
      const real = await route.fetch();
      const body = await real.json();
      for (const row of body.counsellors || body.rows) if (active.has(row.id)) row.status = 'active';
      return route.fulfill({ response: real, json: body });
    }
    return route.fallback();
  });
  return sent;
}
const row = (page, name) => page.locator('.tbl tbody tr', { hasText: name });
const toasts = (page) => page.locator('.toast').allInnerTexts();

run('Paused accounts', async () => {
  const lead = await open('Team lead');
  const manager = await open('Manager');
  const PERSON = 'Karan Malhotra'; // the sample account that starts the day paused

  await check('a second click on a review that is on its way does nothing, and "Keep paused" leaves a way back', async () => {
    await visit(lead, '/team'); await lead.waitForSelector('.card.alert');
    same((await row(lead, PERSON).locator('.state').innerText()).split('\n')[0], 'Paused', 'how the row describes the account');
    truthy(await row(lead, PERSON).locator('button', { hasText: 'Resume' }).isVisible(), 'the paused row has no Resume button');
    await shot(lead, 'team-1440-day-paused');
    await lead.click('.card.alert button:has-text("Review")');
    // Each choice fails once first: the dialog stays, and the two choices do not share a key.
    const broken = await fail(lead, 'POST', /^\/api\/alerts\/[^/]+\/resolve$/);
    for (const [i, choice] of ['Keep paused', 'Resume account'].entries()) {
      await lead.locator('.dialog button', { hasText: choice }).click();
      await lead.waitForFunction((n) => document.querySelectorAll('.toast').length === n, i + 1);
      await lead.waitForFunction(() => !document.querySelector('.dialog button[disabled]'));
    }
    await broken.stop();
    same(broken.sent.map((b) => b.resume), [false, true], 'what the two failed tries asked');
    truthy(broken.sent[0].once !== broken.sent[1].once, 'keeping and resuming carry the same once key');
    same(await lead.locator('.card.alert').count(), 1, 'the alert after two failed tries');
    await lead.waitForSelector('.toast', { state: 'detached', timeout: 8000 });
    const held = await hold(lead, 'POST', /^\/api\/alerts\/[^/]+\/resolve$/);
    await lead.locator('.dialog button:has-text("Keep paused")').dblclick();
    await lead.waitForFunction(() => document.querySelector('.dialog button[aria-busy="true"]'));
    truthy(await lead.locator('.dialog button:has-text("Resume account")').isDisabled(), 'the other choice can be pressed while the first is on its way');
    await shot(lead, 'team-1440-day-review-busy');
    held.release();
    await lead.waitForSelector('.card.alert', { state: 'detached' });
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks');
    same(held.sent[0].resume, false, 'what was asked');
    same(held.sent[0].once, broken.sent[0].once, 'the key of the retry, against the first try of the same choice');
    truthy(typeof held.sent[0].once === 'string' && held.sent[0].once.length >= 8, 'the review carries no once key');
    same(await toasts(lead), ['Marked as reviewed. The account stays paused.'], 'messages');
    same(await lead.locator('.dialog').count(), 0, 'the dialog after the review');
    truthy(await row(lead, PERSON).locator('button', { hasText: 'Resume' }).isVisible(), 'no way back after "Keep paused"');
  });

  await check('a review that someone else already finished ends quietly', async () => {
    // The manager still has the alert on screen from before the team lead reviewed it.
    await visit(manager, '/overview'); await manager.waitForSelector('.figures');
    const stale = async (route) => { const real = await route.fetch(); const body = await real.json(); body.alerts = [{ id: 'al_gone', kind: 'burst', userId: 'u_none', title: `${PERSON}'s account is paused`, detail: 'Opened 30 student records in 5 minutes.', at: Date.now() - 60_000 }]; await route.fulfill({ response: real, json: body }); };
    await manager.route('**/api/team', stale);
    await visit(manager, '/team'); await manager.waitForSelector('.card.alert');
    await manager.unroute('**/api/team', stale);
    await manager.click('.card.alert button:has-text("Review")');
    await manager.click('.dialog button:has-text("Keep paused")');
    await manager.waitForSelector('.card.alert', { state: 'detached' });
    same(await toasts(manager), ['This was already reviewed.'], 'messages');
    same(await manager.locator('.dialog').count(), 0, 'the dialog after the review');
  });

  await check('Team: Resume on the paused row asks once, with no body, and the row comes back', async () => {
    const sent = await resumes(lead);
    await row(lead, PERSON).locator('button', { hasText: 'Resume' }).click();
    await lead.waitForSelector('.dialog');
    same(await lead.locator('.dialog').getAttribute('aria-label'), `Resume ${PERSON}'s account`, 'the question');
    await shot(lead, 'team-1440-day-resume');
    await lead.locator('.dialog button.primary').dblclick();
    await lead.waitForSelector('.dialog', { state: 'detached' });
    same(sent.length, 1, 'requests for two clicks');
    same(sent[0].body, null, 'the body');
    truthy((await toasts(lead)).includes(`${PERSON} can sign in again.`), 'no message that it worked');
    await lead.waitForFunction((name) => { const r = [...document.querySelectorAll('.tbl tbody tr')].find((x) => x.textContent.includes(name)); return r && !r.textContent.includes('Paused') && !r.querySelector('button'); }, PERSON);
    await lead.unrouteAll({ behavior: 'wait' });
  });

  await check('Staff: a paused account reads "Paused", not office hours, and its menu resumes it', async () => {
    // Paused again for this check where the server has already resumed it: the list is answered as it stood.
    const paused = async (route) => { const real = await route.fetch(); const body = await real.json(); const r = body.rows.find((x) => x.name === PERSON); r.status = 'paused'; r.canResume = true; r.inAt = r.inAt || Date.now() - 3 * 3_600_000; r.lastAt = r.lastAt || Date.now() - 3_600_000; await route.fulfill({ response: real, json: body }); };
    await manager.route('**/api/staff', paused);
    await visit(manager, '/staff'); await manager.waitForSelector('.tbl.staff tbody tr');
    same(await row(manager, PERSON).locator('.state').innerText(), 'Paused', 'the Today cell of a paused account');
    await manager.unroute('**/api/staff', paused);
    const sent = await resumes(manager);
    await row(manager, PERSON).locator('button[aria-haspopup="menu"]').click();
    await shot(manager, 'staff-1440-day-menu-paused');
    await manager.click('[role="menu"] button:has-text("Resume account")');
    await manager.waitForSelector('.dialog');
    await manager.locator('.dialog button.primary').dblclick();
    await manager.waitForSelector('.dialog', { state: 'detached' });
    same(sent.length, 1, 'requests for two clicks');
    same(sent[0].body, null, 'the body');
    truthy((await toasts(manager)).includes(`${PERSON} can sign in again.`), 'no message that it worked');
    await manager.waitForFunction((name) => { const r = [...document.querySelectorAll('.tbl.staff tbody tr')].find((x) => x.textContent.includes(name)); return r && !r.textContent.includes('Paused'); }, PERSON);
    await manager.unrouteAll({ behavior: 'wait' });
  });

  await check('a resume that fails says so and keeps the question open', async () => {
    const paused = async (route) => { const real = await route.fetch(); const body = await real.json(); Object.assign(body.rows.find((x) => x.name === PERSON), { status: 'paused', canResume: true }); await route.fulfill({ response: real, json: body }); };
    await manager.route('**/api/staff', paused);
    await visit(manager, '/overview'); await manager.waitForSelector('.figures');
    await visit(manager, '/staff'); await manager.waitForSelector('.tbl.staff tbody tr');
    const down = (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"busy"}' });
    await manager.route('**/api/staff/*/resume', down);
    await row(manager, PERSON).locator('button[aria-haspopup="menu"]').click();
    await manager.click('[role="menu"] button:has-text("Resume account")');
    await manager.click('.dialog button.primary');
    await manager.waitForSelector('.toast:has-text("Try again")');
    truthy(await manager.locator('.dialog').isVisible(), 'the dialog closed although nothing was resumed');
    await manager.waitForSelector('.dialog button.primary:not([disabled])'); // ready for another try
    same((await toasts(manager)).pop(), 'The server is busy for a moment, so that was not saved. Try again shortly.', 'the reason given');
    await manager.keyboard.press('Escape');
    await manager.unrouteAll({ behavior: 'wait' });
  });

  await check('on a phone, in day and night, a paused account can be resumed from Team and from Staff', async () => {
    const phone = await open('Manager', { size: [390, 844] });
    const paused = async (route) => { const real = await route.fetch(); const body = await real.json(); Object.assign((body.rows || body.counsellors).find((x) => x.name === PERSON), { status: 'paused', canResume: true }); await route.fulfill({ response: real, json: body }); };
    await phone.route(/\/api\/(team|staff)$/, paused);
    await visit(phone, '/team'); await phone.waitForSelector('.tbl tbody tr');
    const button = row(phone, PERSON).locator('button', { hasText: 'Resume' });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    truthy(box.x >= 56 && box.x + box.width <= 390, `the Resume button is off the screen: ${JSON.stringify(box)}`);
    truthy(box.height >= 30, `the Resume button is ${box.height}px tall, too small for a finger`);
    same((await overflow(phone)).sideways, 0, 'Team: sideways overflow');
    await shot(phone, 'team-390-day-paused');
    await mode(phone, true); await shot(phone, 'team-390-night-paused'); await mode(phone, false);
    await visit(phone, '/staff'); await phone.waitForSelector('.tbl.staff tbody tr');
    same(await overflow(phone), { sideways: 0, out: [] }, 'Staff: sideways overflow');
    const menu = row(phone, PERSON).locator('button[aria-haspopup="menu"]');
    await menu.scrollIntoViewIfNeeded();
    await menu.click();
    const item = phone.locator('[role="menu"] button:has-text("Resume account")');
    const at = await item.boundingBox();
    truthy(at.x >= 0 && at.x + at.width <= 390 && at.y >= 0 && at.y + at.height <= 844, `the menu is off the screen: ${JSON.stringify(at)}`);
    await shot(phone, 'staff-390-day-menu-paused');
    await item.click();
    const dialog = await phone.locator('.dialog').boundingBox();
    truthy(dialog.x >= 0 && dialog.x + dialog.width <= 390, 'the dialog is wider than the phone');
    await shot(phone, 'staff-390-day-resume');
    await phone.keyboard.press('Escape');
    same(phone.faults, [], 'errors');
  });

  await check('no script errors on the way', async () => { same([...lead.faults, ...manager.faults], [], 'errors'); });
});
