import { useEffect, useState, type FormEvent } from 'react';
import { api, explain } from '../lib/api';
import { fromLocalInput, KIND, toLocalInput } from '../lib/fmt';
import { Avatar, ChannelIcon, Dialog, Field, SelectField, toast } from '../lib/ui';

type Pick = { id: string; name: string; course: string | null };

/** Books a call, a video session or a campus visit. Lengths are the ones counselling sessions really have. */
const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** The next five weeks as a list, named the way the rest of the app names days. A date outside the list is kept. */
function days(current: string): [string, string][] {
  const out: [string, string][] = [];
  const start = new Date();
  for (let i = 0; i < 35; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const text = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    out.push([iso(d), i === 0 ? `Today, ${text}` : i === 1 ? `Tomorrow, ${text}` : text]);
  }
  if (current && !out.some(([v]) => v === current)) out.unshift([current, new Date(`${current}T12:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })]);
  return out;
}
/** Quarter-hour starts across the working day. */
function times(current: string): [string, string][] {
  const out: [string, string][] = [];
  const label = (h: number, m: number) => `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
  for (let h = 8; h < 20; h++) for (let m = 0; m < 60; m += 15) out.push([`${pad(h)}:${pad(m)}`, label(h, m)]);
  if (current && !out.some(([v]) => v === current)) { const [h, m] = current.split(':').map(Number); out.push([current, label(h, m)]); out.sort((a, b) => a[0].localeCompare(b[0])); }
  return out;
}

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
            <SelectField label="Date" value={date} onChange={setDate} options={days(date)} />
            <SelectField label="Time" value={time} onChange={setTime} options={times(time)} />
            <SelectField label="Length" value={String(minutes)} onChange={(v) => setMinutes(Number(v))} options={[15, 30, 45, 60].map((m) => [String(m), `${m} min`] as const)} />
          </div>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !who}>Book session</button></div>
      </form>
    </Dialog>
  );
}
