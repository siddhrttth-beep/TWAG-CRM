const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('');
export const dayStart = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const clock = (t: number) => new Date(t).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toUpperCase();
export const shortDate = (t: number) => new Date(t).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
export const longDate = (t: number) => new Date(t).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });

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
  if (diff < 7) return { text: `Due ${new Date(t).toLocaleDateString('en-IN', { weekday: 'short' })}`, tone: '' };
  return { text: `Due ${new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`, tone: '' };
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
export const dateShort = (t: number) => new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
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
export const toLocalInput = (t: number) => { const d = new Date(t); const p = (n: number) => String(n).padStart(2, '0'); return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, time: `${p(d.getHours())}:${p(d.getMinutes())}` }; };
export const fromLocalInput = (date: string, time: string) => new Date(`${date}T${time}:00`).getTime();

/** The greeting on each role's first screen: the time of day and a first name. */
export const greeting = (name: string, t = Date.now()) => { const h = new Date(t).getHours(); return `Good ${h < 12 ? 'morning' : h < 17 ? 'afternoon' : 'evening'}, ${name.trim().split(/\s+/)[0]}`; };
