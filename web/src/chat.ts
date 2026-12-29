// The website chat widget. It runs on the public internet, outside the office perimeter, so it can do exactly two
// things: start an enquiry and exchange messages in its own conversation. It never receives student data.
import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import './ds.css';
import './chat.css';
import { DOWN, Refused, answer, call, errLine, esc, header, mark, nameOk, newKey, patiently, phoneOk, recall, remember, say, t, why, type Key } from './site';

type Line = { me: boolean; text: string; at?: number }; // `at` is the server's time for the line, where it gave one
// The message in the box. `sent` is the wording that last went out under `once`, when any did, and `had` is how many
// lines of the visitor's the conversation held when it first went out.
type Unsent = { text: string; once: string; sent?: string; had?: number };
const root = document.getElementById('widget')!;
const intro = document.querySelector('main')!;

// What this tab remembers, so that a redraw, a reload or a send that failed never costs the visitor a word. `chat` is
// the token of the open conversation and `chat-log` what was said in it. `chat-form` is the start form as it was last
// left; the name and number stay in it after the chat starts, to start again with if the chat is ever interrupted.
// `chat-typed` is the message in the box that has not gone yet. Each unsent thing carries its own `once` key, so
// sending it again, even after a reload, never makes a second copy.
let token = recall<string>('chat') || '';
let log: Line[] = recall<Line[]>('chat-log') || [];
const draft = { name: '', phone: '', text: '', consent: false, once: newKey(), ...recall<object>('chat-form') };
let typed: Unsent = recall<Unsent>('chat-typed') || { text: '', once: newKey() };

// What the widget is doing at this moment. A change of language redraws from this, so none of it lives in the page.
const now = {
  busy: false, // a start or a message is on its way, and its button is off until the answer is in
  retrying: false, // our side did not answer the last try, so it is being sent again
  problem: '' as Key | '', // why the last send did not go through, when no single field is the cause
  errors: {} as Record<string, Key | undefined>, // start form: what to say beside which field
  note: '' as Key | '', // start form: said once above the fields
  offline: false, // the live line has been down for a moment
};

const page = () => { intro.innerHTML = `<h1>${t('h1')}</h1><p>${t('intro')}</p><p><a class="btn" href="book.html">${t('navBook')}</a></p>`; };

/** Puts what `now` says on the form that is up, without redrawing it: whatever is typed stays where it is. */
function show(focus = false) {
  const start = root.querySelector<HTMLFormElement>('#start');
  const button = root.querySelector<HTMLButtonElement>('form .btn');
  if (!button) return;
  const unsent = now.problem === 'downForm' || now.problem === 'downSend';
  button.disabled = now.busy;
  button.textContent = t(now.busy ? 'sending' : unsent ? 'retry' : start ? 'start' : 'send');
  say(root, '#state', now.retrying ? 'retrying' : '');
  say(root, '#problem', now.problem);
  if (start) mark(start, now.errors, focus);
  else {
    root.querySelector<HTMLInputElement>('#send input')!.readOnly = now.busy;
    root.querySelector<HTMLElement>('#link')!.hidden = !now.offline;
  }
  // A button that was switched off while it had the cursor has lost it: give it back, so the next key still works.
  if (focus && document.activeElement === document.body) (start ? button : root.querySelector<HTMLElement>('#send input')!).focus();
}

function form() {
  root.innerHTML = `<h2>${t('navChat')}</h2>
    <form id="start" novalidate>
      ${now.note ? `<p class="note" role="alert">${t(now.note)}</p>` : ''}
      <div class="field"><label>${t('name')}<input name="name" required maxlength="60" autocomplete="name" aria-describedby="err-name" value="${esc(draft.name)}"></label>${errLine('name')}</div>
      <div class="field"><label>${t('phone')}<input name="phone" type="tel" required maxlength="20" inputmode="tel" autocomplete="tel" aria-describedby="err-phone" value="${esc(draft.phone)}"></label>${errLine('phone')}</div>
      <div class="field"><label>${t('question')}<textarea name="text" rows="3" required maxlength="1000" aria-describedby="err-text">${esc(draft.text)}</textarea></label>${errLine('text')}</div>
      <div class="field"><label class="check"><input type="checkbox" name="consent" required aria-describedby="err-consent"${draft.consent ? ' checked' : ''}><span>${t('consent')}</span></label>${errLine('consent')}</div>
      <p class="fine">${t('notice')}</p>
      <p class="state" id="state" role="status" hidden></p>
      <p class="err" id="problem" role="alert" hidden></p>
      <button class="btn primary"></button>
    </form>`;
  const f = root.querySelector<HTMLFormElement>('#start')!;
  const take = () => {
    const d = new FormData(f);
    Object.assign(draft, { name: String(d.get('name') || ''), phone: String(d.get('phone') || ''), text: String(d.get('text') || ''), consent: d.get('consent') === 'on' });
    remember('chat-form', draft);
  };
  f.oninput = (e) => {
    take();
    const name = (e.target as HTMLInputElement).name;
    if (now.errors[name]) { now.errors[name] = undefined; mark(f, now.errors); } // the visitor is putting it right
  };
  f.onsubmit = (e) => { e.preventDefault(); take(); start(); };
  show();
}

