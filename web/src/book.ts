// The public booking page. A visitor picks how to meet, a day and a free half-hour, and leaves a name and number.
// The server offers times only: no counsellor and no other visitor is ever named here.
import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import './ds.css';
import './chat.css';
import { DOWN, Refused, call, errLine, esc, header, locale, mark, nameOk, newKey, patiently, phoneOk, recall, remember, say, t, why, type Key } from './site';

type Options = { courses: string[]; colleges: string[]; days: { day: number; slots: number[] }[]; zone?: string };
type Kind = 'call' | 'video' | 'visit';
const root = document.getElementById('book')!;
const KINDS: Kind[] = ['call', 'video', 'visit'];
const CHOICES = ['kind', 'day', 'slot'] as const; // the three rows of buttons, by the data attribute their buttons carry
const state = {
  kind: 'call', day: 0, slot: 0, name: '', phone: '', course: '', college: '', consent: false,
  once: newKey(), // the key of the booking being made: a second click, or a retry after a lost answer, books nothing new
  ...recall<object>('book-form'), // the form as it was last left in this tab, so a reload does not empty it
  busy: false, // the booking is on its way, and the button is off until the answer is in
  retrying: false, // our side did not answer the last try, so it is being sent again
  problem: '' as Key | '', // why the booking did not go through, when no single field is the cause
  errors: {} as Record<string, Key | undefined>, // what to say beside which field
  loading: 'loading' as Key, // what to say while there are no times to show
  done: null as null | { kind: Kind; startAt: number },
};
let options: Options | null = null;

