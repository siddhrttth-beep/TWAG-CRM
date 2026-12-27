// The website chat widget. It runs on the public internet, outside the office perimeter, so it can do exactly two
// things: start an enquiry and exchange messages in its own conversation. It never receives student data.
import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import './ds.css';
import './chat.css';
import { esc, header, post, t } from './site';

const root = document.getElementById('widget')!;
const intro = document.querySelector('main')!;
let token = sessionStorage.getItem('chat') || '';
let stream: EventSource | undefined;
const page = () => { intro.innerHTML = `<h1>${t('h1')}</h1><p>${t('intro')}</p><p><a class="btn" href="book.html">${t('navBook')}</a></p>`; };

function form(error = '') {
  root.innerHTML = `<h2>${t('navChat')}</h2>
    <form id="start">
      <label>${t('name')}<input name="name" required minlength="2" maxlength="60" autocomplete="name"></label>
      <label>${t('phone')}<input name="phone" required inputmode="numeric" pattern="[0-9 +\\-]{10,15}" autocomplete="tel"></label>
      <label>${t('question')}<textarea name="text" rows="3" required maxlength="1000"></textarea></label>
      <label class="check"><input type="checkbox" name="consent" required><span>${t('consent')}</span></label>
      <p class="fine">${t('notice')}</p>
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
      <button class="btn primary">${t('start')}</button>
    </form>`;
  (root.querySelector('#start') as HTMLFormElement).onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    const text = String(f.get('text'));
    try {
      const r = await post('/public/chat/start', { name: f.get('name'), phone: f.get('phone'), text, consent: true, contactOk: true });
      token = r.token;
      sessionStorage.setItem('chat', token);
      sessionStorage.setItem('chat-log', JSON.stringify([{ me: true, text }]));
      chat();
    } catch (e) { form(t(e instanceof Error && e.message === 'slow_down' ? 'errBusy' : 'errForm')); }
  };
}

function chat() {
  const log: { me: boolean; text: string }[] = JSON.parse(sessionStorage.getItem('chat-log') || '[]');
  root.innerHTML = `<h2>${t('team')}</h2><div class="log" id="log" aria-live="polite"></div>
    <form id="send"><input name="text" placeholder="${t('write')}" autocomplete="off" required maxlength="1000" aria-label="${t('write')}"><button class="btn primary">${t('send')}</button></form>`;
  const box = root.querySelector('#log') as HTMLElement;
  const draw = () => {
    box.innerHTML = log.map((m) => `<div class="msg ${m.me ? 'out' : 'in'}"><div class="bubble">${esc(m.text)}</div></div>`).join('') + (log.some((m) => !m.me) ? '' : `<p class="sub">${t('wait')}</p>`);
    box.scrollTop = box.scrollHeight;
    sessionStorage.setItem('chat-log', JSON.stringify(log));
  };
  draw();
  stream?.close();
  stream = new EventSource(`/public/chat/stream?token=${encodeURIComponent(token)}`);
  stream.addEventListener('reply', (e) => { log.push({ me: false, text: JSON.parse((e as MessageEvent).data).text }); draw(); });
  (root.querySelector('#send') as HTMLFormElement).onsubmit = async (e) => {
    e.preventDefault();
    const input = (e.target as HTMLFormElement).elements.namedItem('text') as HTMLInputElement;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try { await post('/public/chat/send', { token, text }); log.push({ me: true, text }); draw(); }
    catch { stream?.close(); sessionStorage.removeItem('chat'); sessionStorage.removeItem('chat-log'); token = ''; form(t('ended')); }
  };
}

const render = () => { page(); token ? chat() : form(); };
header('chat', render);
render();
