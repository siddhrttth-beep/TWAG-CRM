const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

// Every date and time on screen is office time, wherever the browser happens to be. The server names the zone when the
// app starts; until then India time is assumed, which is where the office is.
let ZONE = 'Asia/Kolkata';
let wall: Intl.DateTimeFormat | null = null;
export const zone = () => ZONE;
export function setZone(z?: string | null) {
  if (!z || z === ZONE) return;
  try { new Intl.DateTimeFormat('en-IN', { timeZone: z }); } catch { return; } // a name this browser does not know: keep what we have
  ZONE = z;
  wall = null;
}
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** The calendar date and clock time at the office for an instant. Months run 1 to 12; weekday 0 is Sunday. */
export function parts(t: number) {
  wall ||= new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
  const p: Record<string, string> = {};
  for (const x of wall.formatToParts(t)) p[x.type] = x.value;
  return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour! % 24, minute: +p.minute!, weekday: WEEKDAYS.indexOf(p.weekday!) };
}
/** The instant at which the office clock shows this date and time. A day or hour past its range rolls over, as in Date. */
export function at(year: number, month: number, day: number, hour = 0, minute = 0): number {
  const want = Date.UTC(year, month - 1, day, hour, minute);
  let t = want;
  // Two rounds settle any zone, including the hours around a clock change; the third costs nothing and confirms it.
  for (let i = 0; i < 3; i++) { const p = parts(t); t += want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute); }
  return t;
}
/** The same office clock time, `n` days later (or earlier). */
export const addDays = (t: number, n: number) => { const p = parts(t); return at(p.year, p.month, p.day + n, p.hour, p.minute); };
const fmt = (t: number, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-IN', { timeZone: ZONE, ...o }).format(t);

/** The first whole character of a text: one emoji, flag or accented letter, never half of one. */
const firstChar = (s: string) => {
  if (typeof Intl.Segmenter === 'function') for (const g of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)) return g.segment;
  return Array.from(s)[0] ?? '';
};
/** Up to two initials, from the words that start with a letter ("🌟 Asha Rao" is AR). A name with no such
 *  word, all emoji or digits, shows its first character whole. */