async function start() {
  if (now.busy) return; // one click, one enquiry
  now.problem = '';
  now.errors = {
    name: nameOk(draft.name) ? undefined : 'errName', phone: phoneOk(draft.phone) ? undefined : 'errPhone',
    // The server keeps a thousand characters. The box does not let more be typed, but a question carried over from an
    // interrupted chat can be longer: the visitor is asked to shorten it, so that no part is cut off unseen.
    text: !draft.text.trim() ? 'errQuestion' : draft.text.trim().length > 1000 ? 'errLongQuestion' : undefined,
    consent: draft.consent ? undefined : 'errConsent',
  };
  if (Object.values(now.errors).some(Boolean)) return show(true);
  const sent = { name: draft.name.trim(), phone: draft.phone.trim(), text: draft.text.trim(), consent: true, contactOk: true, once: draft.once };
  now.busy = true;
  show();
  let code = '';
  try {
    token = await patiently(async () => {
      const r = await call('POST', '/public/chat/start', sent);
      if (typeof r.token !== 'string' || !r.token) throw new Refused(DOWN);
      return r.token as string;
    }, () => { now.retrying = true; show(); });
  } catch (e) { code = why(e); }
  now.busy = now.retrying = false;
  if (token) {
    log = [{ me: true, text: sent.text }];
    Object.assign(draft, { text: '', consent: false, once: newKey() }); // the name and number stay, in case the chat is interrupted
    now.note = '';
    remember('chat', token);
    remember('chat-log', log);
    remember('chat-form', draft);
    chat();
    return listen();
  }
  if (code === 'bad_phone') now.errors = { phone: 'errPhone' };
  else if (code === 'consent_required') now.errors = { consent: 'errConsent' };
  else now.problem = code === DOWN ? 'downForm' : code === 'slow_down' ? 'errBusy' : code === 'bad_form' ? 'errForm' : 'errOurs';
  show(true);
}

function chat() {
  root.innerHTML = `<h2>${t('team')}</h2>
    <div class="log" id="log" role="log" aria-label="${t('team')}" tabindex="0"><p class="sub" id="hint">${t('wait')}</p></div>
    <p class="state" id="link" role="status" hidden>${t('reconnecting')}</p>
    <form id="send" novalidate><input name="text" placeholder="${t('write')}" autocomplete="off" maxlength="1000" aria-label="${t('write')}" aria-describedby="problem" value="${esc(typed.text)}"><button class="btn primary"></button></form>
    <p class="state" id="state" role="status" hidden></p>
    <p class="err" id="problem" role="alert" hidden></p>`;
  const f = root.querySelector<HTMLFormElement>('#send')!;
  f.oninput = () => {
    typed.text = (f.elements.namedItem('text') as HTMLInputElement).value;
    remember('chat-typed', typed);
    if (now.problem && !now.busy) { now.problem = ''; show(); }
  };
  f.onsubmit = (e) => { e.preventDefault(); send(); };
  paint();
  show();
}

/** Draws the conversation. Where it can, it adds to what is already on screen, so that a screen reader reads out the
 *  new line and not the whole chat again. */
