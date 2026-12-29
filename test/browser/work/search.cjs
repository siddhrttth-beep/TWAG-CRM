// Searching for a student, in the Students list, in quick search (Ctrl K) and in the new-session dialog. Typing a
// name sends one request however fast or slowly it is typed, a single letter sends none, a slow answer to an earlier
// search never replaces a later one, and a search that fails says so instead of "no students" or "type two letters".
// The Students list also stays quiet when nothing on it can have changed.
const { start, finish, check, group, signIn, call, gate, open, shot, live, sleep } = require('./lib.cjs');

const searches = (g) => g.seen.filter((s) => /[?&]q=/.test(s.path));
const lists = (method, url) => method === 'GET' && /^\/api\/students(\?|$)/.test(url);
const type = (page, selector, text, ms) => page.locator(selector).pressSequentially(text, { delay: ms });
/** Makes the page believe its tab was hidden or shown again, the way switching tabs does. */
const tab = (page, state) => page.evaluate((s) => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s }); document.dispatchEvent(new Event('visibilitychange')); }, state);

(async () => {
  await start();
  const c = await signIn('Counsellor');
  const made = await call(c, 'POST', '/api/students', { name: "Ryan D'Souza", phone: '9820011223', email: '', course: '', college: '', source: 'Referral', consent: true });
  check('a student with an apostrophe in the name is on file', made.status === 200, JSON.stringify(made.json));
  const names = (await call(c, 'GET', '/api/students?page=1')).json.rows.map((r) => r.name);
  const [first, other] = [names.find((n) => !n.includes("'")), names.find((n) => !n.includes("'") && n.split(' ')[0] !== names.find((x) => !x.includes("'")).split(' ')[0])];

  await group('students list', async () => {
    await open(c, '/students', '.tbl tbody tr');
    const g = await gate(c, lists);
    const box = '.search input';
    await type(c, box, first.slice(0, 1), 0);
    await sleep(900);
    check('one letter: no request, and a line says to keep typing', searches(g).length === 0 && /Type at least two letters/.test(await c.locator('.filters').innerText()));
    await shot(c, 'students-one-letter');
    await c.fill(box, '');
    await type(c, box, first.split(' ')[0], 40);
    await c.waitForSelector(`.tbl tbody tr:has-text("${first}")`);
    await sleep(700);
    check('a name typed fast: one request', searches(g).length === 1, searches(g).map((s) => s.path).join(' '));
    await c.fill(box, '');
    await sleep(700);
    g.seen.length = 0;
    await type(c, box, other.split(' ')[0], 350);
    await c.waitForSelector(`.tbl tbody tr:has-text("${other}")`);
    await sleep(700);
    check('a name typed slowly, a key every 350 ms: one request', searches(g).length === 1, searches(g).map((s) => s.path).join(' '));

    await c.fill(box, "D'Souza");
    await c.waitForSelector('.tbl tbody tr:has-text("Ryan D\'Souza")');
    check('a name with an apostrophe is found', true);

    // The answer to an earlier search arrives after the answer to a later one: it is dropped. On a new page, because a
    // search made a moment ago is shown from memory at once.
    await c.reload();
    await c.waitForSelector('.tbl tbody tr');
    const slow = await gate(c, (m, u) => m === 'GET' && new RegExp(`q=${first.split(' ')[0]}`).test(u), 'hold');
    await c.fill(box, first.split(' ')[0]);
    await sleep(800);
    check('while a search is on its way the rows of the one before are dimmed', await c.getAttribute('.tbl', 'aria-busy') === 'true' && slow.held.length === 1);
    await c.fill(box, other.split(' ')[0]);
    const onlyOther = (word) => { const rows = [...document.querySelectorAll('.tbl tbody tr')]; return rows.length > 0 && rows.every((r) => r.textContent.includes(word)) && document.querySelector('.tbl').getAttribute('aria-busy') !== 'true'; };
    await c.waitForFunction(onlyOther, other.split(' ')[0]);
    slow.mode = 'pass';
    slow.release();
    await sleep(600);
    const shown = await c.locator('.tbl tbody').innerText();
    check('a late answer to an earlier search does not replace the later one', await c.evaluate(onlyOther, other.split(' ')[0]) && !shown.includes(first), shown.slice(0, 80));

    // A search that fails.
    await c.fill(box, '');
    await c.waitForSelector(`.tbl tbody tr >> nth=3`);
    g.mode = 502;
    await c.fill(box, 'Zz');
    await c.waitForSelector('.load-error');
    const t = await c.locator('.main').innerText();
    check('a failed search says it failed, with Try again', /Couldn't load the students list/.test(t) && /Try again/.test(t), t);
    check('and shows no rows from before, no "No students found" and no "type two letters"', await c.locator('.tbl tbody tr').count() === 0 && !/No students found|Type at least two/.test(t));
    await shot(c, 'students-search-failed');
    g.mode = 'pass';
    await c.click('.load-error button', { timeout: 1000 }).catch(() => {}); // or it came back by itself
    await c.waitForSelector('.empty:has-text("No students found")');
    check('Try again runs the search: now it really is empty', true);
    await shot(c, 'students-empty');
  });

  await group('students list left open', async () => {
    await c.reload(); // nothing left waiting from the failed searches above
    await open(c, '/today', '.row');
    await open(c, '/students', '.tbl tbody tr');
    const g = await gate(c, lists);
    for (let i = 0; i < 12; i++) { await live(c, 'queue'); await sleep(250); }
    await sleep(1500);
    check('twelve live updates in three seconds, just after the page loaded: no reload yet', g.seen.length === 0, `${g.seen.length} requests`);
    for (let i = 0; i < 5; i++) { await tab(c, 'hidden'); await sleep(150); await tab(c, 'visible'); await sleep(350); }
    await live(c, 'notice');
    await live(c, 'interaction', { studentId: 'x' });
    await sleep(12_500);
    check('they are answered by one reload', g.seen.length === 1, `${g.seen.length} requests`);
    g.seen.length = 0;
    for (let i = 0; i < 5; i++) { await tab(c, 'hidden'); await sleep(150); await tab(c, 'visible'); await sleep(350); }
    await sleep(1000);
    check('coming back to the tab five times with nothing changed: no request', g.seen.length === 0, `${g.seen.length} requests`);
    await tab(c, 'hidden');
    for (let i = 0; i < 4; i++) { await live(c, 'queue'); await sleep(100); }
    await sleep(16_000);
    check('live updates while the tab is hidden: nothing is fetched', g.seen.length === 0, `${g.seen.length} requests`);
    await tab(c, 'visible');
    await sleep(1200);
    check('and one reload when the tab is looked at again', g.seen.length === 1, `${g.seen.length} requests`);
  });

  await group('quick search', async () => {
    await open(c, '/today', '.row');
    const g = await gate(c, lists);
    const box = '.palette input';
    await c.keyboard.press('Control+k');
    await c.waitForSelector(box);
    await type(c, box, first.slice(0, 1), 0);
    await sleep(900);
    check('one letter: no request, "Type at least two letters."', searches(g).length === 0 && /Type at least two letters\./.test(await c.locator('.palette').innerText()));
    await c.fill(box, '');
    await type(c, box, first.split(' ')[0], 250);
    await c.waitForSelector(`.palette .results button:has-text("${first}")`);
    await sleep(700);
    check('a name typed a key every 250 ms: one request', searches(g).length === 1, searches(g).map((s) => s.path).join(' '));
    await shot(c, 'palette-hits');

    await c.fill(box, "D'So");
    await c.waitForSelector('.palette .results button:has-text("Ryan D\'Souza")');
    check('a name with an apostrophe is found', true);

    g.mode = 502;
    await c.fill(box, other.split(' ')[0]);
    await c.waitForSelector('.palette .hint.failed');
    const t = await c.locator('.palette').innerText();
    check('a failed search says so', /Couldn't search\./.test(t) && /Try again/.test(t), t);
    check('and not "Type at least two letters", not "No students found", and the earlier hits are gone', !/Type at least two|No students found/.test(t) && await c.locator('.palette .results button').count() === 0);
    await shot(c, 'palette-failed');
    await c.keyboard.press('Enter');
    await sleep(200);
    check('Enter opens nothing while there is no answer', /#\/today$/.test(c.url()));
    g.mode = 'pass';
    await c.click('.palette .hint .link');
    await c.waitForSelector(`.palette .results button:has-text("${other}")`);
    check('Try again finds the student', true);

    // Enter straight after typing must not open a hit left from the search before.
    const hold = await gate(c, (m, u) => m === 'GET' && /q=Ry/.test(u), 'hold');
    await c.fill(box, 'Ry');
    await c.keyboard.press('Enter');
    await sleep(900);
    check('Enter before the answer arrives opens nothing', /#\/today$/.test(c.url()) && /Searching/.test(await c.locator('.palette').innerText()), await c.locator('.palette').innerText());
    await shot(c, 'palette-searching');
    hold.release();
    await c.waitForSelector('.palette .results button:has-text("Ryan")');
    await c.keyboard.press('Enter');
    await c.waitForSelector('.record');
    check('Enter after it arrives opens the first hit', (await c.locator('.id-top h1').innerText()).includes('Ryan'));
  });

  await group('new session: the student picker', async () => {
    await open(c, '/calendar', '.cal');
    const g = await gate(c, lists);
    await c.click('.head .btn.primary');
    const box = '.dialog input[placeholder="Search by name"]';
    await c.waitForSelector(box);
    await type(c, box, first.slice(0, 1), 0);
    await sleep(900);
    check('one letter: no request, and a line says to keep typing', searches(g).length === 0 && /Type at least two letters\./.test(await c.locator('.dialog').innerText()));
    await c.fill(box, '');
    await type(c, box, first.split(' ')[0], 250);
    await c.waitForSelector(`.dialog .results button:has-text("${first}")`);
    await sleep(700);
    check('a name typed a key every 250 ms: one request', searches(g).length === 1, searches(g).map((s) => s.path).join(' '));
    await c.fill(box, "D'Souza");
    await c.waitForSelector('.dialog .results button:has-text("Ryan D\'Souza")');
    check('a name with an apostrophe is found', true);
    g.mode = 502;
    await c.fill(box, other.split(' ')[0]);
    await c.waitForSelector('.dialog .err:has-text("Couldn\'t search.")');
    check('a failed search says so, and the earlier hits are gone', await c.locator('.dialog .results button').count() === 0);
    await shot(c, 'session-search-failed');
    g.mode = 'pass';
    await c.click('.dialog .err .link');
    await c.waitForSelector(`.dialog .results button:has-text("${other}")`);
    await c.click(`.dialog .results button:has-text("${other}")`);
    await c.waitForSelector('.dialog .slot');
    check('Try again finds the student, who can then be picked', (await c.locator('.dialog .slot').innerText()).includes(other));
  });

  check('no page threw an error', c.errors.length === 0, c.errors.join(' | '));
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
