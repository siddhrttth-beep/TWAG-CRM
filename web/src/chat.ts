// The website chat widget. It runs on the public internet, outside the office perimeter, so it can do exactly two
// things: start an enquiry and exchange messages in its own conversation. It never receives student data.
import '@fontsource-variable/inter';
import '@fontsource-variable/plus-jakarta-sans';
import './ds.css';
import './chat.css';

const root = document.getElementById('widget')!;
let token = sessionStorage.getItem('chat') || '';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const post = async (url: string, body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'error');
  return r.status === 204 ? {} : r.json().catch(() => ({}));
};

function form(error = '') {
  root.innerHTML = `<h2>Ask admissions</h2>
    <form id="start">
      <label>Your name<input name="name" required minlength="2" maxlength="60" autocomplete="name"></label>
      <label>Mobile number<input name="phone" required inputmode="numeric" pattern="[0-9 +\-]{10,15}" autocomplete="tel"></label>
      <label>Your question<textarea name="text" rows="3" required maxlength="1000"></textarea></label>
      <label class="check"><input type="checkbox" name="consent" required>I agree that Demo College may contact me about admissions.</label>
      ${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
      <button class="btn primary">Start chat</button>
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
    } catch { form('Check your name and a 10-digit mobile number, then try again.'); }
  };
}

function chat() {
  const log: { me: boolean; text: string }[] = JSON.parse(sessionStorage.getItem('chat-log') || '[]');
  root.innerHTML = `<h2>Admissions team</h2><div class="log" id="log" aria-live="polite"></div>
    <form id="send"><input name="text" placeholder="Write a message" autocomplete="off" required maxlength="1000" aria-label="Message"><button class="btn primary">Send</button></form>`;
  const box = root.querySelector('#log') as HTMLElement;
  const draw = () => {
    box.innerHTML = log.map((m) => `<div class="msg ${m.me ? 'out' : 'in'}"><div class="bubble">${esc(m.text)}</div></div>`).join('') + (log.some((m) => !m.me) ? '' : '<p class="sub">A counsellor will reply here shortly.</p>');
    box.scrollTop = box.scrollHeight;
    sessionStorage.setItem('chat-log', JSON.stringify(log));
  };
  draw();
  const stream = new EventSource(`/public/chat/stream?token=${encodeURIComponent(token)}`);
  stream.addEventListener('reply', (e) => { log.push({ me: false, text: JSON.parse((e as MessageEvent).data).text }); draw(); });
  (root.querySelector('#send') as HTMLFormElement).onsubmit = async (e) => {
    e.preventDefault();
    const input = (e.target as HTMLFormElement).elements.namedItem('text') as HTMLInputElement;
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try { await post('/public/chat/send', { token, text }); log.push({ me: true, text }); draw(); }
    catch { stream.close(); sessionStorage.removeItem('chat'); sessionStorage.removeItem('chat-log'); token = ''; form('That chat has ended. Start a new one.'); }
  };
}

token ? chat() : form();
