// Setup: a college may be named with 60 characters and no space. Its tag stays inside the card at every width, with
// the whole name readable and the button that removes it still on the card.
const { open, visit, call, mode, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const NAME = 'Sarvepalli-Radhakrishnan-Vishwavidyalaya-Postgraduate-Centre'.replace(/-/g, '_');

/** How far the tag and its remove button run past the card that holds them, and the name as drawn. */
const tag = (page) => page.locator('.tags .tag', { hasText: NAME }).evaluate((el) => {
  const card = el.closest('.card').getBoundingClientRect(); const box = el.getBoundingClientRect(); const button = el.querySelector('button').getBoundingClientRect();
  return { text: el.textContent, past: Math.round(Math.max(box.right, button.right) - card.right), before: Math.round(card.left - box.left) };
});

run('Setup', async () => {
  const manager = await open('Manager');
  await check('a 60-character college name without a space stays inside its card at 1440', async () => {
    same(NAME.length, 60, 'the length of the name');
    same((await call(manager, 'POST', '/api/admin/colleges', { name: NAME })).status, 200, 'adding the college');
    await visit(manager, '/setup'); await manager.locator('.tags .tag', { hasText: NAME }).waitFor();
    const t = await tag(manager);
    same(t.text, NAME, 'the name on the tag');
    truthy(t.past <= 0 && t.before <= 0, `the tag leaves its card: ${JSON.stringify(t)}`);
    same(await overflow(manager), { sideways: 0, out: [] }, 'sideways overflow');
    await manager.locator('.tags').scrollIntoViewIfNeeded(); await shot(manager, 'setup-1440-day-long-college');
  });

  await check('and at 390, in day and night mode, where it can still be removed', async () => {
    const phone = await open('Manager', { size: [390, 844] });
    await visit(phone, '/setup'); await phone.locator('.tags .tag', { hasText: NAME }).waitFor();
    const t = await tag(phone);
    truthy(t.past <= 0 && t.before <= 0, `the tag leaves its card: ${JSON.stringify(t)}`);
    same(await overflow(phone), { sideways: 0, out: [] }, 'sideways overflow');
    await phone.locator('.tags').scrollIntoViewIfNeeded(); await shot(phone, 'setup-390-day-long-college');
    await mode(phone, true); await phone.locator('.tags').scrollIntoViewIfNeeded(); await shot(phone, 'setup-390-night-long-college'); await mode(phone, false);
    await phone.locator('.tags .tag', { hasText: NAME }).locator('button').click();
    await phone.locator('.tags .tag', { hasText: NAME }).waitFor({ state: 'detached' });
    same(phone.faults, [], 'errors');
  });

  await check('no script errors on the way', async () => { same(manager.faults, [], 'errors'); });
});
