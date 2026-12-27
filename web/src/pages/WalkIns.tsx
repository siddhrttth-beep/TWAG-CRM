import { Check, PenLine } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { clock } from '../lib/fmt';
import { Avatar, CollegeField, CourseField, Dialog, Field, Tile, toast } from '../lib/ui';

const EMPTY = { name: '', phone: '', course: '', college: '', purpose: '', consent: false };
type Visit = { id: string; at: number; reason: string | null; studentId: string | null; name: string | null; course: string | null; college: string | null; ownerName: string | null; editable: boolean; fresh: boolean };
type Expected = { id: string; at: number; minutes: number; studentId: string; name: string; course: string | null; ownerName: string | null; arrived: boolean };
type Data = { rows: Visit[]; expected: Expected[]; week: number; courses: string[]; colleges: string[] };

/**
 * Visitors today. Left: register a walk-in. Right: who is booked to visit and who has come in.
 * Whoever meets the visitor registers them. It shows today only, in the same scope as every other screen, and never a number.
 */
export function WalkIns({ me }: { me: Me }) {
  const { data, reload } = useData<Data>('/api/walkins/today', ['queue']);
  const [f, setF] = useState(EMPTY);
  const [round, setRound] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Visit | null>(null);
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api('POST', '/api/students', { ...f, source: 'Walk-in', channels: ['call', 'whatsapp', 'sms'] });
      toast(r.existing ? `${f.name} was already on file. The visit is on their timeline.` : me.role === 'counsellor' ? `${f.name} is registered and added to your students.` : `${f.name} is registered. A counsellor has been told.`);
      setF(EMPTY);
      setRound((n) => n + 1);
      reload();
    } catch (err) { setError(explain(err)); }
    setBusy(false);
  };
  const arrive = (v: Expected) => api('POST', `/api/walkins/arrive/${v.id}`, {}).then(() => { toast(`${v.name} is marked as arrived.`); reload(); }, (e) => toast(explain(e)));
  const visits = data?.rows || [];
  const expected = data?.expected || [];
  const waiting = visits.filter((v) => v.name && !v.ownerName).length;
  const toCome = expected.filter((v) => !v.arrived).length;
  const mine = me.role === 'counsellor'; // a counsellor's list is their own students, so naming the counsellor on each row adds nothing
  return (
    <section className="view">
      <div className="head"><h1><Tile />Walk-ins</h1></div>
      <div className="card figures">
        <div><span>Walk-ins today</span><b>{visits.length}</b></div>
        <div><span>Booked visits still to come</span><b>{toCome}</b></div>
        {mine ? <div><span>Booked visitors arrived</span><b>{expected.length - toCome}</b></div> : <div><span>Waiting for a counsellor</span><b>{waiting}</b></div>}
        <div><span>Walk-ins this week</span><b>{data?.week ?? '–'}</b></div>
      </div>
      <div className="desk">
        <form className="card frontdesk" onSubmit={submit}>
          <div className="card-h">Register a walk-in</div>
          <div className="card-b form-col">
            <Field label="Visitor's full name"><input value={f.name} onChange={set('name')} required minLength={2} autoFocus /></Field>
            <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9 +\-]{10,15}" required /></Field>
            <div className="two">
              <CourseField key={`c${round}`} label="Course of interest" courses={data?.courses || []} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
              <CollegeField key={`g${round}`} label="College of interest" colleges={data?.colleges || []} value={f.college} onChange={(college) => setF((x) => ({ ...x, college }))} />
            </div>
            <Field label="Reason for the visit"><input value={f.purpose} onChange={set('purpose')} placeholder="Wants to see the hostel" maxLength={200} /></Field>
            <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => setF((x) => ({ ...x, consent: e.target.checked }))} />The visitor agreed to be contacted about admissions.</label>
            {error && <p className="err" role="alert">{error}</p>}
            <div className="btn-row"><button className="btn primary" disabled={busy || !f.consent}>Register walk-in</button></div>
          </div>
        </form>
        <div className="desk-side">
          <div className="card">
            <div className="card-h">Expected today <span>{expected.length}</span></div>
            {expected.length === 0 ? <div className="card-b"><p className="sub">No campus visits are booked for today.</p></div> : (
              <div className="list">{expected.map((v) => (
                <div className="li" key={v.id}>
                  <span className="when num">{clock(v.at)}</span>
                  <div><a className="plain" href={`#/student/${v.studentId}`}><b>{v.name}</b></a><small>{[v.course || 'Course not set', `${v.minutes} min`, !mine && v.ownerName && `with ${v.ownerName}`].filter(Boolean).join(' · ')}</small></div>
                  {v.arrived ? <span className="owner done"><Check className="ic" />Arrived</span> : <button className="btn sm" onClick={() => arrive(v)}>Arrived</button>}
                </div>
              ))}</div>
            )}
          </div>
          <div className="card">
            <div className="card-h">Walk-ins today <span>{visits.length}</span></div>
            {visits.length === 0 ? <div className="card-b"><p className="sub">No walk-ins yet today.</p></div> : (
              <div className="list">{visits.map((v) => (
                <div className="li" key={v.id}>
                  <span className="when num">{clock(v.at)}</span>
                  {v.name
                    ? <div><a className="plain" href={`#/student/${v.studentId}`}><b>{v.name}</b></a><small>{[v.course || 'Course not set', v.college, v.reason].filter(Boolean).join(' · ')}</small></div>
                    : <div><b>Already on file</b><small>Another counsellor's student. The visit is on their timeline.</small></div>}
                  {mine && v.name ? <span /> : v.ownerName ? <span className="owner"><Avatar name={v.ownerName} size="xs" />{v.ownerName}</span> : <span className="owner none">Waiting for a counsellor</span>}
                  {v.editable ? <button className="btn ghost sm icon" aria-label={`Correct the entry for ${v.name}`} title="Correct this entry" onClick={() => setEditing(v)}><PenLine className="ic" /></button> : <span />}
                </div>
              ))}</div>
            )}
          </div>
        </div>
      </div>
      {editing && <EditVisit v={editing} courses={data?.courses || []} colleges={data?.colleges || []} onClose={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
    </section>
  );
}

/** Corrects an entry made today. The number is never shown back: a new one can be typed over it. */
function EditVisit({ v, courses, colleges, onClose, onDone }: { v: Visit; courses: string[]; colleges: string[]; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ name: v.name || '', phone: '', course: v.course || '', college: v.college || '', purpose: v.reason || '' });
  const [error, setError] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const body = v.fresh ? f : { purpose: f.purpose };
      const r = await api('PATCH', `/api/walkins/visits/${v.id}`, body);
      toast(r.changed.length ? 'Entry corrected.' : 'Nothing was changed.');
      onDone();
    } catch (err) { setError(explain(err)); }
  };
  return (
    <Dialog title="Correct this entry" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          {v.fresh ? (<>
            <Field label="Visitor's full name"><input value={f.name} onChange={set('name')} required minLength={2} autoFocus /></Field>
            <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9 +\-]{10,15}" placeholder="Leave empty to keep the number on file" /></Field>
            <div className="two">
              <CourseField label="Course of interest" courses={courses} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
              <CollegeField label="College of interest" colleges={colleges} value={f.college} onChange={(college) => setF((x) => ({ ...x, college }))} />
            </div>
          </>) : <p className="sub">{v.name} was on file before today, so their details are changed on their record. Here you can correct the reason for this visit.</p>}
          <Field label="Reason for the visit"><input value={f.purpose} onChange={set('purpose')} maxLength={200} autoFocus={!v.fresh} /></Field>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Save</button></div>
      </form>
    </Dialog>
  );
}