export const initials = (name: string) => {
  const words = name.split(/\s+/).filter((w) => /^\p{L}/u.test(w));
  return words.length ? words.slice(0, 2).map((w) => firstChar(w).toUpperCase()).join('') : firstChar(name.trim());
};
export const dayStart = (t = Date.now()) => { const p = parts(t); return at(p.year, p.month, p.day); };
export const clock = (t: number) => fmt(t, { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
export const shortDate = (t: number) => fmt(t, { weekday: 'short', day: 'numeric', month: 'short' });
export const longDate = (t: number) => fmt(t, { weekday: 'long', day: 'numeric', month: 'long' });
export const weekday = (t: number) => fmt(t, { weekday: 'short' });

/** "12 min", "1 h 10 min", "3 d": how long ago, without the word "ago". */
export function ago(t: number | null | undefined, now = Date.now()) {
  if (!t) return '–';
  const ms = Math.max(0, now - t);
  if (ms < MIN) return 'Just now';
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min`;
  if (ms < DAY) { const h = Math.floor(ms / HOUR), m = Math.floor((ms % HOUR) / MIN); return h < 3 && m ? `${h} h ${String(m).padStart(2, '0')} min` : `${h} h`; }
  return `${Math.floor(ms / DAY)} d`;
}
/** A length of time: "14 min", "2 h 05 min". */
export const span = (ms: number | null | undefined) => (ms == null ? '–' : ms < MIN ? 'Under 1 min' : ago(1, ms + 1));

export function dayLabel(t: number, now = Date.now()) {
  const diff = Math.round((dayStart(t) - dayStart(now)) / DAY);
  if (diff === 0) return 'Today';
  if (diff === -1) return 'Yesterday';
  if (diff === 1) return 'Tomorrow';
  return shortDate(t);
}

export type Tone = '' | 'soon' | 'late' | 'ok' | 'quiet';
/** How a next step reads in a list: what is due and how urgent it is. */
export function due(t: number | null | undefined, now = Date.now()): { text: string; tone: Tone } {
  if (!t) return { text: 'No next step', tone: 'late' };
  const diff = Math.round((dayStart(t) - dayStart(now)) / DAY);
  if (diff < 0) return { text: `Overdue ${-diff} day${diff === -1 ? '' : 's'}`, tone: 'late' };
  if (diff === 0) return t < now ? { text: `Overdue since ${clock(t)}`, tone: 'late' } : { text: `Due ${clock(t)}`, tone: t - now < HOUR ? 'soon' : '' };
  if (diff === 1) return { text: `Due tomorrow`, tone: '' };
  if (diff < 7) return { text: `Due ${weekday(t)}`, tone: '' };
  return { text: `Due ${dateShort(t)}`, tone: '' };
}
export const waitTone = (since: number, now = Date.now()): Tone => (now - since > 2 * HOUR ? 'late' : now - since > HOUR ? 'soon' : '');

/** Channels the manager has added in Setup, with the built-in ones. Filled when the signed-in user loads. */
export const EXTRA_CHANNELS: { id: string; label: string }[] = [];
export function setExtraChannels(list: { id: string; label: string }[] = []) { EXTRA_CHANNELS.splice(0, EXTRA_CHANNELS.length, ...list); for (const c of list) CHANNEL[c.id] = c.label; }
export const CHANNEL: Record<string, string> = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email', call: 'Call', chat: 'Web chat', video: 'Video', walkin: 'Walk-in', note: 'Note' };
export const KIND: Record<string, string> = { call: 'Call', video: 'Video session', visit: 'Campus visit' };
export const ROLE: Record<string, string> = { counsellor: 'Counsellor', lead: 'Team lead', manager: 'Manager' };
/** Rupees the way they are written in India: ₹1,80,000. The short form is for figures: ₹18.4 L, ₹1.2 Cr. */
export const rupees = (n: number | null | undefined) => (n == null ? '–' : `₹${Math.round(n).toLocaleString('en-IN')}`);
export const rupeesShort = (n: number) => (n >= 10_000_000 ? `₹${(n / 10_000_000).toFixed(n >= 100_000_000 ? 0 : 1)} Cr` : n >= 100_000 ? `₹${(n / 100_000).toFixed(n >= 10_000_000 ? 0 : 1)} L` : rupees(n));
export const STAGES = ['New', 'Contacted', 'Counselled', 'Applied', 'Offer', 'Enrolled'];
export const dateShort = (t: number) => fmt(t, { day: 'numeric', month: 'short' });
/** Where an enquiry came from, as a channel, for the icon. */
export const sourceChannel = (source?: string | null) => {
  const s = (source || '').toLowerCase();
  if (s.includes('whatsapp')) return 'whatsapp';
  if (s.includes('chat')) return 'chat';
  if (s.includes('email')) return 'email';
  if (s.includes('sms')) return 'sms';
  if (s.includes('walk')) return 'walkin';
  if (s.includes('video')) return 'video';
  if (s.includes('call') || s.includes('phone')) return 'call';
  return 'form';
};
/** A date and a time for <input type="date"> and <input type="time">, in office time, and back again. */
export const toLocalInput = (t: number) => { const d = parts(t); const p = (n: number) => String(n).padStart(2, '0'); return { date: `${d.year}-${p(d.month)}-${p(d.day)}`, time: `${p(d.hour)}:${p(d.minute)}` }; };
export const fromLocalInput = (date: string, time: string) => { const [y, m, d] = date.split('-').map(Number); const [h, min] = time.split(':').map(Number); return at(y!, m!, d!, h, min); };

/** The greeting on each role's first screen: the time of day and a first name. */
export const greeting = (name: string, t = Date.now()) => { const h = parts(t).hour; return `Good ${h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'}, ${name.trim().split(/\s+/)[0]}`; };
