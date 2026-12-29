// First loads that fail. No screen may be blank and none may say "nothing here" because a request failed: each shows
// what could not be loaded with Try again, and Try again brings the screen back. A record says "not found" only for a
// 404, and a record that changed hands while it was open takes the person back to the list with one line.
const { start, finish, check, group, signIn, call, gate, toasts, open, shot, live, sleep } = require('./lib.cjs');

const get = (path) => (method, url) => method === 'GET' && url.split('?')[0] === path;
const text = (page, sel = '.main') => page.locator(sel).innerText();

/** The server answers again: the screen comes back with Try again, or by itself if it was quicker than the click. */
async function comesBack(page, loaded) {
  await page.click('.load-error button', { timeout: 1000 }).catch(() => {});
  await page.waitForSelector(loaded);
}
/** Opens a screen while its load fails, checks the failure is said and nothing false is, then tries again. */
async function failsThenLoads(page, o) {
  const g = await gate(page, get(o.api), 'hold');
  await open(page, o.hash);
  if (o.seen) await page.reload(); // a screen that was open a moment ago paints from memory; a new page has none
  await page.waitForSelector('.loading');
  const waiting = await text(page);
  check(`${o.name}: while it loads there is a placeholder, and nothing false`, !o.never.test(waiting), waiting);
  await shot(page, `loading-${o.name}`);
  g.mode = 502;
  g.release();
  await page.waitForSelector('.load-error');
  const failed = await text(page);
  check(`${o.name}: a failed load says what could not be loaded, with Try again`, /Couldn't load/.test(failed) && await page.locator('.load-error button:has-text("Try again")').count() === 1, failed);
  check(`${o.name}: a failed load does not claim there is nothing`, !o.never.test(failed), failed);
  await shot(page, `failed-${o.name}`);
  g.mode = 'drop';
  await page.click('.load-error button');
  check(`${o.name}: still said when the connection drops`, await page.waitForSelector('.load-error', { timeout: 12_000 }).then(() => true, () => false));
  g.mode = 'pass';
  await comesBack(page, o.loaded);
  check(`${o.name}: Try again brings the screen back`, await page.locator('.load-error').count() === 0);
  await page.unroute('**/api/**');
}

(async () => {
  await start();
  const c = await signIn('Counsellor');
  await open(c, '/students', '.tbl tbody tr'); // away from Today, so each screen below is opened fresh

  await group('today', () => failsThenLoads(c, { name: 'today', seen: true, hash: '/today', api: '/api/today', loaded: '.row', never: /caught up|No sessions today/ }));
  await group('students', () => failsThenLoads(c, { name: 'students', hash: '/students', api: '/api/students', loaded: '.tbl tbody tr', never: /No students found/ }));
  await group('walk-ins', async () => {
    await failsThenLoads(c, { name: 'walk-ins', hash: '/walk-ins', api: '/api/walkins/today', loaded: '.desk-side .card-h', never: /No walk-ins yet|No campus visits|\n0\n/ });
  });
  await group('pipeline', () => failsThenLoads(c, { name: 'pipeline', hash: '/pipeline', api: '/api/pipeline', loaded: '.deal', never: /^$/ }));

  await group('students: a filter that cannot be loaded', async () => {
    await open(c, '/students', '.tbl tbody tr');
    const g = await gate(c, (m, u) => m === 'GET' && /\/api\/students\?.*stage=/.test(u), 502);
    await c.click('.filters .pick >> nth=0');
    await c.click('.menu button:has-text("Applied")');
    await c.waitForSelector('.load-error');
    const t = await text(c);
    check('the failure is said, the rows of the list before it are gone, and it is not called empty', !/No students found/.test(t) && await c.locator('.tbl tbody tr').count() === 0, t);
    g.mode = 'pass';
    await comesBack(c, '.tbl tbody tr, .empty:has-text("No students found")');
    check('Try again loads that filter', await c.locator('.load-error').count() === 0);
    await c.unroute('**/api/**');
  });

  // ── A record ──────────────────────────────────────────────────────────────────────────────────────────────────
  const [row, unseen] = (await call(c, 'GET', '/api/students?page=1')).json.rows.filter((r) => !r.lostAt);
  const api = `/api/students/${row.id}`;
  await group('record: server fault', async () => {
    await open(c, '/students', '.tbl tbody tr');
    const g = await gate(c, get(api), 502);
    await open(c, `/student/${row.id}`, '.load-error');
    let t = await text(c);
    check('a 502 page is a failed load, not "Student not found"', /Couldn't load this student's record/.test(t) && !/not found|removed/i.test(t), t);
    await shot(c, 'failed-record');
    g.mode = 500; g.body = { error: 'server_error' };
    await c.click('.load-error button');
    await sleep(300);
    t = await text(c);
    check('a 500 is a failed load too', /Couldn't load/.test(t) && !/not found|removed/i.test(t), t);
    g.mode = 'drop';
    await c.click('.load-error button');
    await sleep(300);
    check('and so is a dropped connection', /Couldn't load/.test(await text(c)));
    g.mode = 'pass';
    await comesBack(c, '.record');
    check('Try again opens the record', (await c.locator('.id-top h1').innerText()).trim() === row.name);
    await c.unroute('**/api/**');
  });

  await group('record: 404 and 403', async () => {
    await open(c, '/students', '.tbl tbody tr');
    // A record that was never open here. One that was goes back to the list instead, which is checked further down.
    const g = await gate(c, get(`/api/students/${unseen.id}`), 404, { body: { error: 'not_found' } });
    await open(c, `/student/${unseen.id}`, '.card.empty');
    check('a 404 is "Student not found"', /Student not found/.test(await text(c)));
    await shot(c, 'record-not-found');
    await open(c, '/students', '.tbl tbody tr');
    g.mode = 403; g.body = { error: 'forbidden' };
    await open(c, `/student/${unseen.id}`, '.card.empty');
    check('a 403 says the student is with someone else', /assigned to someone else/.test(await text(c)) && !/not found/i.test(await text(c)));
    await shot(c, 'record-someone-elses');
    // A refusal for another reason, such as the office network, is not "someone else's student".
    await open(c, '/students', '.tbl tbody tr');
    g.body = { error: 'slow_down' };
    await open(c, `/student/${unseen.id}`, '.load-error');
    check('any other 403 is a failed load with Try again', !/assigned to someone else|not found/i.test(await text(c)), await text(c));
    await c.unroute('**/api/**');
  });

  await group('record: it changes while it is open', async () => {
    await open(c, '/students', '.tbl tbody tr');
    await c.click('.tbl tbody tr >> nth=0 >> td >> nth=0');
    await c.waitForSelector('.record');
    const name = (await c.locator('.id-top h1').innerText()).trim();
    const id = c.url().split('/student/')[1];
    const g = await gate(c, get(`/api/students/${id}`), 502);
    await live(c, 'interaction', { studentId: id });
    await sleep(600);
    check('a reload that fails leaves the record on screen', await c.locator('.record').count() === 1 && await c.locator('.load-error').count() === 0);

    // A save the server refuses although the student is still theirs: said once in the server's words, and nothing is lost.
    g.mode = 'pass';
    await gate(c, (m, u) => m === 'POST' && /\/note$/.test(u), 403, { body: { error: 'forbidden' } });
    await c.click('.ch[aria-label="Note"]');
    await c.fill('.composer textarea', 'A note the server will not take');
    await c.waitForSelector('.toast', { state: 'detached' });
    await c.click('.composer .btn.primary');
    await c.waitForSelector('.toast');
    await sleep(600);
    const refused = await toasts(c);
    check('a refused save on a record that is still theirs: one line, the record stays, the note is kept',
      refused.length === 1 && refused[0] === 'You do not have access to that.' && await c.locator('.record').count() === 1 && await c.inputValue('.composer textarea') === 'A note the server will not take', refused.join(' | '));

    // The same refusal once the record has been given to someone else: the screen finds out and goes back.
    await c.waitForSelector('.toast', { state: 'detached' });
    g.mode = 403; g.body = { error: 'forbidden' };
    await c.click('.composer .btn.primary');
    await c.waitForSelector(`.toast:has-text("${name} is now assigned to someone else.")`);
    await c.waitForFunction(() => location.hash === '#/students');
    await sleep(600);
    const said = await toasts(c);
    check('a refusal after a reassignment goes back to the list with one plain line', said.length === 1 && said[0] === `${name} is now assigned to someone else.`, said.join(' | '));
    await shot(c, 'record-handed-on');
    await c.unroute('**/api/**');

    // The stream says the record changed, and the reload answers 403: the same way back, with nothing clicked.
    await c.waitForSelector('.tbl tbody tr');
    await c.click('.tbl tbody tr >> nth=1 >> td >> nth=0');
    await c.waitForSelector('.record');
    const id2 = c.url().split('/student/')[1];
    const name2 = (await c.locator('.id-top h1').innerText()).trim();
    await gate(c, get(`/api/students/${id2}`), 403, { body: { error: 'forbidden' } });
    await live(c, 'interaction', { studentId: id2 });
    await c.waitForSelector(`.toast:has-text("${name2} is now assigned to someone else.")`);
    await c.waitForFunction(() => location.hash === '#/students');
    check('the record\'s own live event does the same without a click', true);
    await c.unroute('**/api/**');

    // Erased while open: nothing of the record stays on screen.
    await c.waitForSelector('.tbl tbody tr');
    await c.click('.tbl tbody tr >> nth=2 >> td >> nth=0');
    await c.waitForSelector('.record');
    const id3 = c.url().split('/student/')[1];
    await gate(c, get(`/api/students/${id3}`), 404, { body: { error: 'not_found' } });
    await live(c, 'interaction', { studentId: id3 });
    await c.waitForSelector('.card.empty:has-text("Student not found")');
    check('a record that is gone shows "Student not found" and nothing of the record', await c.locator('.record').count() === 0);
    await c.unroute('**/api/**');
  });

  // ── Team lead: the pipeline's two views never show each other's lanes ──────────────────────────────────────────
  const l = await signIn('Team lead');
  await group('pipeline: team and mine', async () => {
    await open(l, '/pipeline', '.deal');
    const mine = await l.locator('.head .num').innerText();
    const g = await gate(l, (m, u) => m === 'GET' && u === '/api/pipeline', 502);
    await l.click('.seg button:has-text("Team")');
    await l.waitForSelector('.load-error');
    check('the team view failing does not leave "Mine" lanes under the Team switch', await l.locator('.deal').count() === 0);
    g.mode = 'pass';
    await comesBack(l, '.deal');
    const team = await l.locator('.head .num').innerText();
    await l.click('.seg button:has-text("Mine")');
    await sleep(300);
    check('switching back shows the other view at once', await l.locator('.head .num').innerText() === mine && Number(team) >= Number(mine), `mine ${mine}, team ${team}`);
    await l.unroute('**/api/**');
  });

  check('no page threw an error', c.errors.length + l.errors.length === 0, [...c.errors, ...l.errors].join(' | '));
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
