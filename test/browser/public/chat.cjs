// The website chat, as a visitor meets it when the server misbehaves. See lib.cjs for how to run this.
const { run, check, equal, truthy, visitor, intercept, hostErrorPage, refusal, json, cut, never, layout, fieldError, shot } = require('./lib.cjs');

const RETRYING = 'Our system is not answering just now. Trying again…';
const DOWN_FORM = 'Our system is still not answering. Everything you entered is still here. Try again in a minute.';
const DOWN_SEND = 'Not sent. Our system is not answering, and your message is still in the box.';
const QUESTION = 'Is the hostel open to first-year students?';
const PHONE = (n) => `98${String(10000000 + n)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, fn, ms = 5000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms;) { if (await fn()) return; await sleep(25); }
  throw new Error(`waited ${ms} ms for: ${what}`);
}
/** The words on a line of the page, or '' while it is hidden. */
const words = (page, selector) => page.evaluate((s) => { const el = document.querySelector(s); return el && !el.hidden ? el.textContent : ''; }, selector);
const fields = (page) => page.evaluate(() => { const f = document.querySelector('#start'); return f ? { name: f.elements.name.value, phone: f.elements.phone.value, text: f.elements.text.value, consent: f.elements.consent.checked } : null; });
async function fill(page, o = {}) {
  await page.fill('input[name=name]', o.name ?? 'Asha Menon');
  await page.fill('input[name=phone]', o.phone ?? PHONE(1));
  await page.fill('textarea[name=text]', o.text ?? QUESTION);
  if (o.consent !== false) await page.check('input[name=consent]');
}
/** A visitor with a chat open on the real server. */
async function chatting(browser, base, o = {}) {
  const page = await visitor(browser, base, o);
  if (o.clock) await page.clock.install();
  await page.goto(`${base}/chat.html`);
  await fill(page, o);
  await page.click('#start .btn');
  await page.waitForSelector('.log .msg.out');
  return page;
}
const bubbles = (page) => page.evaluate(() => [...document.querySelectorAll('.log .msg')].map((el) => `${el.classList.contains('out') ? 'me' : 'them'}: ${el.textContent}`));
/** A reply as the server writes it to the live line. With `at`, the frame carries that time as its id. */
const reply = (text, at) => `event: reply\n${at ? `id: ${at}\n` : ''}data: ${JSON.stringify({ text, at: at || Date.now() })}\n\n`;

run(async ({ server, browser, base }) => {
  // ── Starting a chat ────────────────────────────────────────────────────────────────────────────────────────────
  await check('start: a 9-digit number is named beside its field, nothing is sent and nothing typed is lost', async () => {
    const page = await visitor(browser, base);
    const start = await intercept(page, '/public/chat/start');
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: '98765 4321' });
    await page.click('#start .btn');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    equal(await fields(page), { name: 'Asha Menon', phone: '98765 4321', text: QUESTION, consent: true }, 'the form');
    equal(start.n, 0, 'requests sent');
    equal(await page.evaluate(() => document.activeElement?.getAttribute('name')), 'phone', 'the field with the cursor');
    await shot(page, 'chat-start-wrong-number-1440');
    await page.fill('input[name=phone]', '98765 43210');
    equal(await words(page, '#err-phone'), '', 'the message once the number is being put right');
  });

  await check('start: every empty field gets its own message, in the page language', async () => {
    const page = await visitor(browser, base, { size: [390, 844] });
    await page.goto(`${base}/chat.html`);
    await page.click('#start .btn');
    await fieldError(page, 'name', 'Enter your full name.');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    await fieldError(page, 'text', 'Write your question.');
    await fieldError(page, 'consent', 'Tick this box so we can reply to you.');
    await layout(page);
    await shot(page, 'chat-start-empty-390');
    await page.click('[data-lang=hi]');
    await page.click('#start .btn');
    await fieldError(page, 'phone', '10 अंकों का मोबाइल नंबर लिखें।');
    await layout(page);
    await shot(page, 'chat-start-empty-hindi-390');
  });

  await check('start: an error page from the host is "not answering", is tried again by itself, then offers a button, and keeps the form', async () => {
    const page = await visitor(browser, base);
    await page.clock.install();
    const start = await intercept(page, '/public/chat/start', hostErrorPage);
    await page.goto(`${base}/chat.html`);
    await fill(page);
    await page.click('#start .btn');
    await until('the first try', () => start.n === 1);
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    truthy(await page.isDisabled('#start .btn'), 'the button is not switched off while the request is on its way');
    await shot(page, 'chat-start-retrying-1440');
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => start.n === n); }
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_FORM);
    equal(start.n, 4, 'tries');
    equal(await page.getAttribute('#problem', 'role'), 'alert', 'role of the message');
    equal(await words(page, '#state'), '', 'the "trying again" line afterwards');
    equal(await page.innerText('#start .btn'), 'Try again', 'the button');
    truthy(!(await page.isDisabled('#start .btn')), 'the button stayed switched off');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: true }, 'the form');
    truthy(!(await page.innerText('#widget')).includes('Check your name'), 'the visitor is told their entry is wrong');
    truthy(start.bodies.every((b) => typeof b.once === 'string' && b.once.length >= 8 && b.once === start.bodies[0].once), 'every try must carry the same once key');
    await layout(page);
    await shot(page, 'chat-start-not-answering-1440');
    start.how = null; // the server is back
    await page.click('#start .btn');
    await page.waitForSelector('.log .msg.out');
    equal(await bubbles(page), [`me: ${QUESTION}`], 'the conversation');
    equal(start.bodies[4].once, start.bodies[0].once, 'the once key of the try that went through');
    equal(page.faults, [], 'page errors');
  });

  await check('start: a request that never returns is given up after 15 seconds and tried again', async () => {
    const page = await visitor(browser, base, { size: [390, 844] });
    await page.clock.install();
    const start = await intercept(page, '/public/chat/start', never);
    await page.goto(`${base}/chat.html`);
    await fill(page);
    await page.click('#start .btn');
    await until('the first try', () => start.n === 1);
    equal(await page.innerText('#start .btn'), 'Sending…', 'the button while waiting');
    await shot(page, 'chat-start-sending-390');
    await page.clock.fastForward(15000);
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    await shot(page, 'chat-start-retrying-390');
    await page.clock.fastForward(2000);
    await until('the second try', () => start.n === 2);
    await page.clock.fastForward(15000);
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_FORM);
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: true }, 'the form');
    await layout(page);
    await shot(page, 'chat-start-not-answering-390');
  });

  await check('start: a cut connection is "not answering" too', async () => {
    const page = await visitor(browser, base);
    await page.clock.install();
    const start = await intercept(page, '/public/chat/start', cut);
    await page.goto(`${base}/chat.html`);
    await fill(page);
    await page.click('#start .btn');
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => start.n === n); }
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_FORM);
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: true }, 'the form');
  });

  await check('start: a refusal from the server names the field, is not tried again, and keeps the form', async () => {
    const page = await visitor(browser, base);
    const start = await intercept(page, '/public/chat/start', refusal(400, 'bad_phone'));
    await page.goto(`${base}/chat.html`);
    await fill(page);
    await page.click('#start .btn');
    await fieldError(page, 'phone', 'Enter a 10-digit mobile number.');
    start.how = refusal(400, 'consent_required');
    await page.click('#start .btn');
    await fieldError(page, 'consent', 'Tick this box so we can reply to you.');
    start.how = refusal(400, 'bad_form');
    await page.click('#start .btn');
    await until('the general message', async () => (await words(page, '#problem')) === 'Check your name and a 10-digit mobile number, then try again.');
    start.how = refusal(429, 'slow_down');
    await page.click('#start .btn');
    await until('the busy message', async () => (await words(page, '#problem')) === 'Too many chats were started just now. Please try again in a few minutes.');
    equal(await page.innerText('#start .btn'), 'Start chat', 'the button');
    await sleep(300);
    equal(start.n, 4, 'requests (one per click, none repeated)');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: true }, 'the form');
    await shot(page, 'chat-start-busy-1440');
  });

  await check('start: a double click sends one request, and the button is off until it is answered', async () => {
    const page = await visitor(browser, base);
    let held;
    const start = await intercept(page, '/public/chat/start', (route) => { held = route; });
    await page.goto(`${base}/chat.html`);
    await fill(page, { name: 'Esha Doublestart', phone: PHONE(2) });
    await page.dblclick('#start .btn');
    await until('the request', () => start.n === 1);
    await page.evaluate(() => document.querySelector('#start').requestSubmit()); // Enter in a field while it is on its way
    await sleep(300);
    equal(start.n, 1, 'requests while the first is held');
    truthy(await page.isDisabled('#start .btn'), 'the button is not switched off');
    start.how = null;
    await held.continue();
    await page.waitForSelector('.log .msg.out');
    equal(start.n, 1, 'requests in all');
    equal(await bubbles(page), [`me: ${QUESTION}`], 'the conversation');
  });

  await check('start: the form survives a change of language and a reload', async () => {
    const page = await visitor(browser, base);
    await page.goto(`${base}/chat.html`);
    await fill(page, { consent: false });
    await page.click('[data-lang=hi]');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: false }, 'the form after switching to Hindi');
    await page.click('[data-lang=en]');
    await page.reload();
    await page.waitForSelector('#start');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(1), text: QUESTION, consent: false }, 'the form after a reload');
  });

  // ── Messages in an open chat ───────────────────────────────────────────────────────────────────────────────────
  await check('message: an error page keeps the chat and the typed message, tries again, then offers a button', async () => {
    const page = await chatting(browser, base, { clock: true, phone: PHONE(3) });
    const send = await intercept(page, '/public/chat/send', hostErrorPage);
    await page.fill('#send input', 'And what are the fees?');
    await page.click('#send .btn');
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    truthy(await page.isDisabled('#send .btn'), 'Send is not switched off while the message is on its way');
    await shot(page, 'chat-message-retrying-1440');
    for (const [wait, n] of [[2000, 2], [5000, 3], [10000, 4]]) { await page.clock.fastForward(wait); await until(`try ${n}`, () => send.n === n); }
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_SEND);
    equal(await page.inputValue('#send input'), 'And what are the fees?', 'the message box');
    equal(await bubbles(page), [`me: ${QUESTION}`], 'the conversation');
    truthy(await page.evaluate(() => !!sessionStorage.getItem('chat')), 'the chat was thrown away');
    equal(await page.innerText('#send .btn'), 'Try again', 'the button');
    truthy(send.bodies.every((b) => b.once && b.once === send.bodies[0].once), 'every try must carry the same once key');
    await layout(page);
    await shot(page, 'chat-message-not-sent-1440');
    send.how = null;
    await page.click('#send .btn');
    await until('the message to go', async () => (await bubbles(page)).length === 2);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'me: And what are the fees?'], 'the conversation');
    equal(await page.inputValue('#send input'), '', 'the message box once it is sent');
    equal(await words(page, '#problem'), '', 'the message once it is sent');
    await page.fill('#send input', 'Thank you');
    await page.press('#send input', 'Enter');
    await until('the next message to go', async () => (await bubbles(page)).length === 3);
    truthy(send.bodies[5].once && send.bodies[5].once !== send.bodies[0].once, 'the next message needs a once key of its own');
    equal(page.faults, [], 'page errors');
  });

  await check('message: a request that never returns, a cut connection and a refusal all keep the message in the box', async () => {
    const page = await chatting(browser, base, { clock: true, size: [390, 844], phone: PHONE(4) });
    const send = await intercept(page, '/public/chat/send', never);
    await page.fill('#send input', 'Do you have a bus from Kochi?');
    await page.press('#send input', 'Enter');
    await until('the first try', () => send.n === 1);
    truthy(await page.evaluate(() => document.querySelector('#send input').readOnly), 'the box can be edited while its message is on the way');
    await page.clock.fastForward(15000);
    await until('the page to say it is trying again', async () => (await words(page, '#state')) === RETRYING);
    send.how = cut;
    await page.clock.fastForward(2000);
    await until('the second try', () => send.n === 2);
    await page.clock.fastForward(5000);
    await page.clock.fastForward(10000);
    await until('the page to stop trying', async () => (await words(page, '#problem')) === DOWN_SEND);
    equal(await page.inputValue('#send input'), 'Do you have a bus from Kochi?', 'the message box');
    await layout(page);
    await shot(page, 'chat-message-not-sent-390');
    send.how = refusal(429, 'slow_down');
    const before = send.n;
    await page.click('#send .btn');
    await until('the busy message', async () => (await words(page, '#problem')) === 'Not sent. Too many messages were sent in a short time. Try again in a minute.');
    equal(send.n, before + 1, 'a refusal is not tried again');
    equal(await page.inputValue('#send input'), 'Do you have a bus from Kochi?', 'the message box');
    equal((await bubbles(page)).length, 1, 'lines in the conversation');
  });

  await check('message: two presses of Enter send one request', async () => {
    const page = await chatting(browser, base, { phone: PHONE(5) });
    let held;
    const send = await intercept(page, '/public/chat/send', (route) => { held = route; });
    await page.fill('#send input', 'Only once, please');
    await page.press('#send input', 'Enter');
    await page.press('#send input', 'Enter');
    await page.dblclick('#send .btn', { force: true });
    await until('the request', () => send.n === 1);
    await sleep(300);
    equal(send.n, 1, 'requests while the first is held');
    send.how = null;
    await held.continue();
    await until('the message to go', async () => (await bubbles(page)).length === 2);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'me: Only once, please'], 'the conversation');
  });

  await check('message: long words and many lines stay inside the chat, at phone and desktop width', async () => {
    for (const size of [[390, 844], [1440, 900]]) {
      const page = await chatting(browser, base, { size, phone: PHONE(size[0]), text: `${QUESTION} ${'https://example.org/a-very-long-address/'.repeat(6)}` });
      await page.fill('#send input', 'A'.repeat(180));
      await page.press('#send input', 'Enter');
      await until('the message to go', async () => (await bubbles(page)).length === 2);
      await layout(page);
      const fits = await page.evaluate(() => { const box = document.querySelector('#log').getBoundingClientRect(); return [...document.querySelectorAll('.log .bubble')].every((b) => { const r = b.getBoundingClientRect(); return r.left >= box.left - 1 && r.right <= box.right + 1; }); });
      truthy(fits, `a bubble is wider than the chat at ${size[0]}px`);
      await shot(page, `chat-open-long-${size[0]}`);
    }
  });

  await check('message: what is typed survives a change of language and a reload, and the chat stays open', async () => {
    const page = await chatting(browser, base, { phone: PHONE(6) });
    await page.fill('#send input', 'Half a thought');
    await page.click('[data-lang=hi]');
    equal(await page.inputValue('#send input'), 'Half a thought', 'the message box after switching to Hindi');
    await page.click('[data-lang=en]');
    await page.reload();
    await page.waitForSelector('.log .msg.out');
    equal(await page.inputValue('#send input'), 'Half a thought', 'the message box after a reload');
    equal(await bubbles(page), [`me: ${QUESTION}`], 'the conversation after a reload');
  });

  // ── The live line and the replies that came while the visitor was away ────────────────────────────────────────
  await check('stream: a reply is shown, a dropped line says "Reconnecting", and it comes back by itself', async () => {
    const page = await visitor(browser, base, { size: [390, 844] });
    // Only the line is looked at here, so there is no history to fetch: a real one would not know the reply made up below.
    await intercept(page, '/public/chat/history', refusal(404, 'not_found'));
    // The first line delivers one reply and ends; after that the server refuses the line until `back`.
    let back = false;
    let opened = 0;
    await page.route((url) => url.pathname === '/public/chat/stream', (route) => {
      opened++;
      if (opened === 1) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `: connected\n\n${reply('Yes, first-year students get hostel rooms.')}` });
      return back ? route.continue() : hostErrorPage(route);
    });
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: PHONE(7) });
    await page.click('#start .btn');
    await until('the reply', async () => (await bubbles(page)).length === 2);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'them: Yes, first-year students get hostel rooms.'], 'the conversation');
    await page.waitForSelector('#link:not([hidden])', { timeout: 6000 });
    equal(await page.innerText('#link'), 'Reconnecting…', 'the line that says so');
    equal(await page.getAttribute('#link', 'role'), 'status', 'its role');
    const tries = opened;
    truthy(tries >= 2, 'the line was not tried again');
    await layout(page);
    await shot(page, 'chat-reconnecting-390');
    await page.fill('#send input', 'Thank you'); // a message still goes while the line is down
    await page.press('#send input', 'Enter');
    await until('the message to go', async () => (await bubbles(page)).length === 3);
    back = true;
    await page.waitForSelector('#link', { state: 'hidden', timeout: 40000 });
    truthy(opened > tries, 'the line did not come back');
    equal(page.faults, [], 'page errors');
  });

  await check('stream: coming back to the tab reconnects at once instead of sitting out the pause', async () => {
    const page = await visitor(browser, base);
    let back = false;
    let opened = 0;
    await page.route((url) => url.pathname === '/public/chat/stream', (route) => { opened++; return back ? route.continue() : cut(route); });
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: PHONE(8) });
    await page.click('#start .btn');
    await page.waitForSelector('#link:not([hidden])', { timeout: 6000 });
    await until('the pauses to grow', () => opened >= 4, 12000); // 1, 2, 4 seconds: the next pause is about 8
    back = true;
    const t0 = Date.now();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForSelector('#link', { state: 'hidden', timeout: 3000 });
    truthy(Date.now() - t0 < 3000, 'the page waited out its pause');
  });

  await check('history: on opening, on reconnecting and on returning to the tab the server\'s copy replaces the list, with no reply shown twice', async () => {
    const page = await visitor(browser, base);
    const said = [{ direction: 'in', text: QUESTION, at: 1000 }];
    const history = await intercept(page, '/public/chat/history', (route) => json({ rows: said })(route));
    let opened = 0;
    await page.route((url) => url.pathname === '/public/chat/stream', (route) => {
      opened++;
      // The second line brings a reply live that the history has as well.
      if (opened === 2) { said.push({ direction: 'out', text: 'Fees are on the way by WhatsApp.', at: 2000 }); return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `: connected\n\n${reply('Fees are on the way by WhatsApp.', 2000)}` }); }
      return opened === 1 ? route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': connected\n\n' }) : route.continue();
    });
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: PHONE(9) });
    await page.click('#start .btn');
    await until('the history to be asked for on opening', () => history.n >= 1);
    await until('the reply', async () => (await bubbles(page)).length === 2, 8000);
    await until('the history to be asked for on reconnecting', () => history.n >= 3, 8000);
    await sleep(300);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'them: Fees are on the way by WhatsApp.'], 'the conversation (the reply once)');
    // A reply sent while the visitor was on another tab: nothing arrives live, the history has it.
    said.push({ direction: 'out', text: 'The hostel form is attached to it.', at: 3000 });
    const before = history.n;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until('the history to be asked for on returning', () => history.n > before);
    await until('the missed reply', async () => (await bubbles(page)).length === 3);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'them: Fees are on the way by WhatsApp.', 'them: The hostel form is attached to it.'], 'the conversation');
    await page.reload();
    await page.waitForSelector('.log .msg.in');
    equal((await bubbles(page)).length, 3, 'lines after a reload');
    equal(page.faults, [], 'page errors');
  });

  await check('stream: a reply the line brings a second time is shown once, and the line is reopened from the last reply heard', async () => {
    const page = await visitor(browser, base);
    // The history answers once, with one reply, and then hangs: after that only the page itself can tell a repeat.
    const history = await intercept(page, '/public/chat/history', json({ rows: [{ direction: 'in', text: QUESTION, at: 1000 }, { direction: 'out', text: 'Yes, it is.', at: 2000 }] }));
    const asked = [];
    await page.route((url) => url.pathname === '/public/chat/stream', (route) => {
      asked.push(route.request().headers()['last-event-id'] || '');
      if (asked.length === 1) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: ': connected\n\n' });
      if (asked.length === 2) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: `: connected\n\n${reply('Yes, it is.', 2000)}${reply('Rooms are shared by two.', 3000)}${reply('Rooms are shared by two.', 3000)}${reply('Rooms are shared by two.', 4000)}` });
      return route.continue();
    });
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: PHONE(15) });
    await page.click('#start .btn');
    await until('the history', async () => (await bubbles(page)).length === 2);
    history.how = never;
    await until('the replies from the second line', async () => (await bubbles(page)).length >= 4, 8000);
    await until('the line to be opened a third time', () => asked.length >= 3, 8000);
    equal(await bubbles(page), [`me: ${QUESTION}`, 'them: Yes, it is.', 'them: Rooms are shared by two.', 'them: Rooms are shared by two.'], 'the conversation (the same words at another time are a new reply)');
    equal(asked.slice(0, 3), ['', '', '4000'], 'the last reply heard, as each line was opened');
    equal(page.faults, [], 'page errors');
  });

  await check('history: an answer the page does not understand, or no such route, leaves the conversation as it is', async () => {
    const page = await visitor(browser, base);
    const history = await intercept(page, '/public/chat/history', json({ lines: [{ body: 'x' }] }));
    await page.goto(`${base}/chat.html`);
    await fill(page, { phone: PHONE(10) });
    await page.click('#start .btn');
    await until('the history to be asked for', () => history.n >= 1);
    history.how = hostErrorPage;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until('the history to be asked for again', () => history.n >= 2);
    history.how = null; // the server as it is
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await until('the history to be asked for a third time', () => history.n >= 3);
    await sleep(300);
    equal(await bubbles(page), [`me: ${QUESTION}`], 'the conversation');
    equal(page.faults, [], 'page errors');
  });

  // ── The server forgets the chat ────────────────────────────────────────────────────────────────────────────────
  await check('a send the server answers with "chat ended" opens the start form with the name, number and message filled in', async () => {
    const page = await chatting(browser, base, { phone: PHONE(11) });
    await intercept(page, '/public/chat/send', refusal(401, 'chat_ended'));
    await page.fill('#send input', 'Is there a scholarship test?');
    await page.press('#send input', 'Enter');
    await page.waitForSelector('#start .note');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(11), text: 'Is there a scholarship test?', consent: false }, 'the form');
    equal(await page.getAttribute('#start .note', 'role'), 'alert', 'role of the note');
    truthy((await page.innerText('#start .note')).startsWith('This chat was interrupted'), 'the note does not say what happened');
  });

  await check('a message still on its way when the server forgets the chat is put in the start form, which can be used at once', async () => {
    const page = await chatting(browser, base, { phone: PHONE(14) });
    const send = await intercept(page, '/public/chat/send', never);
    await page.fill('#send input', 'Is the library open on Sundays?');
    await page.press('#send input', 'Enter');
    await until('the request', () => send.n === 1);
    await intercept(page, '/public/chat/history', refusal(401, 'chat_ended'));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.waitForSelector('#start .note');
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(14), text: 'Is the library open on Sundays?', consent: false }, 'the form');
    equal(await page.innerText('#start .btn'), 'Start chat', 'the button');
    truthy(!(await page.isDisabled('#start .btn')), 'the button is switched off by the message that never went');
    equal(await words(page, '#state'), '', 'the "trying again" line');
  });

  await check('restart: a chat open across a server restart says it was interrupted, keeps what was typed, and starts again in one go', async () => {
    const page = await chatting(browser, base, { size: [390, 844], phone: PHONE(12) });
    await page.fill('#send input', 'Can I pay the fee in two parts?');
    await server.down();
    await page.waitForSelector('#link:not([hidden])', { timeout: 8000 });
    equal(await page.inputValue('#send input'), 'Can I pay the fee in two parts?', 'the message box while the server is away');
    await server.up(); // an empty data folder: the new instance has never heard of this chat
    await page.waitForSelector('#start .note', { timeout: 40000 });
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(12), text: 'Can I pay the fee in two parts?', consent: false }, 'the form');
    await layout(page);
    await shot(page, 'chat-interrupted-390');
    await page.check('input[name=consent]');
    await page.click('#start .btn');
    await page.waitForSelector('.log .msg.out');
    equal(await bubbles(page), ['me: Can I pay the fee in two parts?'], 'the new conversation');
    equal(page.faults, [], 'page errors');
  });

  await check('restart: with nothing typed, the question that got no reply is the one offered again', async () => {
    const page = await chatting(browser, base, { phone: PHONE(13) });
    await server.fresh();
    await page.waitForSelector('#start .note', { timeout: 40000 });
    equal(await fields(page), { name: 'Asha Menon', phone: PHONE(13), text: QUESTION, consent: false }, 'the form');
    await shot(page, 'chat-interrupted-1440');
  });

  // ── How it looks and reads ─────────────────────────────────────────────────────────────────────────────────────
  await check('layout: nothing overflows, every control is 44px tall and the keyboard focus can be seen, at 390 and 1440', async () => {
    for (const size of [[390, 844], [1440, 900]]) {
      const page = await visitor(browser, base, { size });
      await page.goto(`${base}/chat.html`);
      await page.waitForSelector('#start');
      await layout(page);
      await shot(page, `chat-start-${size[0]}`);
      const rings = [];
      for (let i = 0; i < 10; i++) {
        await page.keyboard.press('Tab');
        rings.push(await page.evaluate(() => { const el = document.activeElement; const s = getComputedStyle(el); return `${el.tagName.toLowerCase()}${el.name ? `[${el.name}]` : ''}: ${s.outlineStyle} ${s.outlineWidth}`; }));
      }
      truthy(rings.every((r) => /: solid [2-9]/.test(r)), `a focused control has no visible outline at ${size[0]}px: ${rings.join(', ')}`);
      const page2 = await chatting(browser, base, { size, phone: PHONE(100 + size[0]) });
      await layout(page2);
      equal(await page2.getAttribute('#log', 'role'), 'log', 'role of the conversation');
      await shot(page2, `chat-open-${size[0]}`);
    }
  });

  await check('layout: the chat box never covers the header or the page text, from a phone to a short laptop window', async () => {
    for (const size of [[390, 844], [768, 1024], [1024, 768], [1366, 625], [1440, 900]]) {
      const page = await visitor(browser, base, { size });
      await page.goto(`${base}/chat.html`);
      await page.waitForSelector('#start');
      const covered = () => page.evaluate(() => {
        const w = document.querySelector('#widget').getBoundingClientRect();
        return [...document.querySelectorAll('header b, header a, header button, main h1, main p')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && r.right > w.left && r.left < w.right && r.bottom > w.top && r.top < w.bottom; }).map((el) => el.textContent.slice(0, 30));
      });
      equal(await covered(), [], `covered by the chat box at ${size.join('x')}`);
      await page.click('#start .btn'); // every message showing: the box is at its tallest
      await fieldError(page, 'consent', 'Tick this box so we can reply to you.');
      equal(await covered(), [], `covered by the chat box with its messages showing at ${size.join('x')}`);
      truthy(await page.evaluate(() => { const b = document.querySelector('#start .btn'); b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el === b; }), `Start chat cannot be reached at ${size.join('x')}`);
      if (size[1] === 625) await shot(page, 'chat-start-laptop-1366');
    }
  });
});
