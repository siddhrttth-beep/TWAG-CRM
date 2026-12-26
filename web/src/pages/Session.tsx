import { useEffect, useState, type FormEvent } from 'react';
import { api, explain } from '../lib/api';
import { fromLocalInput, KIND, toLocalInput } from '../lib/fmt';
import { Avatar, ChannelIcon, Dialog, Field, toast } from '../lib/ui';

type Pick = { id: string; name: string; course: string | null };

/** Books a call, a video session or a campus visit. Lengths are the ones counselling sessions really have. */
export function SessionDialog({ student, at, onClose, onDone }: { student?: Pick; at?: number; onClose: () => void; onDone: () => void }) {
  const start = at || Math.ceil((Date.now() + 30 * 60_000) / (15 * 60_000)) * 15 * 60_000;
  const [who, setWho] = useState<Pick | undefined>(student);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Pick[]>([]);
  const [kind, setKind] = useState('call');
  const [minutes, setMinutes] = useState(15);
  const [date, setDate] = useState(toLocalInput(start).date);
  const [time, setTime] = useState(toLocalInput(start).time);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (who || q.trim().length < 2) { setFound([]); return; }
    const t = setTimeout(() => api('GET', `/api/students?q=${encodeURIComponent(q.trim())}`).then((r) => setFound(r.rows.slice(0, 6))).catch(() => {}), 250);
    return () => clearTimeout(t);
  }, [q, who]);

  const pickKind = (k: string) => { setKind(k); setMinutes(k === 'call' ? 15 : k === 'video' ? 30 : 45); };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!who) return;
    setBusy(true);
    try {
      await api('POST', '/api/appointments', { studentId: who.id, kind, minutes, startAt: fromLocalInput(date, time), place: kind === 'visit' ? 'Admissions block, front desk' : undefined });
      toast(`${KIND[kind]} booked with ${who.name}.`);
      onDone();
    } catch (err) { setError(explain(err)); setBusy(false); }
  };

  return (
    <Dialog title="New session" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          {who ? (
            <div className="slot"><Avatar name={who.name} /><span><b>{who.name}</b><small>{who.course || 'Course not set'}</small></span></div>
          ) : (<>
            <Field label="Student"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name" autoFocus /></Field>
            {found.length > 0 && <div className="results">{found.map((s) => <button type="button" key={s.id} onClick={() => setWho(s)}><Avatar name={s.name} size="xs" />{s.name}<small>{s.course}</small></button>)}</div>}
          </>)}
          <div className="chips" role="group" aria-label="Type">{Object.entries(KIND).map(([k, label]) => (
            <button type="button" key={k} className="chip" aria-pressed={kind === k} onClick={() => pickKind(k)}><ChannelIcon channel={k} />{label}</button>
          ))}</div>
          <div className="three">
            <Field label="Date"><input type="date" value={date} onChange={(e) => setDate(e.target.value)} required /></Field>
            <Field label="Time"><input type="time" value={time} step={900} onChange={(e) => setTime(e.target.value)} required /></Field>
            <Field label="Length"><select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>{[15, 30, 45, 60].map((m) => <option key={m} value={m}>{m} min</option>)}</select></Field>
          </div>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !who}>Book session</button></div>
      </form>
    </Dialog>
  );
}
