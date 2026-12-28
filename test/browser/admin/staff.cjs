// The staff list: however long a name, desk or list of courses is, and however narrow the window, each row's actions
// stay on the card and can be used. At phone width every person is a card and nothing scrolls sideways.
const { open, visit, call, mode, shot, overflow, check, same, truthy, run } = require('./lib.cjs');

const LONG = {
  name: 'Venkataraghavan Chandrasekharan Subramaniam Iyer', email: 'venkataraghavan.chandrasekharan@educrm.test', role: 'counsellor',
  team: 'International admissions', desk: 'Admissions block, 2nd floor 14', // a desk may be 30 characters
  courses: 'BBA, B.Com, B.Sc Computer Science, B.Tech ECE, MBA, M.Com, BCA, MCA, B.A. English, B.A. Economics',
};
// A desk typed as one word cannot wrap at a space: on a phone it must still stay inside the person's card. These are
// the widest 30 letters the form allows.
const TIGHT = { name: 'Zoya Fernandes', email: 'zoya.fernandes@educrm.test', role: 'counsellor', team: 'North', desk: 'MW'.repeat(15), courses: 'B.Tech' };
/** Where the table and each row's buttons are, measured against the card that holds them. */
const measure = (page) => page.evaluate(() => {
  const card = document.querySelector('.tbl.staff').closest('.scroll');
  const edge = card.getBoundingClientRect();
  const rows = [...document.querySelectorAll('.tbl.staff tbody tr')].map((tr) => {
    const buttons = [...tr.querySelectorAll('td.acts button')].map((b) => b.getBoundingClientRect());
    return { name: tr.querySelector('.cell-id b').textContent, buttons: buttons.length, left: Math.min(...buttons.map((b) => b.left)) - edge.left, right: edge.right - Math.max(...buttons.map((b) => b.right)) };
  });
  return { card: card.clientWidth, table: card.scrollWidth, rows, page: document.documentElement.scrollWidth - window.innerWidth };
});
/** The items of the open menu that are not the top thing at their own four corners and centre. */
const covered = (page) => page.evaluate(() => [...document.querySelectorAll('[role="menu"] button')].filter((b) => {
  const r = b.getBoundingClientRect();
  return [[r.left + 4, r.top + 4], [r.right - 4, r.top + 4], [r.left + 4, r.bottom - 4], [r.right - 4, r.bottom - 4], [(r.left + r.right) / 2, (r.top + r.bottom) / 2]].some(([x, y]) => !b.contains(document.elementFromPoint(x, y)));
}).map((b) => b.textContent));
const row = (page, text) => page.locator('.tbl.staff tbody tr', { hasText: text });

