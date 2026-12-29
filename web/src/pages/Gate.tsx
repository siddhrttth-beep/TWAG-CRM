import { CircleCheck, CircleX } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { Me } from '../App';
import mark from '../img/mark.png';
import wordmark from '../img/wordmark.png';
import { api, ApiError, enrol, explain, passing, serverNow } from '../lib/api';
import { clock, shortDate } from '../lib/fmt';
import { cx, Field } from '../lib/ui';

export type GateInfo = { network: boolean; device: boolean; deviceLabel?: string; ip?: string; ref?: number; at?: number; demo?: { code: string; password: string } };

/** Registering and signing in save nothing, so when the server does not answer them the sentence is about trying again. */
const said = (e: unknown) => {
  if (!passing(e)) return explain(e);
  if (navigator.onLine === false) return 'You are offline. Try again when the connection is back.';
  return (e as ApiError).code === 'busy' ? 'The server is busy for a moment. Try again shortly.' : 'EduCRM is starting up and did not answer. Try again in a moment.';
};

function Card({ children }: { children: ReactNode }) {
  return <section className="gate on"><div className="card"><img src={wordmark} width={169} height={32} alt="EduCRM" style={{ height: 16, width: 'auto' }} />{children}</div></section>;
}

/** The first thing on screen, until the server has said what to show. The same markup is written into index.html, so
 *  it is there before this script has loaded: keep the two alike. A server that was asleep takes up to a minute to
 *  answer its first request, so after a few seconds the screen says so. */
export function Opening() {
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 5000); return () => clearTimeout(t); }, []);
  return (
    <div className="opening"><div className="opening-card" role="status">
      <img src={mark} width={61} height={38} alt="" /><p>Opening EduCRM</p><div className="opening-bar" />
      {slow && <p className="opening-more">The server is waking up. This can take up to a minute.</p>}
    </div></div>
  );
}

/** Shown when the server did not answer at start-up. The app keeps asking by itself; the button asks now. Only a
 *  browser that reports no connection of its own is told to look at the connection. */