function paint() {
  const box = root.querySelector<HTMLElement>('#log');
  if (!box) return;
  const hint = box.querySelector<HTMLElement>('#hint')!;
  let shown = [...box.querySelectorAll<HTMLElement>('.msg')];
  if (shown.length > log.length || shown.some((el, i) => el.textContent !== log[i]!.text || el.classList.contains('out') !== log[i]!.me)) {
    for (const el of shown) el.remove();
    shown = [];
  }
  for (const m of log.slice(shown.length)) {
    const el = document.createElement('div');
    el.className = `msg ${m.me ? 'out' : 'in'}`;
    const bubble = el.appendChild(document.createElement('div'));
    bubble.className = 'bubble';
    bubble.textContent = m.text;
    box.insertBefore(el, hint);
  }
  hint.hidden = log.some((m) => !m.me);
  box.scrollTop = box.scrollHeight;
}

let version = 0; // counts the lines added on this page, so an older answer from the server never replaces a newer screen
function add(line: Line) {
  log.push(line);
  version++;
  remember('chat-log', log);
  paint();
}

const own = () => log.filter((m) => m.me); // the visitor's lines, oldest first

function emptyBox() {
  typed = { text: '', once: newKey() };
  remember('chat-typed', null);
  const input = root.querySelector<HTMLInputElement>('#send input');
  if (input) input.value = '';
}

/** The line on screen that is the message in the box, when there is one. A try whose answer was lost may have reached
 *  the server, and the server's copy of the conversation, fetched since, then shows the message already: among the
 *  visitor's lines past those that were there when it first went out, it is the one in the same words, or else the
 *  first, which is how it looks when the server has masked a number in it. */
function shownAlready(text: string) {
  if (typed.sent !== text || typed.had === undefined) return undefined;
  const past = own().slice(typed.had);
  return past.find((m) => m.text === text) ?? past[0];
}

async function send() {
  const text = typed.text.trim();
  if (now.busy || !text) return; // one click, one message
  // A key belongs to the words it first went out with. When the answer to those never came, the server may hold them
  // all the same: the same words go again under the same key and add nothing. Changed words are another message and
  // get a key of their own, or the server would answer "done" for the old ones and never read these.
  let unsure = typed.sent !== undefined; // something went out before and was never answered: the server may hold it
  if (typed.sent !== text) {
    if (unsure) typed.once = newKey();
    Object.assign(typed, { sent: text, had: own().length });
    remember('chat-typed', typed);
  }
  const [mine, once] = [token, typed.once];
  const current = () => token === mine; // no longer true once the chat is found to be interrupted while this is on its way
  now.busy = true;
  now.problem = '';
  show();
  let code = '';
  try { await patiently(() => call('POST', '/public/chat/send', { token: mine, text, once }), () => { unsure = true; if (current()) { now.retrying = true; show(); } }); } catch (e) { code = why(e); }
  if (!current()) return; // the start form is up by now, with this message in it
  now.busy = now.retrying = false;
  if (code === 'chat_ended') return interrupted();
  if (code) now.problem = code === DOWN ? 'downSend' : code === 'slow_down' ? 'errBusyMsg' : code === 'too_long' ? 'errLong' : 'errOurs';
  else {
    // Only now, with the message accepted, does it leave the box. If the server's copy has shown it already, that line
    // is this message, in the words typed here, and it is not added a second time.
    const shown = shownAlready(text);
    emptyBox();
    if (shown) {
      shown.text = text;
      remember('chat-log', log);
      paint();
    } else add({ me: true, text });
    if (shown || unsure) sync(); // more than one try, or a copy fetched meanwhile: the server's copy settles what is on screen
  }
  show(true);
}

/** The server no longer knows this conversation: it was restarted, or the chat is a day old. Nothing the visitor is
 *  still waiting on is dropped: what they wrote since the last reply, and then the message in the box, become the
 *  question of a new chat, oldest first, and their name and number are already in the form. */
function interrupted() {
  if (!token) return;
  hangUp();
  lastId = '';
  const boxed = typed.text.trim();
  const shown = shownAlready(boxed); // then that line takes the words typed here, and they are not carried over twice
  if (shown) shown.text = boxed;
  const waiting = log.slice(log.map((m) => m.me).lastIndexOf(false) + 1).map((m) => m.text);
  if (boxed && !shown) waiting.push(boxed);
  draft.text = waiting.join('\n');
  token = '';
  log = [];
  typed = { text: '', once: newKey() };
  remember('chat', null);
  remember('chat-log', null);
  remember('chat-typed', null);
  remember('chat-form', draft);
  Object.assign(now, { busy: false, retrying: false, problem: '', errors: {}, note: 'interrupted', offline: false });
  form();
}

