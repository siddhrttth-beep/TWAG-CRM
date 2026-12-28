// Live events: a screen asks the server again only for the kinds of change it shows. Every needless reload is a request
// from every open browser at once, which is what a small server feels first.
const { open, visit, call, check, same, run } = require('./lib.cjs');

const KINDS = ['queue', 'interaction', 'alert', 'notice', 'chat'];
const send = (page, event, data = {}) => page.evaluate(([event, data]) => window.dispatchEvent(new CustomEvent('educrm', { detail: { event, data } })), [event, data]);
/** Whether the screen asks for `api` again after the event: up to three seconds for a reload, most of one for none. */
async function reloads(page, api, event, data) {
  let asked = 0;
  const listen = (r) => { if (r.method() === 'GET' && api.test(new URL(r.url()).pathname)) asked++; };
  page.on('request', listen);
  await send(page, event, data);
  for (let waited = 0; waited < 3000 && !asked; waited += 100) { await page.waitForTimeout(100); if (waited >= 700 && !asked) break; }
  page.off('request', listen);
  return asked > 0;
}
/** The kinds of event after which the screen reloads. A pause between them keeps one reload from being counted for the next. */
async function listensTo(page, api) {
  const out = [];
  for (const kind of KINDS) { if (await reloads(page, api, kind, kind === 'interaction' ? { studentId: 'stu_none' } : {})) out.push(kind); await page.waitForTimeout(300); }
  return out;
}

run('Live events', async () => {
  const manager = await open('Manager');
  const counsellor = await open('Counsellor');
  const lead = await open('Team lead');
  const SCREENS = [
    [counsellor, '/calendar', '.week:not(.wait)', /^\/api\/calendar$/, ['queue']],
    [lead, '/overview', '.figures', /^\/api\/overview$/, ['queue', 'interaction', 'alert']],
    [manager, '/overview', '.figures', /^\/api\/overview$/, ['queue', 'interaction', 'alert']],
    [manager, '/team', '.tbl tbody tr', /^\/api\/team$/, ['queue', 'interaction', 'alert']],
    [manager, '/team', '.tbl tbody tr', /^\/api\/escalations$/, ['queue']],
    [manager, '/staff', '.tbl.staff tbody tr', /^\/api\/staff$/, ['queue', 'alert']],
    [manager, '/access-log', '.tbl tbody tr', /^\/api\/audit$/, ['alert']],
    [manager, '/devices', '.tbl tbody tr', /^\/api\/admin\/security$/, []],
    [manager, '/setup', '.checklist .li', /^\/api\/admin\/setup$/, []],
    [manager, '/messages', '.people .li', /^\/api\/chat$/, ['chat']],
  ];
  for (const [page, hash, ready, api, want] of SCREENS) {
    await check(`${hash} asks for ${api.source.replace(/[\\^$]/g, '')} again after: ${want.join(', ') || 'nothing'}`, async () => {
      await visit(page, hash); await page.waitForSelector(ready);
      await page.waitForTimeout(500);
      same(await listensTo(page, api), want, 'the events it reloads on');
    });
  }

  await check('a conversation reloads for its own messages only', async () => {
    const me = 'u_manager';
    await visit(manager, '/messages/u_lead'); await manager.waitForSelector('textarea[aria-label="Message"]');
    await manager.waitForTimeout(500);
    const thread = /^\/api\/chat\/u_lead$/;
    const cases = [
      ['a message from the other person', { from: 'u_lead', to: me }, true],
      ['a message of one\'s own from another browser', { from: me, to: 'u_lead' }, true],
      ['a message between two other people', { from: 'u_c1', to: 'u_c2' }, false],
      ['a message from someone else to me', { from: 'u_c1', to: me }, false],
      ['a message to the whole office', { from: 'u_lead', to: 'office' }, false],
      ['the note that a thread was read', {}, false],
    ];
    const got = [];
    for (const [, data] of cases) { got.push(await reloads(manager, thread, 'chat', data)); await manager.waitForTimeout(300); }
    same(got.map((g, i) => `${cases[i][0]}: ${g}`), cases.map((c) => `${c[0]}: ${c[2]}`), 'what brings a reload');
    await visit(manager, '/messages/office'); await manager.waitForSelector('textarea[aria-label="Message"]');
    await manager.waitForTimeout(500);
    same([await reloads(manager, /^\/api\/chat\/office$/, 'chat', { from: 'u_lead', to: 'office' }), await reloads(manager, /^\/api\/chat\/office$/, 'chat', { from: 'u_lead', to: me })], [true, false], 'the office thread: a message to everyone, then one to me alone');
  });

  await check('opening a conversation with unread messages asks for it once', async () => {
    same((await call(lead, 'POST', '/api/chat/u_manager', { body: 'Two walk-ins are waiting at reception.' })).status, 200, 'a message to the manager');
    let asked = 0;
    const listen = (r) => { if (r.method() === 'GET' && /\/api\/chat\/u_lead$/.test(r.url())) asked++; };
    await visit(manager, '/messages'); await manager.waitForSelector('.people .li');
    manager.on('request', listen);
    await manager.locator('.people .li', { hasText: 'Anita Kapoor' }).click();
    await manager.waitForSelector('.thread .bubble:has-text("Two walk-ins are waiting at reception.")');
    await manager.waitForTimeout(1200);
    manager.off('request', listen);
    same(asked, 1, 'requests for the conversation');
  });

  await check('no script errors on the way', async () => { same([...manager.faults, ...counsellor.faults, ...lead.faults], [], 'errors'); });
});
