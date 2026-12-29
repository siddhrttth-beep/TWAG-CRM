// Every button that creates or records something: two quick clicks make one thing, the button shows it is busy, and
// when the save fails the dialog stays open with everything typed and the next try is recognised as the same save.
const { open, visit, call, hold, fail, mode, shot, check, same, truthy, run } = require('./lib.cjs');

const key = (body) => (typeof body.once === 'string' && body.once.length >= 8 ? body.once : null);
const lastToast = async (page) => (await page.locator('.toast').allInnerTexts()).pop();
const field = (page, label) => page.locator('.dialog .field', { hasText: label }).locator('input, textarea, select').first();

/**
 * The same three things for one form: a save that fails keeps the form as it was and says why; the next try carries
 * the same `once` key; and two quick clicks while the request is held send it a single time, with the button busy.
 * `press` does the two clicks, `filled` reads back what the form holds.
 */
async function form(page, o) {
  const before = await o.filled();
  const toasts = await page.locator('.toast').count();
  const broken = await fail(page, 'POST', o.api);
  await o.submit().click();
  await page.waitForSelector(o.error);
  same(broken.count(), 1, 'requests for the save that failed');
  // A reason written in the dialog is said once, there, and not a second time over the page.
  if (o.error.startsWith('.dialog')) { await page.waitForTimeout(100); truthy(await page.locator('.toast').count() <= toasts, 'the reason is in the dialog and in a toast as well'); }
  same(await o.filled(), before, 'what was typed, after the failure');
  truthy(key(broken.sent[0]), 'the save carries no once key');
  if (o.shot) await shot(page, `${o.shot}-failed`);
  await broken.stop();
  await page.waitForFunction((el) => !el.disabled, await o.submit().elementHandle());
  const held = await hold(page, 'POST', o.api);
  await o.submit().dblclick();
  await page.waitForFunction((el) => el.disabled && el.getAttribute('aria-busy') === 'true', await o.submit().elementHandle());
  if (o.shot) await shot(page, `${o.shot}-busy`);
  await page.waitForTimeout(150);
  held.release();
  await o.done();
  await held.stop();
  same(held.sent.length, 1, 'requests for two clicks');
  same(key(held.sent[0]), key(broken.sent[0]), 'the once key of the second try against the first');
  return held.sent[0];
}