run('Staff list', async () => {
  const manager = await open('Manager');
  await check('setting the scene: a person with the longest name, desk and courses a form allows', async () => {
    same((await call(manager, 'POST', '/api/staff', LONG)).status, 200, 'adding the person');
    same(TIGHT.desk.length, 30, 'the length of the desk typed as one word');
    same((await call(manager, 'POST', '/api/staff', TIGHT)).status, 200, 'adding a person whose desk is one long word');
    same((await call(manager, 'PATCH', '/api/staff/u_lead', { desk: 'Admissions block, 2nd floor 07' })).status, 200, 'a 30-character desk for the team lead');
  });

  await check('at 1440 the table fits its card and every row has its actions on it', async () => {
    await visit(manager, '/staff'); await row(manager, LONG.email).waitFor();
    const m = await measure(manager);
    same(m.table - m.card, 0, 'how far the table is wider than its card');
    for (const r of m.rows) truthy(r.buttons && r.left >= 0 && r.right >= 0, `the actions of ${r.name} are off the card: ${JSON.stringify(r)}`);
    await shot(manager, 'staff-1440-day-long');
  });

  await check('what is cut short can still be read in full', async () => {
    const cells = await row(manager, LONG.email).evaluate((tr) => [...tr.querySelectorAll('[title]')].filter((c) => !c.closest('td.acts')).map((c) => ({ title: c.title, cut: c.scrollWidth > c.clientWidth, dots: getComputedStyle(c).textOverflow })));
    same(cells.map((c) => c.title), [LONG.name, LONG.email, `${LONG.team} · ${LONG.desk}`, LONG.courses], 'the full text of each shortened cell');
    truthy(cells.every((c) => c.cut && c.dots === 'ellipsis'), `a long value is not shortened with dots: ${JSON.stringify(cells)}`);
    same(await row(manager, 'lead@educrm.test').locator('td[data-l="Team and desk"]').getAttribute('title'), 'North · Admissions block, 2nd floor 07', 'the team lead\'s desk in full');
  });

  for (const width of [1280, 1024, 800]) {
    await check(`at ${width} the actions stay at the card's edge while the table scrolls under them`, async () => {
      await manager.setViewportSize({ width, height: 900 });
      await manager.waitForTimeout(100);
      const m = await measure(manager);
      same(m.page, 0, 'sideways scroll of the page');
      for (const r of m.rows) truthy(r.buttons && r.left >= 0 && r.right >= 0, `the actions of ${r.name} are off the card: ${JSON.stringify(r)}`);
      await manager.locator('.card.scroll').evaluate((c) => { c.scrollLeft = 0; });
      await row(manager, LONG.email).locator('button[aria-haspopup="menu"]').click(); // not scrolled to first
      const menu = await manager.locator('[role="menu"]').boundingBox();
      truthy(menu.x >= 0 && menu.x + menu.width <= width && menu.y >= 0 && menu.y + menu.height <= 900, `the menu is off the window: ${JSON.stringify(menu)}`);
      same(await covered(manager), [], 'menu items with something drawn over them');
      if (width === 1024) { await shot(manager, 'staff-1024-day-long-menu'); }
      await manager.keyboard.press('Escape');
      if (width === 1024) { await mode(manager, true); await shot(manager, 'staff-1024-night-long'); await mode(manager, false); }
    });
  }

  await check('at 390 every person is a card, nothing scrolls sideways, and the menu opens on the screen', async () => {
    const phone = await open('Manager', { size: [390, 844] });
    await visit(phone, '/staff'); await row(phone, LONG.email).waitFor();
    same(await overflow(phone), { sideways: 0, out: [] }, 'sideways overflow');
    const m = await measure(phone);
    same(m.table - m.card, 0, 'how far the list is wider than its card');
    for (const r of m.rows) truthy(r.buttons && r.left >= 0 && r.right >= 0, `the actions of ${r.name} are off the card: ${JSON.stringify(r)}`);
    same(await phone.locator('.tbl.staff thead').isVisible(), false, 'the column headings on a phone');
    const lines = await row(phone, LONG.email).evaluate((tr) => [...tr.querySelectorAll('td[data-l]')].map((td) => `${td.dataset.l}: ${td.innerText.replace(/\s+/g, ' ').trim()}`));
    same(lines, ['Role: Counsellor', `Team and desk: ${LONG.team} · ${LONG.desk}`, `Courses: ${LONG.courses}`, 'Open students: 0', 'Today: Not in today', `Days this month: 0 / ${lines[5].split('/ ')[1]}`], 'the labelled lines of a card');
    const tight = await row(phone, TIGHT.email).locator('td[data-l="Team and desk"]').evaluate((td) => { const g = document.createRange(); g.selectNodeContents(td); return { text: td.innerText.trim(), past: Math.max(...[...g.getClientRects()].map((b) => b.right)) - td.closest('tr').getBoundingClientRect().right }; });
    same(tight.text.replace(/\s+/g, ''), `North·${TIGHT.desk}`, 'the desk typed as one word, in full');
    truthy(tight.past <= 0, `the desk runs ${tight.past}px past the card`);
    const tr = row(phone, LONG.email);
    await tr.scrollIntoViewIfNeeded();
    await shot(phone, 'staff-390-day-long');
    await tr.locator('button[aria-haspopup="menu"]').click();
    const menu = await phone.locator('[role="menu"]').boundingBox();
    truthy(menu.x >= 0 && menu.x + menu.width <= 390 && menu.y >= 0 && menu.y + menu.height <= 844, `the menu is off the screen: ${JSON.stringify(menu)}`);
    same(await covered(phone), [], 'menu items with something drawn over them');
    await phone.click('[role="menu"] button:has-text("Edit details")');
    await phone.waitForSelector('.dialog');
    same(await phone.locator('.dialog .field', { hasText: 'Desk' }).locator('input').inputValue(), LONG.desk, 'the desk in the edit form');
    await phone.keyboard.press('Escape');
    await mode(phone, true); await tr.scrollIntoViewIfNeeded(); await shot(phone, 'staff-390-night-long'); await mode(phone, false);
    same(phone.faults, [], 'errors');
  });

  await check('no script errors on the way', async () => { same(manager.faults, [], 'errors'); });
});