// Days and times are the office's, wherever the visitor is: a morning slot reads as morning in any country. The office
// is in India unless the server names another zone with the times. The page holds the zone itself, the way lib/fmt.ts
// does for the staff app. That file's own formatters print English only, which the Hindi page cannot use, and importing
// it here would make the build split it out of the staff app's one script.
let ZONE = 'Asia/Kolkata';
const zone = () => ZONE;
function setZone(z?: string) {
  if (!z || z === ZONE) return;
  try { new Intl.DateTimeFormat('en-IN', { timeZone: z }); } catch { return; } // a name this browser does not know: keep what we have
  ZONE = z;
}
const when = (ts: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale(), { timeZone: zone(), ...o }).format(ts);
const dayText = (d: number) => when(d, { weekday: 'short', day: 'numeric', month: 'short' });
const timeText = (ts: number) => when(ts, { hour: 'numeric', minute: '2-digit' });
/** Which clock the times are on, in words. The office is in India unless the server names another zone. */
const zoneNote = () => {
  if (/^Asia\/(Kolkata|Calcutta)$/.test(zone())) return t('zoneIndia');
  const name = new Intl.DateTimeFormat(locale(), { timeZone: zone(), timeZoneName: 'longGeneric' }).formatToParts().find((p) => p.type === 'timeZoneName')?.value;
  return t('zoneOther').replace('{zone}', esc(name || zone()));
};
const select = (name: string, label: string, list: string[], value: string) =>
  `<label>${label}<select name="${name}"><option value="">${t('undecided')}</option>${list.map((c) => `<option${c === value ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label>`;

/** Remembers the form for this tab, so a reload does not empty it. */
function save() {
  const { kind, day, slot, name, phone, course, college, consent, once } = state;
  remember('book-form', { kind, day, slot, name, phone, course, college, consent, once });
}
/** Takes what is typed in the form into `state`. Every redraw of the form starts from here. */
function keep() {
  const f = root.querySelector('form');
  if (f) {
    const d = new FormData(f);
    Object.assign(state, { name: String(d.get('name') || ''), phone: String(d.get('phone') || ''), course: String(d.get('course') || ''), college: String(d.get('college') || ''), consent: d.get('consent') === 'on' });
  }
  save();
}

/** Redraws the page around the visitor: what they typed is kept, and the cursor goes back to where it was. */
function redraw() {
  keep();
  const el = document.activeElement as HTMLInputElement | null;
  const held = el && root.contains(el) ? el : null;
  const chip = CHOICES.find((a) => held?.dataset[a]);
  const find = held?.name ? `[name="${held.name}"]` : chip ? `[data-${chip}="${held!.dataset[chip]}"]` : '';
  const [from, to] = held?.name ? [held.selectionStart, held.selectionEnd] : [];
  draw();
  const back = find ? root.querySelector<HTMLInputElement>(find) : null;
  if (!back) return;
  back.focus();
  if (typeof from === 'number') back.setSelectionRange(from, to ?? from); // a box to type in: the caret too
}

/** Puts what `state` says about the booking on the form, without redrawing it: whatever is typed stays where it is. */
function show(focus = false) {
  const form = root.querySelector('form');
  if (!form) return;
  const button = form.querySelector<HTMLButtonElement>('.btn.primary')!;
  button.disabled = state.busy;
  button.textContent = t(state.busy ? 'booking' : state.problem === 'downForm' ? 'retry' : 'book');
  say(form, '#state', state.retrying ? 'retrying' : '');
  say(form, '#problem', state.problem);
  mark(form, state.errors, focus);
  // A button that was switched off while it had the cursor has lost it: give it back, so the next key still works.
  if (focus && document.activeElement === document.body) button.focus();
}

function draw() {
  if (state.done) {
    const k = state.done.kind;
    root.innerHTML = `<div class="booked"><span class="tick on" aria-hidden="true"></span><h1 tabindex="-1">${t('doneH')}</h1>
      <p class="when">${t(k)} · ${dayText(state.done.startAt)} · ${timeText(state.done.startAt)}</p>
      <p class="fine">${zoneNote()}</p>
      <p>${t(k === 'call' ? 'doneCall' : k === 'video' ? 'doneVideo' : 'doneVisit')}</p>
      <button class="btn" id="again">${t('again')}</button></div>`;
    (root.querySelector('#again') as HTMLButtonElement).onclick = () => {
      state.done = null;
      draw();
      root.querySelector<HTMLElement>('[data-kind]')?.focus(); // the button that was pressed is gone: the cursor goes to the first choice
      load();
    };
    return;
  }
  const head = `<h1>${t('bookTitle')}</h1><p class="lead">${t('bookLead')}</p>`;
  if (!options) {
    // Not "no free times": the times are not known yet, or could not be fetched, and the page says which.
    const failed = state.loading !== 'loading' && state.loading !== 'retrying';
    root.innerHTML = `${head}<p class="${failed ? 'err' : 'state'}" role="${failed ? 'alert' : 'status'}">${t(state.loading)}</p>${failed ? `<div><button class="btn" id="retry">${t('retry')}</button></div>` : ''}`;
    const retry = root.querySelector<HTMLButtonElement>('#retry');
    if (retry) retry.onclick = () => { load(); };
    return;
  }
  const days = options.days;
  if (!days.some((d) => d.day === state.day)) state.day = days[0]?.day || 0;
  const slots = days.find((d) => d.day === state.day)?.slots || [];
  if (!slots.includes(state.slot)) state.slot = 0;
  root.innerHTML = `${head}
    ${days.length === 0 ? `<p class="sub">${t('noTimes')}</p>` : `<form novalidate>
      <fieldset><legend>${t('how')}</legend><div class="chips">${KINDS.map((k) => `<button type="button" class="chip" data-kind="${k}" aria-pressed="${state.kind === k}">${t(k)}</button>`).join('')}</div></fieldset>
      <fieldset><legend>${t('day')}</legend><div class="chips">${days.map((d) => `<button type="button" class="chip" data-day="${d.day}" aria-pressed="${state.day === d.day}">${dayText(d.day)}</button>`).join('')}</div></fieldset>
      <fieldset aria-describedby="err-slot"><legend>${t('time')}</legend><p class="fine">${zoneNote()}</p><div class="chips slots">${slots.map((s) => `<button type="button" class="chip num" data-slot="${s}" aria-pressed="${state.slot === s}">${timeText(s)}</button>`).join('')}</div>${errLine('slot')}</fieldset>
      <div class="pair">
        <div class="field"><label>${t('name')}<input name="name" required maxlength="60" autocomplete="name" aria-describedby="err-name" value="${esc(state.name)}"></label>${errLine('name')}</div>
        <div class="field"><label>${t('phone')}<input name="phone" type="tel" required maxlength="20" inputmode="tel" autocomplete="tel" aria-describedby="err-phone" value="${esc(state.phone)}"></label>${errLine('phone')}</div>
      </div>
      <div class="pair">${select('course', t('course'), options.courses, state.course)}${select('college', t('collegeOf'), options.colleges, state.college)}</div>
      <div class="field"><label class="check"><input type="checkbox" name="consent" required aria-describedby="err-consent"${state.consent ? ' checked' : ''}><span>${t('consent')}</span></label>${errLine('consent')}</div>
      <p class="fine">${t('notice')}</p>
      <p class="state" id="state" role="status" hidden></p>
      <p class="err" id="problem" role="alert" hidden></p>
      <div><button class="btn primary"></button></div>
    </form>`}`;
  for (const attr of CHOICES) root.querySelectorAll<HTMLButtonElement>(`[data-${attr}]`).forEach((b) => (b.onclick = () => {
    keep();
    if (attr === 'kind') state.kind = b.dataset.kind!; else state[attr] = Number(b.dataset[attr]);
    state.problem = '';
    if (attr === 'slot') state.errors.slot = undefined;
    save();
    draw();
    root.querySelector<HTMLElement>(`[data-${attr}="${b.dataset[attr]}"]`)?.focus(); // the redraw replaced the button that was pressed
  }));
  const form = root.querySelector('form');
  if (!form) return;
  form.oninput = (e) => {
    keep();
    const name = (e.target as HTMLInputElement).name;
    if (state.errors[name]) { state.errors[name] = undefined; mark(form, state.errors); } // the visitor is putting it right
  };
  form.onsubmit = (e) => { e.preventDefault(); book(); };
  show();
}

async function book() {
  if (state.busy) return; // one click, one booking
  keep();
  state.problem = '';
  state.errors = {
    slot: state.slot ? undefined : 'errSlot', name: nameOk(state.name) ? undefined : 'errName',
    phone: phoneOk(state.phone) ? undefined : 'errPhone', consent: state.consent ? undefined : 'errConsent',
  };
  if (Object.values(state.errors).some(Boolean)) return show(true);
  const sent = { name: state.name.trim(), phone: state.phone.trim(), course: state.course, college: state.college, kind: state.kind, startAt: state.slot, consent: true, once: state.once };
  state.busy = true;
  show();
  let code = '';
  try {
    state.done = await patiently(async () => {
      const r = await call('POST', '/public/book', sent);
      if (!KINDS.includes(r.kind) || typeof r.startAt !== 'number') throw new Refused(DOWN);
      return { kind: r.kind as Kind, startAt: r.startAt as number };
    }, () => { state.retrying = true; show(); });
  } catch (e) { code = why(e); }
  state.busy = state.retrying = false;
  if (state.done) {
    Object.assign(state, { slot: 0, name: '', phone: '', consent: false, once: newKey() }); // the next booking is a new one
    save();
    draw();
    return root.querySelector<HTMLElement>('.booked h1')?.focus(); // so a screen reader says that it worked
  }
  if (code === 'slot_taken' || code === 'bad_time') {
    state.errors = { slot: 'taken' };
    show(true); // said at once, with the button back: fetching the times again can take a while when our side is slow
    await load(); // the list on screen is out of date: fetch it again and keep everything else
    return show(document.activeElement === document.body); // the cursor is put back only if the new list lost it
  }
  if (code === 'bad_phone') state.errors = { phone: 'errPhone' };
  else if (code === 'consent_required') state.errors = { consent: 'errConsent' };
  else state.problem = code === DOWN ? 'downForm' : code === 'slow_down' ? 'errBusyBook' : code === 'bad_form' ? 'errForm' : 'errOurs';
  show(true);
}

let loading: Promise<void> | null = null;
/** Fetches the free times. While there are none to show the page says that it is loading, then that it is trying
 *  again, and at last that it could not, with a button: it never passes a server that is down off as a full diary. */
function load() {
  loading ||= (async () => {
    const held = document.activeElement?.id === 'retry'; // Try again has the cursor, and is about to be drawn over
    if (!options) { state.loading = 'loading'; draw(); }
    try {
      options = await patiently(async () => {
        const o = await call('GET', '/public/book/options');
        if (![o.courses, o.colleges, o.days].every(Array.isArray)) throw new Refused(DOWN);
        return o as Options;
      }, () => { if (!options) { state.loading = 'retrying'; draw(); } });
      setZone(options.zone);
    } catch (e) {
      // With an earlier list on screen there is still something to pick from, so it stays. Without one, say why.
      state.loading = why(e) === 'slow_down' ? 'errBusyLoad' : 'downLoad';
    }
    loading = null;
    redraw();
    // A keyboard or screen-reader user keeps their place: on Try again if the times still could not be had, on the
    // first choice if they came. If the cursor has since been moved somewhere else, it is left there.
    if (held && document.activeElement === document.body) root.querySelector<HTMLElement>('#retry, [data-kind]')?.focus();
  })();
  return loading;
}
/** The tab is in front again, or the connection is back: if the times could not be fetched before, fetch them now. */
const again = () => { if (!options && !loading && document.visibilityState === 'visible') load(); };
document.addEventListener('visibilitychange', again);
window.addEventListener('online', again);

header('book', redraw);
load();
