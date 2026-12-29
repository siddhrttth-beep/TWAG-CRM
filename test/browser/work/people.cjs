// Adding people: a new student from the Students list, and a walk-in at the front desk. A mobile number that is not
// ten digits never reaches the server and the reason is shown beside the field; a number the server refuses is shown
// the same way; a number typed with spaces or +91 is sent as its ten digits.
const { start, finish, check, group, signIn, call, gate, toasts, open, shot, sleep } = require('./lib.cjs');

const creates = (method, url) => method === 'POST' && url === '/api/students';
const BAD = ['98765 4321', '----------', '98765-43210-1', 'ninety-eight', '+91 98765 4321'];
const students = async (page, q) => (await call(page, 'GET', `/api/students?${new URLSearchParams({ q })}`)).json.rows;

(async () => {
  await start();
  const c = await signIn('Counsellor');

  await group('add student', async () => {
    await open(c, '/students', '.tbl tbody tr');
    const g = await gate(c, creates);
    await c.click('button:has-text("Add student")');
    const phone = c.locator('.dialog .field:has-text("Mobile number") input');
    await c.fill('.dialog .field:has-text("Full name") input', 'Meera Pillai');
    await c.check('.dialog input[type=checkbox]');
    for (const bad of BAD) {
      await phone.fill(bad);
      await c.click('.dialog .btn.primary');
      await c.waitForSelector('.dialog .field:has-text("Mobile number") .err');
      const said = await c.locator('.dialog .field:has-text("Mobile number") .err').innerText();
      check(`"${bad}": nothing is sent, and the field says what is wrong`, g.seen.length === 0 && /10-digit mobile number/.test(said) && await phone.getAttribute('aria-invalid') === 'true', said);
    }
    await shot(c, 'add-student-bad-number');
    check('no student was created without a number', (await students(c, 'Meera Pillai')).length === 0);
    check('the dialog is still open with the name kept', await c.inputValue('.dialog .field:has-text("Full name") input') === 'Meera Pillai');

    // The server refuses the number: the same words, in the same place.
    g.mode = 400; g.body = { error: 'bad_phone' };
    await phone.fill('9876543210');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .field:has-text("Mobile number") .err');
    check('a number the server refuses is explained beside the field too', /10-digit mobile number/.test(await c.locator('.dialog .field:has-text("Mobile number") .err').innerText()) && g.seen.length === 1 && (await toasts(c)).length === 0);

    g.mode = 502; g.body = undefined;
    await phone.fill('98765 43210');
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.dialog .dialog-b > .err');
    check('a failed save keeps the dialog and everything typed', await c.inputValue('.dialog .field:has-text("Full name") input') === 'Meera Pillai' && await phone.inputValue() === '98765 43210', await c.locator('.dialog .dialog-b > .err').innerText());
    await shot(c, 'add-student-failed');

    g.mode = 'hold';
    await c.click('.dialog .btn.primary');
    await sleep(100);
    await c.locator('.dialog .btn.primary').click({ force: true, timeout: 1500 }).catch(() => {});
    await sleep(300);
    const sent = g.seen.filter((s) => JSON.parse(s.body).phone === '9876543210' && JSON.parse(s.body).name === 'Meera Pillai');
    check('held and clicked twice: one more request, with the number as ten digits and a once key', g.seen.length === 3 && typeof JSON.parse(g.seen[2].body).once === 'string', `${g.seen.length - 2} sent, phone ${JSON.parse(g.seen[2].body).phone}`);
    check('the button is off and says it is working', await c.locator('.dialog .btn.primary').isDisabled() && /Adding/.test(await c.locator('.dialog .btn.primary').innerText()));
    await shot(c, 'add-student-busy');
    g.release();
    await c.waitForSelector('.record');
    check('the student is created once, with the number, and the record opens', (await students(c, 'Meera Pillai')).length === 1 && (await c.locator('.id-top h1').innerText()).trim() === 'Meera Pillai' && sent.length >= 1);
    check('the number is on the record', /98/.test(await c.locator('.props').first().innerText()), await c.locator('.props').first().innerText());

    await open(c, '/students', '.tbl tbody tr');
    await c.click('button:has-text("Add student")');
    await c.fill('.dialog .field:has-text("Full name") input', 'Rohan Bhatt');
    await c.fill('.dialog .field:has-text("Mobile number") input', '+91 98111-22333');
    await c.check('.dialog input[type=checkbox]');
    g.mode = 'pass';
    await c.click('.dialog .btn.primary');
    await c.waitForSelector('.record');
    check('"+91 98111-22333" is accepted and sent as 9811122333', JSON.parse(g.seen.at(-1).body).phone === '9811122333');
  });

  await group('walk-in', async () => {
    await open(c, '/walk-ins', '.frontdesk');
    await c.waitForSelector('.desk-side .card-h');
    const g = await gate(c, creates);
    const before = (await call(c, 'GET', '/api/walkins/today')).json.rows.length;
    const phone = c.locator('.frontdesk .field:has-text("Mobile number") input');
    await c.fill('.frontdesk .field:has-text("full name") input', 'Dev Malhotra');
    await c.check('.frontdesk input[type=checkbox]');
    for (const bad of BAD) {
      await phone.fill(bad);
      await c.click('.frontdesk .btn.primary');
      await c.waitForSelector('.frontdesk .field:has-text("Mobile number") .err');
      const said = await c.locator('.frontdesk .field:has-text("Mobile number") .err').innerText();
      check(`"${bad}": nothing is sent, and the field says what is wrong`, g.seen.length === 0 && /10-digit mobile number/.test(said), said);
    }
    await shot(c, 'walk-in-bad-number');
    check('no visit was recorded', (await call(c, 'GET', '/api/walkins/today')).json.rows.length === before && !(await toasts(c)).some((t) => /registered/.test(t)));
    g.mode = 400; g.body = { error: 'bad_phone' };
    await phone.fill('9876501234');
    await c.click('.frontdesk .btn.primary');
    await c.waitForSelector('.frontdesk .field:has-text("Mobile number") .err');
    check('a number the server refuses is explained beside the field too', g.seen.length === 1 && await c.inputValue('.frontdesk .field:has-text("full name") input') === 'Dev Malhotra');
    g.mode = 'pass';
    await phone.fill('098765 01234');
    await c.click('.frontdesk .btn.primary');
    await c.waitForSelector('.desk-side .li:has-text("Dev Malhotra")');
    check('"098765 01234" is accepted and sent as 9876501234', JSON.parse(g.seen.at(-1).body).phone === '9876501234' && (await call(c, 'GET', '/api/walkins/today')).json.rows.length === before + 1);
  });

  check('no page threw an error', c.errors.length === 0, c.errors.join(' | '));
  await finish();
})().catch(async (e) => { check('the script ran to the end', false, e.message); await finish(); });
