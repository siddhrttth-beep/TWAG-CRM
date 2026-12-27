// The public booking page. A visitor picks how to meet, a day and a free half-hour, and leaves a name and number.
// The server offers times only: no counsellor and no other visitor is ever named here.
import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import './ds.css';
import './chat.css';
import { esc, header, locale, post, t, type Key } from './site';

type Options = { courses: string[]; colleges: string[]; days: { day: number; slots: number[] }[] };
const root = document.getElementById('book')!;
const KINDS: [string, Key][] = [['call', 'call'], ['video', 'video'], ['visit', 'visit']];
const state = { kind: 'call', day: 0, slot: 0, name: '', phone: '', course: '', college: '', consent: false, error: '', done: null as null | { kind: string; startAt: number } };
let options: Options | null = null;

const dayText = (d: number) => new Date(d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' });
const timeText = (ts: number) => new Date(ts).toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
const select = (name: string, label: string, list: string[], value: string) =>
  `<label>${label}<select name="${name}"><option value="">${t('undecided')}</option>${list.map((c) => `<option${c === value ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select></label>`;

function keep() {
  const f = root.querySelector('form');
  if (!f) return;
  const d = new FormData(f);
  Object.assign(state, { name: String(d.get('name') || ''), phone: String(d.get('phone') || ''), course: String(d.get('course') || ''), college: String(d.get('college') || ''), consent: d.get('consent') === 'on' });
}

function draw() {
  if (state.done) {
    const k = state.done.kind as 'call' | 'video' | 'visit';
    root.innerHTML = `<div class="booked"><span class="tick on" aria-hidden="true"></span><h1>${t('doneH')}</h1>
      <p class="when">${t(k)} · ${dayText(state.done.startAt)} · ${timeText(state.done.startAt)}</p>
      <p>${t(k === 'call' ? 'doneCall' : k === 'video' ? 'doneVideo' : 'doneVisit')}</p>
      <button class="btn" id="again">${t('again')}</button></div>`;
    (root.querySelector('#again') as HTMLButtonElement).onclick = () => { state.done = null; state.slot = 0; load(); };
    return;
  }
  if (!options) { root.innerHTML = ''; return; }
  const days = options.days;
  if (!days.some((d) => d.day === state.day)) state.day = days[0]?.day || 0;
  const slots = days.find((d) => d.day === state.day)?.slots || [];
  if (!slots.includes(state.slot)) state.slot = 0;
  root.innerHTML = `<h1>${t('bookTitle')}</h1><p class="lead">${t('bookLead')}</p>
    ${days.length === 0 ? `<p class="sub">${t('noTimes')}</p>` : `<form>
      <fieldset><legend>${t('how')}</legend><div class="chips">${KINDS.map(([k, key]) => `<button type="button" class="chip" data-kind="${k}" aria-pressed="${state.kind === k}">${t(key)}</button>`).join('')}</div></fieldset>
      <fieldset><legend>${t('day')}</legend><div class="chips">${days.map((d) => `<button type="button" class="chip" data-day="${d.day}" aria-pressed="${state.day === d.day}">${dayText(d.day)}</button>`).join('')}</div></fieldset>
      <fieldset><legend>${t('time')}</legend><div class="chips slots">${slots.map((s) => `<button type="button" class="chip num" data-slot="${s}" aria-pressed="${state.slot === s}">${timeText(s)}</button>`).join('')}</div></fieldset>
      <div class="pair"><label>${t('name')}<input name="name" required minlength="2" maxlength="60" autocomplete="name" value="${esc(state.name)}"></label>
        <label>${t('phone')}<input name="phone" required inputmode="numeric" pattern="[0-9 +\\-]{10,15}" autocomplete="tel" value="${esc(state.phone)}"></label></div>
      <div class="pair">${select('course', t('course'), options.courses, state.course)}${select('college', t('collegeOf'), options.colleges, state.college)}</div>
      <label class="check"><input type="checkbox" name="consent" required${state.consent ? ' checked' : ''}><span>${t('consent')}</span></label>
      <p class="fine">${t('notice')}</p>
      ${state.error ? `<p class="err" role="alert">${esc(state.error)}</p>` : ''}
      <div><button class="btn primary"${state.slot ? '' : ' disabled'}>${t('book')}</button></div>
    </form>`}`;
  const pick = (attr: 'kind' | 'day' | 'slot') => root.querySelectorAll<HTMLButtonElement>(`[data-${attr}]`).forEach((b) => (b.onclick = () => {
    keep();
    if (attr === 'kind') state.kind = b.dataset.kind!; else state[attr] = Number(b.dataset[attr]);
    state.error = '';
    draw();
  }));
  pick('kind'); pick('day'); pick('slot');
  const form = root.querySelector('form');
  if (form) form.onsubmit = async (e) => {
    e.preventDefault();
    keep();
    try {
      state.done = await post('/public/book', { name: state.name, phone: state.phone, course: state.course, college: state.college, kind: state.kind, startAt: state.slot, consent: state.consent });
      Object.assign(state, { name: '', phone: '', consent: false, error: '' });
      draw();
    } catch (err) {
      state.error = (err as Error).message === 'slot_taken' ? t('taken') : t('errForm');
      if ((err as Error).message === 'slot_taken') return load();
      draw();
    }
  };
}

async function load() {
  options = await fetch('/public/book/options').then((r) => (r.ok ? r.json() : { courses: [], colleges: [], days: [] }), () => ({ courses: [], colleges: [], days: [] }));
  draw();
}
header('book', () => { keep(); draw(); });
load();