// ── Replies that came while the visitor was away ───────────────────────────────────────────────────────────────────
/** The conversation as the server has it, or null when that cannot be had just now. This is the one place that knows
 *  the history route: how it is asked and what it answers. It reads `{ rows: [{ direction, text, at }] }`, oldest
 *  first, where `in` is what the visitor wrote and `out` is a reply; any other answer leaves the screen as it is. */
async function history(): Promise<Line[] | null> {
  let body;
  try { body = await call('GET', `/public/chat/history?token=${encodeURIComponent(token)}`); } catch (e) {
    if (why(e) === 'chat_ended') throw e;
    return null;
  }
  const rows: unknown = body.rows;
  if (!Array.isArray(rows) || !rows.every((m) => m && typeof m.text === 'string' && (m.direction === 'in' || m.direction === 'out'))) return null;
  return rows.map((m) => ({ me: m.direction === 'in', text: m.text as string, ...(typeof m.at === 'number' ? { at: m.at as number } : {}) }));
}

/** Makes the server's copy the conversation on screen. The server says which lines there are and in what order. What
 *  the visitor wrote in this tab keeps the wording it has here: the server may hand their lines back with a number or
 *  an address masked, and it is their own words they should see, and send again if the chat is interrupted. Their
 *  lines are paired in order, each with the same words where the server has them and otherwise with the next line of
 *  theirs. A copy with fewer of their lines than the page holds is a later stretch of a very long conversation, where
 *  counting from the top would pair the wrong lines, so that one is taken as it is. */
function adopt(rows: Line[]) {
  const theirs = rows.filter((r) => r.me);
  const mine = own();
  let next = 0;
  if (mine.length <= theirs.length) for (const m of mine) {
    const same = theirs.findIndex((r, i) => i >= next && r.text === m.text);
    if (same >= 0) next = same;
    if (next < theirs.length) theirs[next++]!.text = m.text;
  }
  log = rows;
}

/** A message the page stopped trying to send may have reached the server all the same. When the server's copy holds
 *  it word for word, past the lines of the visitor's that were there when it first went out, it was sent: the page no
 *  longer says otherwise, and the box is emptied unless the visitor has changed what is in it since. A try that is
 *  still on its way settles this itself when it is answered. */
function arrived(rows: Line[]) {
  const { sent, had } = typed;
  if (now.busy || sent === undefined || !rows.filter((r) => r.me).slice(had).some((r) => r.text === sent)) return;
  if (typed.text.trim() === sent) emptyBox();
  else remember('chat-typed', typed = { text: typed.text, once: newKey() });
  now.problem = '';
  show();
}

let asking = false;
let askAgain = false;
/** Replaces the conversation on screen with the server's copy: on opening the chat, whenever the live line comes back,
 *  and when the visitor returns to the tab. Replacing rather than adding means a reply that also arrived live is not
 *  shown twice. An answer that was overtaken by a line added here is thrown away and asked for again. */
async function sync() {
  if (asking) { askAgain = true; return; }
  asking = true;
  do {
    askAgain = false;
    const [mine, was] = [token, version];
    if (!mine) break;
    let lines: Line[] | null;
    try { lines = await history(); } catch { if (token === mine) interrupted(); break; }
    if (token !== mine || (lines && version !== was)) askAgain = true;
    else if (lines) {
      arrived(lines);
      adopt(lines);
      remember('chat-log', log);
      paint();
    }
  } while (askAgain);
  asking = false;
}

// ── The live line. The page reads the stream itself instead of using EventSource, which cannot tell a server that has
// forgotten the chat from one that is slow to come back, and gives up for good on the first error page it is handed. ──
const OPEN_WITHIN_MS = 15_000;
const SILENT_MS = 60_000; // the server sends a keep-alive every 25 seconds, so a line this quiet is dead
const STALE_MS = 40_000;
const HELD_MS = 10_000; // a line that stayed up this long was a good one: after it drops, the pauses start over
let line = 0; // which line is the current one: a newer one, or the end of the chat, retires the older
let up = false;
let heard = 0; // when the line last brought anything, a keep-alive included
let cut = () => {}; // closes the line that is open or opening
let hurry = () => {}; // ends the pause before the next try
let late = 0;
let lastId = ''; // the id of the last frame heard, handed back when the line is opened again, as a browser's own reader does