export function Starting({ trying, onRetry }: { trying: boolean; onRetry: () => void }) {
  const [offline, setOffline] = useState(() => navigator.onLine === false);
  useEffect(() => {
    const on = () => setOffline(navigator.onLine === false);
    window.addEventListener('online', on);
    window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);
  return (
    <Card>
      <div role="status">
        <h1>{offline ? 'You are offline' : 'EduCRM is starting'}</h1>
        <p className="sub">{offline ? 'Check the connection. This page carries on by itself when it is back.' : 'The server is waking up, which can take up to a minute. This page carries on by itself.'}</p>
      </div>
      <div className="gate-acts"><button className="btn primary" disabled={trying} onClick={onRetry}>{trying ? 'Trying…' : 'Try again'}</button></div>
    </Card>
  );
}

/**
 * What an unregistered device, or any device outside the office network, sees instead of student data.
 * In the public demo a first-time visitor is not being refused anything: the same two checks are shown, with a plain
 * word that this is the demo and one button that registers the browser with the reviewer code. `returning` is a
 * browser that holds a key the server turned down (revoked, for one); it gets the real card, in the demo too.
 */
export function Gate({ gate, returning, onDone }: { gate: GateInfo; returning: boolean; onDone: () => unknown }) {
  const [step, setStep] = useState<'blocked' | 'code'>('blocked');
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const demo = returning ? undefined : gate.demo;

  const register = async (withCode: string, name: string) => {
    setBusy(true);
    setError('');
    try { await enrol(withCode, name); await onDone(); }
    catch (err) { setError(said(err)); }
    setBusy(false);
  };
  const submit = (e: FormEvent) => { e.preventDefault(); register(code.trim(), label.trim() || 'Office device'); };
  const Check = ({ ok, title, bad, good }: { ok: boolean; title: string; bad: string; good: string }) => (
    <div>{ok ? <CircleCheck className="ic ok-ic" /> : <CircleX className="ic" />}<b>{title}</b><span>{ok ? good : bad}</span></div>
  );
  const when = gate.at || Date.now();

  return (
    <Card>
      {step === 'blocked' ? (<>
        {demo
          ? <div><h1>Welcome to the EduCRM demo</h1><p className="sub">A real office opens EduCRM only on its registered devices, on its own network. These are those two checks, as a new browser meets them. To look around, register this browser with the reviewer code.</p></div>
          : <div><h1>This device can't open EduCRM</h1><p className="sub">Student data opens only on registered office devices, on the office network.</p></div>}
        <div className="checks">
          <Check ok={gate.network} title="Office network" bad={gate.ip ? `You're on an outside network, ${gate.ip}.` : "You're on an outside network."} good="You're on the office network." />
          <Check ok={gate.device} title="Registered device" bad="This browser isn't registered." good="This browser is registered." />
        </div>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="gate-acts">
          {demo && <button className="btn primary" disabled={busy} onClick={() => register(demo.code, 'Reviewer laptop')}>{busy ? 'Registering…' : 'Register this browser'}</button>}
          <button className={cx('btn', demo ? 'ghost' : 'primary')} disabled={busy} onClick={() => { setError(''); setStep('code'); }}>Enter an enrolment code</button>
        </div>
        {demo
          ? <footer className="num">Demo mode · Reviewer code {demo.code}{gate.ref ? ` · Logged as Ref ${gate.ref}` : ''}</footer>
          : gate.ref ? <footer className="num">Attempt logged · {shortDate(when)}, {clock(when)} · Ref {gate.ref}</footer> : null}
      </>) : (
        <form onSubmit={submit}>
          <div><h1>Register this device</h1><p className="sub">A manager creates the code on a registered device.</p></div>
          <Field label="Enrolment code"><input value={code} onChange={(e) => setCode(e.target.value)} autoFocus autoComplete="off" spellCheck={false} required /></Field>
          <Field label="Name for this device"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Desk 14" maxLength={40} /></Field>
          {error && <p className="err" role="alert">{error}</p>}
          <div className="gate-acts"><button className="btn primary" disabled={busy || !code.trim()}>{busy ? 'Registering…' : 'Register device'}</button><button type="button" className="btn ghost" disabled={busy} onClick={() => { setError(''); setStep('blocked'); }}>Back</button></div>
          {gate.demo && (
            <div className="demo">
              <span>Demo mode. Reviewers can use this code:</span>
              <div className="chips"><button type="button" className="chip mono" onClick={() => { setCode(gate.demo!.code); setLabel((l) => l || 'Reviewer laptop'); }}>{gate.demo.code}</button></div>
            </div>
          )}
        </form>
      )}
    </Card>
  );
}

const ACCOUNTS = [['Counsellor', 'counsellor@educrm.test'], ['Team lead', 'lead@educrm.test'], ['Manager', 'manager@educrm.test']];
/** One of the three sign-ins every visitor to the public demo shares. */
export const isSample = (email: string) => ACCOUNTS.some(([, mail]) => mail === email.trim().toLowerCase());

/** Why a shared sample account is paused, said to the visitor who did not cause it, and when it comes back. */
function samplePause(liftsAt: unknown) {
  const minutes = typeof liftsAt === 'number' ? Math.ceil((liftsAt - serverNow()) / 60_000) : NaN;
  const back = Number.isNaN(minutes) ? 'within a few minutes' : minutes <= 1 ? 'in about a minute' : `in about ${minutes} minutes`;
  return `Someone using this sample account opened many student records in a short time, and EduCRM pauses an account that does that. In the demo the pause lifts by itself ${back}. The other sample accounts work now.`;
}

/** `note`: one line on why this card is showing when the person did not ask for it. `onPaused`: the account is paused;
 *  in the demo a paused sample account is explained here instead, so the visitor can pick another one at once. */
export function SignIn({ gate, note, onDone, onPaused }: { gate: GateInfo; note?: string; onDone: (me: Me) => void; onPaused: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try { onDone(await api<Me>('POST', '/api/auth/login', { email, password })); }
    catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'paused' && !(gate.demo && isSample(email))) return onPaused();
      // Turned away as a device (the server forgot or revoked it): the app is already finding out which, and puts
      // the right card or line here. Anything said from this form would contradict it.
      setError(code === 'paused' ? samplePause((err as ApiError).extra.liftsAt) : code === 'perimeter' ? '' : said(err));
      setBusy(false);
    }
  };
  return (
    <Card>
      <form onSubmit={submit}>
        <div><h1>Sign in</h1><p className="sub state"><span className="dot mint" />Office device · {gate.deviceLabel}</p></div>
        {note && <p className="gate-note" role="status">{note}</p>}
        <Field label="Work email"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus autoComplete="username" required /></Field>
        <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></Field>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="gate-acts"><button className="btn primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button></div>
        {gate.demo && (
          <div className="demo">
            <span>Demo mode. Fill in a test account:</span>
            <div className="chips">{ACCOUNTS.map(([role, mail]) => (
              <button type="button" key={mail} className={cx('chip')} aria-pressed={email === mail} onClick={() => { setEmail(mail); setPassword(gate.demo!.password); }}>{role}</button>
            ))}</div>
          </div>
        )}
      </form>
    </Card>
  );
}

/** A signed-in account that was paused. `sample`: it is one of the demo's shared accounts, so the person reading this
 *  is probably not the one who tripped the rule, and the pause lifts by itself. */
export function Paused({ sample, liftsAt, onDone }: { sample: boolean; liftsAt?: unknown; onDone: () => void }) {
  return (
    <Card>
      {sample
        ? <div><h1>This sample account is paused</h1><p className="sub">{samplePause(liftsAt)}</p></div>
        : <div><h1>Your account is paused</h1><p className="sub">You opened more student records than usual in a short time. A team lead has been alerted and can resume your account.</p></div>}
      <div className="gate-acts"><button className="btn primary" onClick={onDone}>{sample ? 'Choose another account' : 'Sign in again'}</button></div>
    </Card>
  );
}
