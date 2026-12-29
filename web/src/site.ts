// Shared by the two public pages (web chat and booking). They face the internet, outside the office perimeter,
// so they can only add an enquiry: nothing here ever reads a student record.
export type Lang = 'en' | 'hi';
const STRINGS = {
  college: ['Demo College', 'डेमो कॉलेज'],
  tagline: ['A sample college website for the EduCRM demo', 'EduCRM डेमो के लिए एक नमूना कॉलेज वेबसाइट'],
  navChat: ['Ask admissions', 'प्रवेश से पूछें'],
  navBook: ['Book a session', 'समय बुक करें'],
  h1: ['Admissions 2027 are open', 'प्रवेश 2027 खुले हैं'],
  intro: ['Undergraduate and postgraduate programmes in business, technology, design and nursing. Ask the admissions team a question and a counsellor will reply here.',
    'व्यवसाय, तकनीक, डिज़ाइन और नर्सिंग में स्नातक और स्नातकोत्तर कार्यक्रम। प्रवेश टीम से सवाल पूछें, काउंसलर यहीं जवाब देंगे।'],
  name: ['Your name', 'आपका नाम'],
  phone: ['Mobile number', 'मोबाइल नंबर'],
  question: ['Your question', 'आपका सवाल'],
  consent: ['I agree that Demo College may contact me about admissions by phone call, WhatsApp and SMS. I am 18 or older, or my parent or guardian agrees.',
    'मैं सहमत हूँ कि डेमो कॉलेज प्रवेश के बारे में मुझसे फ़ोन कॉल, व्हाट्सऐप और एसएमएस से संपर्क कर सकता है। मेरी उम्र 18 वर्ष या अधिक है, या मेरे माता-पिता या अभिभावक सहमत हैं।'],
  notice: ['We use your name and number only to answer this enquiry. You can ask us to stop, or to delete them, at any time.',
    'हम आपके नाम और नंबर का उपयोग केवल इस पूछताछ का जवाब देने के लिए करते हैं। आप कभी भी हमें रोकने या इन्हें हटाने के लिए कह सकते हैं।'],
  start: ['Start chat', 'चैट शुरू करें'],
  errForm: ['Check your name and a 10-digit mobile number, then try again.', 'अपना नाम और 10 अंकों का मोबाइल नंबर जाँचें, फिर दोबारा कोशिश करें।'],
  errBusy: ['Too many chats were started just now. Please try again in a few minutes.', 'अभी बहुत सारी चैट शुरू हुई हैं। कृपया कुछ मिनट बाद फिर कोशिश करें।'],
  errName: ['Enter your full name.', 'अपना पूरा नाम लिखें।'],
  errPhone: ['Enter a 10-digit mobile number.', '10 अंकों का मोबाइल नंबर लिखें।'],
  errQuestion: ['Write your question.', 'अपना सवाल लिखें।'],
  errConsent: ['Tick this box so we can reply to you.', 'यह बॉक्स चुनें, ताकि हम आपको जवाब दे सकें।'],
  errSlot: ['Pick a time.', 'एक समय चुनें।'],
  errLong: ['That message is too long. Shorten it and try again.', 'यह संदेश बहुत लंबा है। इसे छोटा करके फिर कोशिश करें।'],
  errLongQuestion: ['Your question is too long to send in one go. Shorten it and try again.', 'आपका सवाल एक बार में भेजने के लिए बहुत लंबा है। इसे छोटा करके फिर कोशिश करें।'],
  errOurs: ['Something went wrong on our side. Please try again.', 'हमारी ओर से कुछ गड़बड़ी हुई। कृपया फिर कोशिश करें।'],
  errBusyMsg: ['Not sent. Too many messages were sent in a short time. Try again in a minute.', 'भेजा नहीं गया। कम समय में बहुत सारे संदेश भेजे गए। एक मिनट बाद फिर कोशिश करें।'],
  errBusyBook: ['Too many bookings were made from this connection just now. Please try again in a few minutes.', 'इस कनेक्शन से अभी बहुत सारी बुकिंग हुई हैं। कृपया कुछ मिनट बाद फिर कोशिश करें।'],
  errBusyLoad: ['A lot of people are looking at this page just now. Please try again in a few minutes.', 'अभी बहुत लोग यह पेज देख रहे हैं। कृपया कुछ मिनट बाद फिर कोशिश करें।'],
  sending: ['Sending…', 'भेजा जा रहा है…'],
  retrying: ['Our system is not answering just now. Trying again…', 'हमारा सिस्टम अभी जवाब नहीं दे रहा है। दोबारा कोशिश हो रही है…'],
  downForm: ['Our system is still not answering. Everything you entered is still here. Try again in a minute.', 'हमारा सिस्टम अब भी जवाब नहीं दे रहा है। आपने जो भरा है, वह यहीं है। एक मिनट बाद फिर कोशिश करें।'],
  downSend: ['Not sent. Our system is not answering, and your message is still in the box.', 'भेजा नहीं गया। हमारा सिस्टम जवाब नहीं दे रहा है, और आपका संदेश बॉक्स में ही है।'],
  downLoad: ['Our system is not answering, so the free times could not be loaded.', 'हमारा सिस्टम जवाब नहीं दे रहा है, इसलिए खाली समय नहीं दिखाए जा सके।'],
  retry: ['Try again', 'फिर कोशिश करें'],
  team: ['Admissions team', 'प्रवेश टीम'],
  write: ['Write a message', 'संदेश लिखें'],
  send: ['Send', 'भेजें'],
  wait: ['A counsellor will reply here shortly.', 'काउंसलर जल्द ही यहाँ जवाब देंगे।'],
  reconnecting: ['Reconnecting…', 'दोबारा जोड़ा जा रहा है…'],
  interrupted: ['This chat was interrupted. Start it again here: your name and number are filled in.',
    'यह चैट बीच में रुक गई। इसे यहीं दोबारा शुरू करें: आपका नाम और नंबर भरे हुए हैं।'],
  bookTitle: ['Book a session with a counsellor', 'काउंसलर के साथ समय बुक करें'],
  bookLead: ['Pick a time that suits you. It takes less than a minute.', 'अपनी सुविधा का समय चुनें। एक मिनट से भी कम लगेगा।'],
  how: ['How would you like to meet?', 'आप कैसे मिलना चाहेंगे?'],
  call: ['Phone call', 'फ़ोन कॉल'],
  video: ['Video session', 'वीडियो सत्र'],
  visit: ['Campus visit', 'कैंपस विज़िट'],
  day: ['Day', 'दिन'],
  time: ['Time', 'समय'],
  zoneIndia: ['Times are India time.', 'समय भारतीय समय के अनुसार हैं।'],
  zoneOther: ['Times are {zone}.', 'समय {zone} के अनुसार हैं।'],
  loading: ['Loading the free times…', 'खाली समय देखे जा रहे हैं…'],
  booking: ['Booking…', 'बुक हो रहा है…'],
  noTimes: ['There are no free times in the next few days. Please use the chat instead.', 'अगले कुछ दिनों में कोई खाली समय नहीं है। कृपया चैट का उपयोग करें।'],
  course: ['Course you are interested in', 'आपकी रुचि का कोर्स'],
  collegeOf: ['College you are interested in', 'आपकी रुचि का कॉलेज'],
  undecided: ['Not decided yet', 'अभी तय नहीं'],
  book: ['Book this time', 'यह समय बुक करें'],
  doneH: ['You are booked', 'आपकी बुकिंग हो गई'],
  doneCall: ['A counsellor will call you at this time.', 'काउंसलर इस समय आपको कॉल करेंगे।'],
  doneVideo: ['A counsellor will send you the video link on WhatsApp or SMS before the session.', 'सत्र से पहले काउंसलर आपको व्हाट्सऐप या एसएमएस पर वीडियो लिंक भेजेंगे।'],
  doneVisit: ['Come to the front desk in the admissions block. They will be expecting you.', 'प्रवेश ब्लॉक के फ्रंट डेस्क पर आएँ। वे आपकी प्रतीक्षा करेंगे।'],
  taken: ['That time is no longer free. Please pick another.', 'वह समय अब खाली नहीं है। कृपया दूसरा चुनें।'],
  again: ['Book another', 'एक और बुक करें'],
} as const;
export type Key = keyof typeof STRINGS;

