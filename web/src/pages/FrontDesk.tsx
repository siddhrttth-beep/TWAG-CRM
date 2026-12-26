import { useState, type FormEvent } from 'react';
import { api, explain } from '../lib/api';
import { Field, toast } from '../lib/ui';

const COURSES = ['BBA', 'MBA', 'B.Tech CSE', 'B.Tech ECE', 'BCA', 'B.Com', 'B.Des', 'B.Sc Nursing'];
const EMPTY = { name: '', phone: '', course: '', purpose: '', consent: false };

/** The front desk registers a walk-in in one short form. It cannot open student records. */
export function FrontDesk() {
  const [f, setF] = useState(EMPTY);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api('POST', '/api/students', { ...f, source: 'Walk-in', channels: ['call', 'whatsapp', 'sms'] });
      setLast(r.existing ? `${f.name}'s visit was added to their record. Their counsellor has been told.` : `${f.name} is registered. A counsellor has been assigned and told.`);
      toast('Walk-in registered.');
      setF(EMPTY);
    } catch (err) { setError(explain(err)); }
    setBusy(false);
  };
  return (
    <section className="view">
      <div className="head"><h1>Front desk</h1></div>
      <form className="card frontdesk" onSubmit={submit}>
        <div className="card-h">Register a walk-in</div>
        <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 14 }}>
          <Field label="Visitor's full name"><input value={f.name} onChange={set('name')} required minLength={2} autoFocus /></Field>
          <div className="two">
            <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9 +\-]{10,15}" required /></Field>
            <Field label="Course of interest"><select value={f.course} onChange={set('course')}><option value="">Not decided</option>{COURSES.map((c) => <option key={c}>{c}</option>)}</select></Field>
          </div>
          <Field label="Reason for the visit"><input value={f.purpose} onChange={set('purpose')} placeholder="Wants to see the hostel" maxLength={200} /></Field>
          <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => setF((x) => ({ ...x, consent: e.target.checked }))} />The visitor agreed to be contacted about admissions.</label>
          {error && <p className="err" role="alert">{error}</p>}
          <div className="btn-row"><button className="btn primary" disabled={busy || !f.consent}>Register walk-in</button></div>
          {last && <p className="sub state"><span className="dot mint" />{last}</p>}
        </div>
      </form>
    </section>
  );
}
