import { Plus, Search } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { ago, due, sourceChannel, STAGES, waitTone } from '../lib/fmt';
import { Avatar, ChannelIcon, CollegeField, CourseField, cx, Dialog, Field, go, OwnerPick, Pages, type Person, Pick, SelectField, Stage, Tile, toast } from '../lib/ui';
import { openFrom } from './Today';

type Row = { id: string; name: string; course: string | null; college: string | null; lostAt: number | null; phone: string | null; stage: string; ownerName: string | null; ownerId: string | null; source: string | null; lastContactAt: number | null; createdAt: number; nextStep: string | null; nextDueAt: number | null; waitingSince: number | null };
type Data = { total: number; page: number; pages: number; rows: Row[]; courses: string[]; colleges: string[]; assignees?: Person[] };

/** What a student needs next, in three words. */
export function nextLabel(r: { stage: string; ownerId?: string | null; waitingSince: number | null; nextDueAt: number | null; lostAt?: number | null }) {
  if (r.lostAt) return { text: 'Closed', tone: 'quiet' };
  if (r.stage === 'Enrolled') return { text: 'Enrolled', tone: 'quiet' };
  if (r.ownerId === null) return { text: 'Unassigned', tone: 'soon' };
  if (r.waitingSince) return { text: 'Reply due', tone: waitTone(r.waitingSince) };
  return due(r.nextDueAt);
}

export function Students({ me, query }: { me: Me; query: URLSearchParams }) {
  const team = me.role !== 'counsellor';
  const [q, setQ] = useState('');
  const [term, setTerm] = useState('');
  const [filter, setFilter] = useState(query.get('filter') || 'all');
  const [stage, setStage] = useState(query.get('stage') || '');
  const [course, setCourse] = useState('');
  const [college, setCollege] = useState('');
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  useEffect(() => { const t = setTimeout(() => { setTerm(q.trim()); setPage(1); }, 300); return () => clearTimeout(t); }, [q]);
  const params = new URLSearchParams({ page: String(page) });
  if (term) params.set('q', term);
  if (filter !== 'all') params.set('filter', filter);
  if (stage) params.set('stage', stage);
  if (course) params.set('course', course);
  if (college) params.set('college', college);
  const { data, reload } = useData<Data>(`/api/students?${params}`, ['queue']);
  const pick = (set: (v: string) => void) => (v: string) => { set(v); setPage(1); };
  const filters = me.role === 'counsellor' ? [] : me.role === 'lead' ? [['all', 'All'], ['mine', 'Mine'], ['unassigned', 'Unassigned']] : [['all', 'All'], ['unassigned', 'Unassigned']];
  const assign = async (r: Row, to: Person) => {
    try { await api('POST', '/api/assign', { studentId: r.id, userId: to.id }); toast(`${r.name} is now with ${to.name}.`); reload(); } catch (e) { toast(explain(e)); }
  };

  return (
    <section className="view">
      <div className="head">
        <h1><Tile />Students {data && <span className="num">{data.total.toLocaleString('en-IN')}</span>}</h1>
        <div className="acts"><button className="btn primary" onClick={() => setAdding(true)}><Plus className="ic" />Add student</button></div>
      </div>
      <div className="filters">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or full number" aria-label="Search students" /></label>
        {filters.length > 0 && <div className="seg">{filters.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => pick(setFilter)(id)}>{label}</button>)}</div>}
        <Pick label="Stage" value={stage} onChange={pick(setStage)} options={[['', 'All stages'], ...STAGES.map((s) => [s, s] as const), ['Lost', 'Lost']]} />
        <Pick label="Course" value={course} onChange={pick(setCourse)} options={[['', 'All courses'], ...(data?.courses || []).map((c) => [c, c] as const)]} />
        <Pick label="College" value={college} onChange={pick(setCollege)} options={[['', 'All colleges'], ...(data?.colleges || []).map((c) => [c, c] as const)]} />
      </div>
      <div className="card scroll">
        {data && data.rows.length === 0 ? <div className="empty"><b>No students found</b>Try a different name, or clear the filters.</div> : (
          <table className={cx('tbl', team && 'wide')}>
            <thead><tr><th>Student</th><th>Phone</th><th>Stage</th>{team && <th>Owner</th>}<th>Source</th><th>Last contact</th><th>Next step</th></tr></thead>
            <tbody>{data?.rows.map((r) => { const n = nextLabel(r); return (
              <tr key={r.id} className="go" onClick={() => openFrom(data.rows.map((x) => x.id), r.id, 'students')}>
                <td><span className="cell-id"><Avatar name={r.name} /><span><b>{r.name}</b><small>{[r.course || 'Course not set', r.college].filter(Boolean).join(' · ')}</small></span></span></td>
                <td className="mono t">{r.phone || '–'}</td>
                <td>{r.lostAt ? <span className="pill lost" title={`Lost at ${r.stage}`}>Lost</span> : <Stage stage={r.stage} />}</td>
                {team && <td><OwnerPick ownerId={r.ownerId} ownerName={r.ownerName} people={data.assignees} onPick={(p) => assign(r, p)} /></td>}
                <td><span className="owner"><ChannelIcon channel={sourceChannel(r.source)} />{r.source || '–'}</span></td>
                <td className="t num">{ago(r.lastContactAt || r.createdAt)}</td>
                <td className={cx('next', n.tone)} title={n.text}>{n.text}</td>
              </tr>
            ); })}</tbody>
          </table>
        )}
        {data && data.total > 0 && <Pages page={data.page} pages={data.pages} total={data.total} noun="students" onPage={setPage} />}
      </div>
      {adding && <AddStudent courses={data?.courses || []} colleges={data?.colleges || []} onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); reload(); go(`/student/${id}`); }} />}
    </section>
  );
}

const SOURCES = ['Phone call', 'Walk-in', 'Referral', 'Education fair', 'School visit'];

export function AddStudent({ courses, colleges, onClose, onDone }: { courses: string[]; colleges: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const [f, setF] = useState({ name: '', phone: '', email: '', course: '', college: '', source: SOURCES[0], consent: false });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ id?: string; existing: boolean }>('POST', '/api/students', f);
      // A match the caller cannot open comes back without an id, so nothing about that record is disclosed.
      if (!r.id) { setError('This number or email is already on file with another counsellor. Ask your team lead to assign it to you.'); setBusy(false); return; }
      if (r.existing) toast('This number is already on file. Opening the existing record.');
      onDone(r.id);
    } catch (err) { setError(explain(err)); setBusy(false); }
  };
  return (
    <Dialog title="Add student" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <Field label="Full name"><input value={f.name} onChange={set('name')} required minLength={2} autoFocus /></Field>
          <div className="two">
            <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" pattern="[0-9 +\-]{10,15}" required /></Field>
            <Field label="Email (optional)"><input type="email" value={f.email} onChange={set('email')} /></Field>
          </div>
          <div className="two">
            <CourseField label="Course" courses={courses} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
            <CollegeField label="College of interest" colleges={colleges} value={f.college} onChange={(college) => setF((x) => ({ ...x, college }))} />
          </div>
          <SelectField label="Source" value={f.source} onChange={(source) => setF((x) => ({ ...x, source }))} options={SOURCES.map((s) => [s, s] as const)} />
          <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => setF((x) => ({ ...x, consent: e.target.checked }))} />The student agreed to be contacted about admissions.</label>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.consent}>Add student</button></div>
      </form>
    </Dialog>
  );
}