// A browser can refuse storage altogether (a private window, cookies blocked). The pages still work then: they only
// remember less, so every read and write goes through these two.
function store(kind: 'local' | 'session') { try { return kind === 'local' ? localStorage : sessionStorage; } catch { return null; } }
/** What this tab was asked to remember under `key`, or null. It is gone when the tab closes. */
export function recall<T>(key: string): T | null {
  try { return JSON.parse(store('session')?.getItem(key) || 'null'); } catch { return null; }
}
/** Remembers `value` for this tab; null forgets it. */
export function remember(key: string, value: unknown) {
  try { if (value === null) store('session')?.removeItem(key); else store('session')?.setItem(key, JSON.stringify(value)); } catch { /* not kept: the page carries on from memory */ }
}

export let lang: Lang = store('local')?.getItem('lang') === 'hi' ? 'hi' : 'en';
export const t = (k: Key) => STRINGS[k][lang === 'hi' ? 1 : 0];
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
export const locale = () => (lang === 'hi' ? 'hi-IN' : 'en-IN');

/** A key for the `once` field of a form, made when the form opens. The server carries out a repeat with the same key a
 *  single time, so a second click or a retry after a lost answer adds nothing. A page opened over plain http has no
 *  randomUUID, hence the second way of making one. */
export const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));

/** Why a request did not go through. `down` means our side did not answer: no connection, no reply in time, or a reply
 *  that is not ours, such as the host's own error page while the server restarts. Any other code is the server's word. */
export class Refused extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}
export const DOWN = 'down';
export const why = (e: unknown) => (e instanceof Refused ? e.code : DOWN);

