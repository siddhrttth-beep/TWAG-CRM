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
  team: ['Admissions team', 'प्रवेश टीम'],
  write: ['Write a message', 'संदेश लिखें'],
  send: ['Send', 'भेजें'],
  wait: ['A counsellor will reply here shortly.', 'काउंसलर जल्द ही यहाँ जवाब देंगे।'],
  ended: ['That chat has ended. Start a new one.', 'वह चैट समाप्त हो गई है। नई चैट शुरू करें।'],
  bookTitle: ['Book a session with a counsellor', 'काउंसलर के साथ समय बुक करें'],
  bookLead: ['Pick a time that suits you. It takes less than a minute.', 'अपनी सुविधा का समय चुनें। एक मिनट से भी कम लगेगा।'],
  how: ['How would you like to meet?', 'आप कैसे मिलना चाहेंगे?'],
  call: ['Phone call', 'फ़ोन कॉल'],
  video: ['Video session', 'वीडियो सत्र'],
  visit: ['Campus visit', 'कैंपस विज़िट'],
  day: ['Day', 'दिन'],
  time: ['Time', 'समय'],
  noTimes: ['There are no free times in the next few days. Please use the chat instead.', 'अगले कुछ दिनों में कोई खाली समय नहीं है। कृपया चैट का उपयोग करें।'],
  course: ['Course you are interested in', 'आपकी रुचि का कोर्स'],
  collegeOf: ['College you are interested in', 'आपकी रुचि का कॉलेज'],
  undecided: ['Not decided yet', 'अभी तय नहीं'],
  book: ['Book this time', 'यह समय बुक करें'],
  doneH: ['You are booked', 'आपकी बुकिंग हो गई'],
  doneCall: ['A counsellor will call you at this time.', 'काउंसलर इस समय आपको कॉल करेंगे।'],
  doneVideo: ['A counsellor will send you the video link on WhatsApp or SMS before the session.', 'सत्र से पहले काउंसलर आपको व्हाट्सऐप या एसएमएस पर वीडियो लिंक भेजेंगे।'],
  doneVisit: ['Come to the front desk in the admissions block. They will be expecting you.', 'प्रवेश ब्लॉक के फ्रंट डेस्क पर आएँ। वे आपकी प्रतीक्षा करेंगे।'],
  taken: ['That time was just taken. Please pick another.', 'वह समय अभी-अभी बुक हो गया। कृपया दूसरा चुनें।'],
  again: ['Book another', 'एक और बुक करें'],
} as const;
export type Key = keyof typeof STRINGS;

export let lang: Lang = localStorage.getItem('lang') === 'hi' ? 'hi' : 'en';
export const t = (k: Key) => STRINGS[k][lang === 'hi' ? 1 : 0];
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
export const locale = () => (lang === 'hi' ? 'hi-IN' : 'en-IN');
export const post = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'error');
  return r.status === 204 ? {} : r.json().catch(() => ({}));
};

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
      localStorage.setItem('lang', lang);
      draw();
      redraw();
    }));
  };
  draw();
}
