import { CircleCheck, CircleX } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, enrol, explain } from '../lib/api';
import { clock, shortDate } from '../lib/fmt';
import { cx, Field } from '../lib/ui';

export type GateInfo = { network: boolean; device: boolean; deviceLabel?: string; ip?: string; ref?: number; at?: number; offline?: boolean; demo?: { code: string; password: string } };

function Card({ children }: { children: React.ReactNode }) {
  return <section className="gate on"><div className="card"><img src="/wordmark.png" alt="EduCRM" style={{ height: 16 }} />{children}</div></section>;
}

/** What an unregistered device, or any device outside the office network, sees instead of student data. */
export function Gate({ gate, onDone }: { gate: GateInfo; onDone: () => void }) {
  const [step, setStep] = useState<'blocked' | 'code'>('blocked');
  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (gate.offline) {
    return <Card><div><h1>Can't reach EduCRM</h1><p className="sub">Check the connection and try again.</p></div><div className="gate-acts"><button className="btn primary" onClick={onDone}>Try again</button></div></Card>;
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try { await enrol(code.trim(), label.trim() || 'Office device'); onDone(); }
    catch (err) { setError(explain(err)); setBusy(false); }
  };
  const Check = ({ ok, title, bad, good }: { ok: boolean; title: string; bad: string; good: string }) => (
    <div>{ok ? <CircleCheck className="ic ok-ic" /> : <CircleX className="ic" />}<b>{title}</b><span>{ok ? good : bad}</span></div>
  );

  return (
    <Card>
      {step === 'blocked' ? (<>
        <div><h1>This device can't open EduCRM</h1><p className="sub">Student data opens only on registered office devices, on the office network.</p></div>
        <div className="checks">
          <Check ok={gate.network} title="Office network" bad={gate.ip ? `You're on an outside network, ${gate.ip}.` : "You're on an outside network."} good="You're on the office network." />
          <Check ok={gate.device} title="Registered device" bad="This browser isn't registered." good="This browser is registered." />
        </div>
        <div className="gate-acts"><button className="btn primary" onClick={() => setStep('code')}>Enter an enrolment code</button></div>
        {gate.ref ? <footer className="num">Attempt logged · {shortDate(gate.at || Date.now())}, {clock(gate.at || Date.now())} · Ref {gate.ref}</footer> : null}
      </>) : (
        <form onSubmit={submit}>
          <div><h1>Register this device</h1><p className="sub">A manager creates the code on a registered device.</p></div>
          <Field label="Enrolment code"><input value={code} onChange={(e) => setCode(e.target.value)} autoFocus autoComplete="off" spellCheck={false} required /></Field>
          <Field label="Name for this device"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Desk 14" maxLength={40} /></Field>
          {error && <p className="err" role="alert">{error}</p>}
          <div className="gate-acts"><button className="btn primary" disabled={busy || !code.trim()}>Register device</button><button type="button" className="btn ghost" onClick={() => setStep('blocked')}>Back</button></div>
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

const ACCOUNTS = [['Counsellor', 'counsellor@educrm.test'], ['Team lead', 'lead@educrm.test'], ['Manager', 'manager@educrm.test'], ['Owner', 'owner@educrm.test'], ['Front desk', 'frontdesk@educrm.test']];

export function SignIn({ gate, onDone }: { gate: GateInfo; onDone: (me: Me) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try { onDone(await api<Me>('POST', '/api/auth/login', { email, password })); }
    catch (err) { setError(explain(err)); setBusy(false); }
  };
  return (
    <Card>
      <form onSubmit={submit}>
        <div><h1>Sign in</h1><p className="sub state"><span className="dot mint" />Office device · {gate.deviceLabel}</p></div>
        <Field label="Work email"><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus autoComplete="username" required /></Field>
        <Field label="Password"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></Field>
        {error && <p className="err" role="alert">{error}</p>}
        <div className="gate-acts"><button className="btn primary" disabled={busy}>Sign in</button></div>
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

export function Paused({ onDone }: { onDone: () => void }) {
  return (
    <Card>
      <div><h1>Your account is paused</h1><p className="sub">You opened more student records than usual in a short time. A team lead has been alerted and can resume your account.</p></div>
      <div className="gate-acts"><button className="btn primary" onClick={onDone}>Sign in again</button></div>
    </Card>
  );
}
