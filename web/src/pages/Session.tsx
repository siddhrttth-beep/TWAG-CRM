import { useState, type FormEvent } from 'react';
import { api, explain } from '../lib/api';
import { addDays, dayStart, fromLocalInput, KIND, shortDate, toLocalInput } from '../lib/fmt';
import { Avatar, ChannelIcon, Dialog, Field, SelectField, toast } from '../lib/ui';
import { useEntryKey, useSave, useStudentSearch } from './Students';

type Pick = { id: string; name: string; course: string | null };

/** Books a call, a video session or a campus visit. Lengths are the ones counselling sessions really have. */
const pad = (n: number) => String(n).padStart(2, '0');
/** The next five weeks at the office as a list, named the way the rest of the app names days. A date outside the list is kept. */
function days(current: string): [string, string][] {
  const out: [string, string][] = [];
  const today = dayStart();
  for (let i = 0; i < 35; i++) {
    const t = addDays(today, i);
    out.push([toLocalInput(t).date, i === 0 ? `Today, ${shortDate(t)}` : i === 1 ? `Tomorrow, ${shortDate(t)}` : shortDate(t)]);
  }
  if (current && !out.some(([v]) => v === current)) out.unshift([current, `${shortDate(fromLocalInput(current, '12:00'))} ${current.slice(0, 4)}`]);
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
  const [start] = useState(() => at || Math.ceil((Date.now() + 30 * 60_000) / (15 * 60_000)) * 15 * 60_000);
  const [who, setWho] = useState<Pick | undefined>(student);
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('call');
  const [minutes, setMinutes] = useState(15);
  const [date, setDate] = useState(toLocalInput(start).date);
  const [time, setTime] = useState(toLocalInput(start).time);
  const search = useStudentSearch(q, !!who);
  const hits = search.rows.slice(0, 6);
  const [once] = useEntryKey([who?.id, kind, minutes, date, time]);

  const pickKind = (k: string) => { setKind(k); setMinutes(k === 'call' ? 15 : k === 'video' ? 30 : 45); };
  const [book, busy, fail] = useSave(async () => {
    if (!who) return;
    await api('POST', '/api/appointments', { studentId: who.id, kind, minutes, startAt: fromLocalInput(date, time), place: kind === 'visit' ? 'Admissions block, reception' : undefined, once });
    toast(`${KIND[kind]} booked with ${who.name}.`);
    onDone();
  });

  return (
    <Dialog title="New session" onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); book(); }}>
        <div className="dialog-b">
          {who ? (
            <div className="slot"><Avatar name={who.name} /><span><b>{who.name}</b><small>{who.course || 'Course not set'}</small></span></div>
          ) : (<>
            <Field label="Student"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name" maxLength={60} autoFocus /></Field>
            {search.state === 'failed' ? <p className="err" role="alert">Couldn't search. {explain(search.error)} <button type="button" className="link" onClick={search.retry}>Try again</button></p>
              : hits.length > 0 ? <div className="results" aria-busy={search.state !== 'ready'}>{hits.map((s) => <button type="button" key={s.id} onClick={() => setWho(s)}><Avatar name={s.name} size="xs" /><span className="nm">{s.name}</span><small>{s.course}</small></button>)}</div>
              : q.trim() && <p className="sub" role="status">{search.state === 'short' ? 'Type at least two letters.' : search.state === 'ready' ? 'No students found.' : 'Searching…'}</p>}
          </>)}
          <div className="chips" role="group" aria-label="Type">{Object.entries(KIND).map(([k, label]) => (
            <button type="button" key={k} className="chip" aria-pressed={kind === k} onClick={() => pickKind(k)}><ChannelIcon channel={k} />{label}</button>
          ))}</div>
          <div className="three when">
            <SelectField label="Date" value={date} onChange={setDate} options={days(date)} />
            <SelectField label="Time" value={time} onChange={setTime} options={times(time)} />
            <SelectField label="Length" value={String(minutes)} onChange={(v) => setMinutes(Number(v))} options={[15, 30, 45, 60].map((m) => [String(m), `${m} min`] as const)} />
          </div>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !who} aria-busy={busy}>{busy ? 'Booking…' : 'Book session'}</button></div>
      </form>
    </Dialog>
  );
}