/** Reads an answer, the status first: a server fault, or a body that is not our JSON, means "not answering". It is never
 *  read as something the visitor got wrong. */
export async function answer(r: Response): Promise<any> {
  if (r.status === 204) return {};
  if (r.status >= 500 || !(r.headers.get('content-type') || '').includes('json')) throw new Refused(DOWN);
  const body = await r.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new Refused(DOWN);
  if (!r.ok) throw new Refused(typeof body.error === 'string' ? body.error : DOWN);
  return body;
}
const ANSWER_WITHIN_MS = 15_000;
/** Sends one request and waits a quarter of a minute at most for the answer. It fails only with a Refused. */
export async function call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ANSWER_WITHIN_MS);
  try {
    return await answer(await fetch(url, { method, signal: ctl.signal, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) }));
  } catch (e) {
    throw e instanceof Refused ? e : new Refused(DOWN);
  } finally {
    clearTimeout(timer);
  }
}

const WAITS_MS = [2_000, 5_000, 10_000];
const GIVE_UP_MS = 30_000;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
/** Sends something and, while our side is not answering, tries again by itself: up to three more times, waiting longer
 *  each time, and not past half a minute in all. `waiting` runs before each wait so the page can say what is happening.
 *  Any other refusal is the server's answer and is passed on at once. Every try sends the same `once` key, so a try
 *  whose answer was lost on the way back is not carried out twice. */
export async function patiently<T>(send: () => Promise<T>, waiting: () => void): Promise<T> {
  const began = Date.now();
  for (let i = 0; ; i++) {
    try { return await send(); } catch (e) {
      const wait = WAITS_MS[i];
      if (why(e) !== DOWN || wait === undefined || Date.now() - began + wait > GIVE_UP_MS) throw e;
      waiting();
      await pause(wait);
    }
  }
}

/** A mobile number as the server counts it: only the digits matter, and it keeps the last ten. */
export const phoneOk = (v: string) => { const n = v.replace(/\D/g, '').length; return n >= 10 && n <= 15; };
export const nameOk = (v: string) => v.trim().length >= 2;

/** The line under a field where its own message goes. The field points at it with aria-describedby="err-<name>". */
export const errLine = (name: string) => `<p class="err" id="err-${name}" data-err="${name}" role="alert" hidden></p>`;
/** Says which entries need another look, each beside its own field, and tells screen readers. Nothing is redrawn, so
 *  what the visitor typed stays exactly where it is. With `focus`, the first of those fields takes the cursor. */
export function mark(form: ParentNode, errors: Record<string, Key | undefined>, focus = false) {
  let first: HTMLElement | null = null;
  for (const line of form.querySelectorAll<HTMLElement>('[data-err]')) {
    const key = errors[line.dataset.err!];
    const field = form.querySelector<HTMLElement>(`[aria-describedby="${line.id}"]`);
    // A group of choices is not itself a box to type in: the message sits under it and its first choice takes the cursor.
    const typed = field?.matches('input,select,textarea');
    line.hidden = !key;
    if (line.textContent !== (key ? t(key) : '')) line.textContent = key ? t(key) : '';
    if (key && typed) field!.setAttribute('aria-invalid', 'true'); else field?.removeAttribute('aria-invalid');
    if (key) first ||= typed ? field! : field?.querySelector<HTMLElement>('button') || null;
  }
  if (focus) first?.focus();
}
/** Shows a line of the page's own (what is happening, or what went wrong), or hides it when there is nothing to say. */
export function say(root: ParentNode, selector: string, key: Key | '') {
  const line = root.querySelector<HTMLElement>(selector);
  if (!line) return;
  line.hidden = !key;
  if (line.textContent !== (key ? t(key) : '')) line.textContent = key ? t(key) : ''; // unchanged words are not read out twice
}

/** Draws the site header with its two links and the language switch, and calls `redraw` when the language changes. */
export function header(page: 'chat' | 'book', redraw: () => void) {
  const el = document.querySelector('header')!;
  const draw = () => {
    document.documentElement.lang = lang;
    el.innerHTML = `<b>${t('college')}</b><span>${t('tagline')}</span><span class="sp"></span>
      <nav><a href="chat.html" ${page === 'chat' ? 'aria-current="page"' : ''}>${t('navChat')}</a><a href="book.html" ${page === 'book' ? 'aria-current="page"' : ''}>${t('navBook')}</a></nav>
      <div class="seg" role="group" aria-label="Language"><button type="button" data-lang="en" aria-pressed="${lang === 'en'}">English</button><button type="button" data-lang="hi" aria-pressed="${lang === 'hi'}" lang="hi">हिंदी</button></div>`;
    el.querySelectorAll<HTMLButtonElement>('[data-lang]').forEach((b) => (b.onclick = () => {
      if (b.dataset.lang === lang) return;
      lang = b.dataset.lang as Lang;
      try { store('local')?.setItem('lang', lang); } catch { /* not kept: the choice lasts for this visit */ }
      draw();
      redraw();
    }));
  };
  draw();
}
