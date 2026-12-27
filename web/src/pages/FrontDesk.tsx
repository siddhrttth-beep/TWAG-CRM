import { useState, type FormEvent } from 'react';
import { api, explain, useData } from '../lib/api';
import { clock } from '../lib/fmt';
import { Avatar, CourseField, Field, toast } from '../lib/ui';

const COURSES = ['BBA', 'MBA', 'B.Tech CSE', 'B.Tech ECE', 'BCA', 'B.Com', 'B.Des', 'B.Sc Nursing'];
const EMPTY = { name: '', phone: '', course: '', purpose: '', consent: false };
type Visit = { id: string; at: number; name: string; course: string | null; ownerName: string | null };

/** The front desk registers a walk-in in one short form and sees the visitors it registered today. It cannot open student records. */
export function FrontDesk() {
  const { data, reload } = useData<{ rows: Visit[]; courses: string[] }>('/api/frontdesk/today', ['queue']);
  const [f, setF] = useState(EMPTY);
  const [round, setRound] = useState(0);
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
      setRound((n) => n + 1);
      reload();
    } catch (err) { setError(explain(err)); }
    setBusy(false);
  };
  const visits = data?.rows || [];
  return (
    <section className="view">
      <div className="head"><h1>Front desk</h1></div>
      <div className="desk">
        <form className="card frontdesk" onSubmit={submit}>
          <div className="card-h">Register a walk-in</div>
          <div className="card-b" style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 14 }}>
            <Field label="Visitor's full name"><input value={f.name} onChange={set('name')} required minLength={2} autoFocus /></Field>
            <div className="two">
              <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9 +\-]{10,15}" required /></Field>
              <CourseField key={round} label="Course of interest" courses={data?.courses?.length ? data.courses : COURSES} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
            </div>
            <Field label="Reason for the visit"><input value={f.purpose} onChange={set('purpose')} placeholder="Wants to see the hostel" maxLength={200} /></Field>
            <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => setF((x) => ({ ...x, consent: e.target.checked }))} />The visitor agreed to be contacted about admissions.</label>
            {error && <p className="err" role="alert">{error}</p>}
            <div className="btn-row"><button className="btn primary" disabled={busy || !f.consent}>Register walk-in</button></div>
            {last && <p className="sub state"><span className="dot mint" />{last}</p>}
          </div>
        </form>
        <div className="card">
          <div className="card-h">Today's walk-ins <span>{visits.length}</span></div>
          {visits.length === 0 ? <div className="card-b"><p className="sub">No walk-ins yet today.</p></div> : (
            <div className="list">{visits.map((v) => (
              <div className="li" key={v.id}><Avatar name={v.name} /><div><b>{v.name}</b><small>{v.course || 'Course not set'} · {clock(v.at)}</small></div>
                {v.ownerName ? <span className="owner"><Avatar name={v.ownerName} size="xs" />{v.ownerName}</span> : <span className="owner none">Waiting for a counsellor</span>}</div>
            ))}</div>
          )}
        </div>
      </div>
    </section>
  );
}