run('Saves', async () => {
  const manager = await open('Manager');
  const lead = await open('Team lead');
  const counsellor = await open('Counsellor');

  await check('Team chat: a failed send keeps the text, and two clicks send one message', async () => {
    await visit(manager, '/messages'); await manager.waitForSelector('.people .li');
    await manager.locator('.people .li', { hasText: 'Anita Kapoor' }).click();
    const box = manager.locator('textarea[aria-label="Message"]');
    await box.fill('Fee desk closes at four today.');
    const sent = await form(manager, {
      api: /^\/api\/chat\/[^/]+$/, error: '.toast:has-text("The server hit a problem")', shot: 'chat-1440-day',
      submit: () => manager.locator('.composer button.primary'), filled: () => box.inputValue(),
      done: () => manager.waitForFunction(() => document.querySelector('textarea[aria-label="Message"]').value === ''),
    });
    same(sent.body, 'Fee desk closes at four today.', 'what was sent');
    await manager.waitForFunction(() => [...document.querySelectorAll('.thread .bubble')].filter((m) => m.textContent.includes('Fee desk closes at four today.')).length === 1);
    const rows = (await call(manager, 'GET', '/api/chat/u_lead')).body.rows.filter((m) => m.body === 'Fee desk closes at four today.');
    same(rows.length, 1, 'copies of the message on the server');
  });

  await check('Team chat: Enter pressed twice sends one message, and the next message has a key of its own', async () => {
    const box = manager.locator('textarea[aria-label="Message"]');
    const seen = [];
    const listen = (r) => { if (r.method() === 'POST' && /\/api\/chat\//.test(r.url())) seen.push(r.postDataJSON()); };
    manager.on('request', listen);
    const held = await hold(manager, 'POST', /^\/api\/chat\/[^/]+$/);
    await box.fill('Second note.');
    await box.press('Enter'); await box.press('Enter');
    await manager.waitForTimeout(150);
    await box.pressSequentially('typed while sending');
    held.release();
    await manager.waitForFunction(() => document.querySelector('textarea[aria-label="Message"]').value === 'typed while sending');
    await held.stop();
    same(held.sent.length, 1, 'requests for two presses of Enter');
    await box.press('Enter');
    await manager.waitForFunction(() => document.querySelector('textarea[aria-label="Message"]').value === '');
    manager.off('request', listen);
    same(seen.map((b) => b.body), ['Second note.', 'typed while sending'], 'the messages sent');
    truthy(key(seen[0]) && key(seen[1]) && key(seen[0]) !== key(seen[1]), 'two different messages share one once key');
  });

  await check('Team chat: a student is shared by name, and a phone number typed into the message is taken out and said so', async () => {
    const student = (await call(manager, 'GET', '/api/students')).body.rows[0];
    await visit(manager, `/messages?student=${student.id}&name=${encodeURIComponent(student.name)}`); // where "Discuss" on a record leads
    await manager.waitForSelector(`.thread-card .empty:has-text("Choose who to share ${student.name} with")`);
    await manager.locator('.people .li', { hasText: 'Anita Kapoor' }).click();
    await manager.waitForSelector('.composer .attach');
    same((await manager.locator('.composer .attach').innerText()).replace(/\s*Remove$/, '').trim(), student.name, 'the student attached to the message');
    await manager.locator('textarea[aria-label="Message"]').fill('Father is on 5550123456.');
    await manager.click('.composer button.primary');
    await manager.waitForSelector('.thread .bubble:has-text("[number removed]")');
    const bubble = await manager.locator('.thread .msg.out .bubble').last().innerText();
    truthy(!bubble.includes('5550123456') && bubble.includes(student.name), `the message reads "${bubble.replace(/\n/g, ' | ')}"`);
    await manager.waitForSelector('.toast:has-text("Phone numbers and email addresses are not sent in messages")');
    same(await manager.locator('.composer .attach').count(), 0, 'the student still attached after the message went');
    same(await manager.evaluate(() => location.hash), '#/messages/u_lead', 'the address after a shared student was sent');
  });

  await check('Staff: a new person is created once, and a refusal keeps the form', async () => {
    await visit(manager, '/staff'); await manager.waitForSelector('.tbl.staff tbody tr');
    await manager.click('.head button:has-text("Add a person")');
    await field(manager, 'Full name').fill('Meera Krishnan');
    await field(manager, 'Work email').fill('meera.k@educrm.test');
    await field(manager, 'Desk').fill('Desk 21');
    const sent = await form(manager, {
      api: /^\/api\/staff$/, error: '.dialog .err', shot: 'staff-1440-day-add',
      submit: () => manager.locator('.dialog button.primary'),
      filled: async () => [await field(manager, 'Full name').inputValue(), await field(manager, 'Work email').inputValue(), await field(manager, 'Desk').inputValue()],
      done: () => manager.waitForSelector('.dialog[aria-label="Temporary password for Meera Krishnan"]'),
    });
    same([sent.name, sent.email], ['Meera Krishnan', 'meera.k@educrm.test'], 'what was sent');
    await manager.click('.dialog button:has-text("Done")');
    same(await manager.locator('.tbl.staff tbody tr', { hasText: 'meera.k@educrm.test' }).count(), 1, 'rows for the new person');
    // Editing sends the details and nothing else: a key among them would be read as a change to refuse.
    const patch = manager.waitForRequest((r) => r.method() === 'PATCH');
    await manager.locator('.tbl.staff tbody tr', { hasText: 'meera.k@educrm.test' }).locator('button[aria-haspopup="menu"]').click();
    await manager.click('[role="menu"] button:has-text("Edit details")');
    await field(manager, 'Desk').fill('Desk 22');
    await manager.click('.dialog button.primary');
    same(Object.keys((await patch).postDataJSON()).sort(), ['courses', 'desk', 'name', 'role', 'team'], 'what an edit sends');
    await manager.waitForSelector('.dialog', { state: 'detached' });
  });

  await check('Staff: the same address twice is explained in the form, not as a fault', async () => {
    await manager.click('.head button:has-text("Add a person")');
    await field(manager, 'Full name').fill('Meera K');
    await field(manager, 'Work email').fill('meera.k@educrm.test');
    await manager.click('.dialog button.primary');
    await manager.waitForSelector('.dialog .err');
    const said = await manager.locator('.dialog .err').innerText();
    truthy(/already/i.test(said) && !/went wrong/i.test(said), `it says "${said}"`);
    same(await field(manager, 'Full name').inputValue(), 'Meera K', 'the name after the refusal');
    await shot(manager, 'staff-1440-day-add-refused');
    await manager.keyboard.press('Escape');
  });

  await check('Setup: a college is added once, the box clears only when it went through, and the next one has its own key', async () => {
    await visit(manager, '/setup'); await manager.waitForSelector('.checklist .li');
    const box = manager.locator('input[aria-label="College name"]');
    await box.fill('School of Design');
    const first = await form(manager, {
      api: /^\/api\/admin\/colleges$/, error: '.toast:has-text("The server hit a problem")',
      submit: () => manager.locator('form.add-row button'), filled: () => box.inputValue(),
      done: () => manager.waitForFunction(() => document.querySelector('input[aria-label="College name"]').value === ''),
    });
    same(first.name, 'School of Design', 'what was sent');
    await manager.waitForSelector('.tags .tag:has-text("School of Design")');
    same(await manager.locator('.tags .tag', { hasText: 'School of Design' }).count(), 1, 'tags for the new college');
    const next = manager.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/admin/colleges'));
    await box.fill('School of Law'); await box.press('Enter');
    truthy(key((await next).postDataJSON()) !== key(first), 'the second college reuses the key of the first');
    await manager.waitForSelector('.tags .tag:has-text("School of Law")');
  });

  await check('Setup: removing a college twice, or one that is already gone, raises no error', async () => {
    const tag = manager.locator('.tags .tag', { hasText: 'School of Law' });
    const held = await hold(manager, 'POST', /^\/api\/admin\/colleges$/);
    await tag.locator('button').dblclick();
    await manager.waitForTimeout(150);
    truthy(await manager.locator('.tags .tag button').first().isDisabled(), 'another college can be removed while the first is on its way');
    held.release();
    await tag.waitFor({ state: 'detached' });
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks');
    // Removed from another browser a moment ago: the server no longer knows it.
    await call(lead, 'GET', '/api/me');
    same((await call(manager, 'POST', '/api/admin/colleges', { name: 'School of Design', remove: true })).status, 200, 'removing it behind the screen');
    const toasts = await manager.locator('.toast').count();
    await manager.locator('.tags .tag', { hasText: 'School of Design' }).locator('button').click();
    await manager.locator('.tags .tag', { hasText: 'School of Design' }).waitFor({ state: 'detached' });
    truthy(!/no longer exists|not found|went wrong/i.test((await manager.locator('.toast').allInnerTexts()).slice(toasts).join(' ')), 'an error message for a college that was already removed');
  });

  await check('Setup: a channel is added once, and a failure keeps the dialog', async () => {
    await manager.click('.card-h button:has-text("Add a channel")');
    await field(manager, 'Channel').fill('Instagram');
    await field(manager, 'Provider').fill('Meta Graph API');
    const sent = await form(manager, {
      api: /^\/api\/admin\/channels$/, error: '.dialog .err', shot: 'setup-1440-day-channel',
      submit: () => manager.locator('.dialog button.primary'),
      filled: async () => [await field(manager, 'Channel').inputValue(), await field(manager, 'Provider').inputValue()],
      done: () => manager.waitForSelector('.dialog', { state: 'detached' }),
    });
    same(sent.label, 'Instagram', 'what was sent');
    await manager.waitForSelector('.li.chn-setup:has-text("Instagram")');
    same(await manager.locator('.li.chn-setup', { hasText: 'Instagram' }).count(), 1, 'rows for the new channel');
    const held = await hold(manager, 'POST', /^\/api\/admin\/channels$/);
    await manager.locator('button[aria-label="Remove Instagram"]').dblclick();
    await manager.waitForTimeout(150);
    held.release();
    await manager.waitForSelector('.li.chn-setup:has-text("Instagram")', { state: 'detached' });
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks on remove');
    truthy(!/no longer exists|went wrong/i.test((await lastToast(manager)) || ''), 'an error message after removing');
  });

  await check('Devices: an enrolment code is made once', async () => {
    await visit(manager, '/devices'); await manager.waitForSelector('.tbl tbody tr');
    await manager.click('.head button:has-text("Register a device")');
    await field(manager, 'Who or what is it for').fill('Desk 30');
    await form(manager, {
      api: /^\/api\/admin\/codes$/, error: '.toast:has-text("The server hit a problem")', shot: 'devices-1440-day-code',
      submit: () => manager.locator('.dialog button.primary'), filled: () => field(manager, 'Who or what is it for').inputValue(),
      done: () => manager.waitForSelector('.dialog .code'),
    });
    truthy((await manager.locator('.dialog .code').innerText()).trim().length >= 6, 'no code is shown');
    await manager.click('.dialog button:has-text("Done")');
  });

  await check('Devices: a network is added once, and removed once', async () => {
    await manager.click('button[aria-label="Add an office network"]');
    await field(manager, 'Network or address').fill('198.51.100.0/24');
    await field(manager, 'What it is').fill('Annex');
    const sent = await form(manager, {
      api: /^\/api\/admin\/networks$/, error: '.dialog .err', shot: 'devices-1440-day-network',
      submit: () => manager.locator('.dialog button.primary'),
      filled: async () => [await field(manager, 'Network or address').inputValue(), await field(manager, 'What it is').inputValue()],
      done: () => manager.waitForSelector('.dialog', { state: 'detached' }),
    });
    same(sent.cidr, '198.51.100.0/24', 'what was sent');
    const row = manager.locator('.list .li', { hasText: '198.51.100.0/24' });
    await row.waitFor();
    same(await row.count(), 1, 'rows for the new network');
    const held = await hold(manager, 'POST', /^\/api\/admin\/networks\/remove$/);
    await row.locator('button:has-text("Remove")').dblclick();
    await manager.waitForTimeout(150);
    held.release();
    await row.waitFor({ state: 'detached' });
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks on remove');
    truthy(!/no longer exists|went wrong/i.test((await lastToast(manager)) || ''), 'an error message after removing');
  });

  await check('Devices: revoking a device twice asks once', async () => {
    const other = manager.locator('.tbl tbody tr', { hasText: 'Counsellor check' });
    const held = await hold(manager, 'POST', /^\/api\/admin\/devices\/[^/]+\/revoke$/);
    await other.locator('button:has-text("Revoke")').dblclick();
    await manager.waitForTimeout(150);
    held.release();
    await other.locator('.state:has-text("Revoked")').waitFor();
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks');
  });

  await check('Devices: the limits are saved once, and a failed save keeps what was typed', async () => {
    await manager.click('button[aria-label="Edit the limits"]');
    const box = manager.locator('#limit-viewLimit');
    const was = await box.inputValue();
    const next = String(Number(was) + 5);
    await box.fill(next);
    const save = manager.locator('form.card button.primary', { hasText: 'Save' });
    const broken = await fail(manager, 'POST', /^\/api\/admin\/limits$/);
    await save.click();
    await manager.waitForSelector('.toast:has-text("The server hit a problem")');
    await broken.stop();
    same(await box.inputValue(), next, 'what was typed, after a save that failed');
    await manager.waitForFunction(() => !document.querySelector('form.card button.primary').disabled);
    const held = await hold(manager, 'POST', /^\/api\/admin\/limits$/);
    await save.dblclick();
    await manager.waitForTimeout(150);
    truthy(await save.isDisabled(), 'Save can be pressed again while the first is on its way');
    held.release();
    await manager.waitForSelector('#limit-viewLimit', { state: 'detached' });
    await held.stop();
    same(held.sent, [{ viewLimit: Number(next) }], 'what two clicks sent');
    same((await manager.locator('.toast').allInnerTexts()).filter((t) => t === 'Limits updated.').length, 1, 'times it said the limits were updated');
    same((await call(manager, 'POST', '/api/admin/limits', { viewLimit: Number(was) })).status, 200, 'putting the limit back');
  });

  let escalated = '';
  await check('Escalate: raised once from a student, and a failure keeps the note', async () => {
    const fresh = await open('Counsellor'); // the one above has just had its device revoked
    const mine = (await call(fresh, 'GET', '/api/students?mine=1')).body.rows || [];
    truthy(mine.length, 'needs a student');
    for (const s of mine) {
      await visit(fresh, `/student/${s.id}`);
      await fresh.waitForSelector('.id-top h1');
      if (await fresh.locator('button[title^="Escalate to"]').count()) { escalated = s.name; break; }
    }
    truthy(escalated, 'no student that can be escalated');
    await fresh.click('button[title^="Escalate to"]');
    await field(fresh, 'What needs deciding').fill('The family asks for the fee in three parts.');
    const sent = await form(fresh, {
      api: /^\/api\/students\/[^/]+\/escalate$/, error: '.dialog .err', shot: 'escalate-1440-day',
      submit: () => fresh.locator('.dialog button.primary'), filled: () => field(fresh, 'What needs deciding').inputValue(),
      done: () => fresh.waitForSelector('.dialog', { state: 'detached' }),
    });
    same(sent.note, 'The family asks for the fee in three parts.', 'what was sent');
    await fresh.waitForSelector('.card.esc.open');
    same(fresh.faults, [], 'errors');
  });

  await check('Decide: sent once, and a decision someone else already made ends quietly', async () => {
    await visit(lead, '/team'); await lead.waitForSelector('.esc-list .li');
    const row = lead.locator('.esc-list .li', { hasText: escalated });
    await row.locator('button:has-text("Decide")').click();
    await lead.locator('.dialog textarea').fill('Approved: three parts.');
    // A second browser of the same team lead still shows the escalation as waiting.
    const second = await open('Team lead');
    await visit(second, '/team'); await second.waitForSelector('.esc-list .li');
    await second.locator('.esc-list .li', { hasText: escalated }).locator('button:has-text("Decide")').click();
    await second.locator('.dialog textarea').fill('Approved.');
    const sent = await form(lead, {
      api: /^\/api\/escalations\/[^/]+\/settle$/, error: '.dialog .err', shot: 'decide-1440-day',
      submit: () => lead.locator('.dialog button.primary'), filled: () => lead.locator('.dialog textarea').inputValue(),
      done: () => lead.waitForSelector('.dialog', { state: 'detached' }),
    });
    same(sent.note, 'Approved: three parts.', 'what was sent');
    const stale = second.waitForResponse((r) => /\/api\/escalations\/[^/]+\/settle$/.test(r.url()));
    await second.click('.dialog button.primary');
    same((await (await stale).json()).already, true, 'the first decision stands'); // both browsers are the same person here; anyone else is refused
    await second.waitForSelector('.dialog', { state: 'detached' });
    same(await lastToast(second), 'This escalation is no longer waiting for you.', 'what the second browser says');
    same(second.faults, [], 'errors');
  });

  await check('Simulator: two clicks on a channel play one message', async () => {
    await manager.click('button.me');
    await manager.click('[role="menu"] button:has-text("Simulate an incoming")');
    await manager.waitForSelector('.dialog .chips .chip');
    const held = await hold(manager, 'POST', /^\/api\/simulate\//);
    await manager.locator('.dialog .chips .chip').first().dblclick();
    await manager.waitForTimeout(150);
    truthy(await manager.locator('.dialog .chips .chip').nth(1).isDisabled(), 'another channel can be played while the first is on its way');
    await shot(manager, 'simulator-1440-day-busy');
    held.release();
    await manager.waitForFunction(() => !document.querySelector('.dialog .chips .chip[disabled]'));
    await held.stop();
    same(held.sent.length, 1, 'requests for two clicks');
    await manager.keyboard.press('Escape');
  });

  await check('on a phone at night the dialogs fit, with their reason for a failed save', async () => {
    const phone = await open('Manager', { size: [390, 844] });
    await mode(phone, true);
    await visit(phone, '/staff'); await phone.waitForSelector('.tbl.staff tbody tr');
    await phone.click('.head button:has-text("Add a person")');
    await field(phone, 'Full name').fill('Arjun Nair');
    await field(phone, 'Work email').fill('arjun.n@educrm.test');
    const broken = await fail(phone, 'POST', /^\/api\/staff$/);
    await phone.click('.dialog button.primary');
    await phone.waitForSelector('.dialog .err');
    const box = await phone.locator('.dialog').boundingBox();
    truthy(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844, `the dialog does not fit: ${JSON.stringify(box)}`);
    await shot(phone, 'staff-390-night-add-failed');
    await broken.stop();
    same(phone.faults, [], 'errors');
  });

  await check('no script errors on the way', async () => { same([...manager.faults, ...lead.faults], [], 'errors'); });
});