/** Says "Reconnecting" once the line has been down for two seconds. A shorter blip is not worth a word. */
function linked(yes: boolean) {
  up = yes;
  if (yes) {
    clearTimeout(late);
    late = 0;
    if (now.offline) { now.offline = false; show(); }
  } else if (!late && !now.offline) late = window.setTimeout(() => { late = 0; now.offline = true; show(); }, 2_000);
}
function hangUp() {
  line++;
  cut();
  hurry();
  clearTimeout(late);
  late = 0;
  up = false;
}

function hear(block: string) {
  let event = '';
  let data = '';
  for (const l of block.split('\n')) {
    if (l.startsWith('event: ')) event = l.slice(7);
    else if (l.startsWith('data: ')) data += l.slice(6);
    else if (l.startsWith('id: ')) lastId = l.slice(4);
  }
  if (event !== 'reply') return;
  try {
    const { text, at } = JSON.parse(data);
    if (typeof text !== 'string') return;
    // A line that comes back after a drop may bring a reply the page already has. The same words at the same moment
    // are that reply again, not a new one.
    if (typeof at === 'number' && log.some((m) => !m.me && m.at === at && m.text === text)) return;
    add({ me: false, text, ...(typeof at === 'number' ? { at } : {}) });
  } catch { /* a frame that is not ours: nothing to show */ }
}

/** Opens the line and keeps it open: when it drops it is tried again after one second, then two, four and so on up to
 *  half a minute, until it is back or the server says the chat is gone. */
function listen() {
  hangUp();
  const mine = line;
  const current = () => mine === line;
  (async () => {
    let wait = 1_000;
    while (current()) {
      const ctl = new AbortController();
      cut = () => ctl.abort();
      let watchdog = window.setTimeout(cut, OPEN_WITHIN_MS);
      let opened = 0;
      try {
        const r = await fetch(`/public/chat/stream?token=${encodeURIComponent(token)}`, { signal: ctl.signal, headers: lastId ? { 'last-event-id': lastId } : {} });
        // A page that is not ours can come back with a 200 too (an edge's "just a moment", a hotel's sign-in): only a
        // stream is an open line.
        if (!r.ok || !r.body || !(r.headers.get('content-type') || '').includes('text/event-stream')) { await answer(r); throw new Refused(DOWN); }
        opened = Date.now();
        linked(true);
        sync();
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          clearTimeout(watchdog);
          watchdog = window.setTimeout(cut, SILENT_MS);
          heard = Date.now();
          buf += dec.decode(value, { stream: true });
          for (let i: number; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) hear(buf.slice(0, i));
        }
      } catch (e) {
        if (!current()) return;
        if (why(e) === 'chat_ended') return interrupted();
        if (why(e) !== DOWN) sync(); // the server answers but has no line to spare: fetch what was said instead
      } finally {
        clearTimeout(watchdog);
        ctl.abort();
      }
      if (!current()) return;
      linked(false);
      // A line that opens and closes at once is no better than one that is refused, so it does not shorten the pause.
      if (opened && Date.now() - opened > HELD_MS) wait = 1_000;
      // The pause varies a little, so that a room full of visitors does not come back in the same instant after a restart.
      await new Promise<void>((done) => {
        const timer = window.setTimeout(done, wait * (0.75 + Math.random() / 2));
        hurry = () => { clearTimeout(timer); wait = 500; done(); };
      });
      hurry = () => {};
      wait = Math.min(wait * 2, 30_000);
    }
  })();
}

/** The tab is in front again, or the connection is back: do not sit out a pause, replace a line that went quiet while
 *  the phone slept, and fetch whatever was said in the meantime. A line that opens fetches it by itself. */
function wake() {
  if (!token || document.visibilityState !== 'visible') return;
  if (!up) hurry();
  else if (Date.now() - heard > STALE_MS) listen();
  else sync();
}
document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);
window.addEventListener('pageshow', (e) => { if (e.persisted) wake(); });

const render = () => { page(); if (token) chat(); else form(); };
header('chat', render);
render();
if (token) listen();
