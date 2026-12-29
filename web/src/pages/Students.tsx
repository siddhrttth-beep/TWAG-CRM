import { Plus, Search } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, ApiError, explain, keeping, newKey, recall } from '../lib/api';
import { ago, due, sourceChannel, STAGES, waitTone } from '../lib/fmt';
import { backoff, passing } from '../lib/net';
import { Avatar, ChannelIcon, CollegeField, CourseField, cx, Dialog, Field, go, OwnerPick, Pages, type Person, Pick, SelectField, Stage, Tile, toast, plainClick, useAction, useOpen, Waiting } from '../lib/ui';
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

// ── Pieces the working screens share ─────────────────────────────────────────────────────────────────────────────

/** Something wrong with what was typed, found before anything is sent. Its words are shown as they are, beside `field`. */
export class Problem extends Error {
  field: string;
  constructor(text: string, field = '') { super(text); this.field = field; }
}

/**
 * A form's save. It runs one at a time, and when it fails the reason stays on the form beside what was typed, until the
 * next try. `fail.code` is the server's code and `fail.field` the field a Problem named, so a form can put the reason
 * next to the box it is about.
 */
export function useSave<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const [fail, setFail] = useState<{ text: string; code: string; field: string } | null>(null);
  const [run, busy] = useAction(async (...args: A) => {
    setFail(null);
    try { await fn(...args); }
    catch (e) {
      setFail(e instanceof Problem ? { text: e.message, code: '', field: e.field } : { text: explain(e), code: e instanceof ApiError ? e.code : '', field: '' });
      throw e;
    }
  }, { quiet: true });
  return [run, busy, fail] as const;
}

/**
 * The `once` key of a form. Every send of the same entry carries the same key, so a second click, or a retry after an
 * answer that never arrived, is carried out a single time. Changing the entry makes a new key: a corrected entry is a
 * new one, not a repeat of the first. `renew` after a save that went through, when the form stays open.
 */
export function useEntryKey(entry: unknown): [key: string, renew: () => void] {
  const now = JSON.stringify(entry);
  const held = useRef<{ entry: string; key: string } | null>(null);
  if (!held.current || held.current.entry !== now) held.current = { entry: now, key: newKey() };
  const [, redraw] = useState(0);
  const renew = useCallback(() => { held.current = null; redraw((n) => n + 1); }, []);
  return [held.current.key, renew];
}

/** A mobile number the way it is kept: ten digits, once any +91 or leading 0 is taken off. Spaces and dashes are ignored. */
export const mobileDigits = (typed: string) => {
  const d = typed.replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
};
/** Stops anything that is not a ten-digit number before it is sent, with the words the server uses for the same refusal. */
export function checkMobile(typed: string) {
  if (/[^\d\s+()-]/.test(typed) || mobileDigits(typed).length !== 10) throw new ApiError(400, 'bad_phone');
}

export type Hit = { id: string; name: string; course: string | null; stage: string };
const NO_HITS: Hit[] = [];
const SEARCH_WAIT_MS = 500; // every search is written to the access log, so wait for a pause in the typing
/**
 * Finds students by name while someone types, for quick search and the session dialog. Nothing is asked until there
 * are two characters and the typing has paused, and only the answer to what is in the box now is ever shown.
 * `state` is 'short' (keep typing), 'searching', 'ready' or 'failed'. While a longer version of the same name is being
 * looked up, the hits for the shorter one stay; any other change clears them.
 */
export function useStudentSearch(typed: string, off = false) {
  const term = off ? '' : typed.trim();
  const [found, setFound] = useState<{ term: string; rows: Hit[] } | null>(null);
  const [failed, setFailed] = useState<{ term: string; error: unknown } | null>(null);
  const [again, setAgain] = useState(0);
  const wait = useRef(SEARCH_WAIT_MS);
  const held = useRef(found);
  held.current = found;
  useEffect(() => {
    if (term.length < 2 || held.current?.term === term) return; // too short, or typed back to the answer already here
    let live = true; // false once the box has changed, so a slow answer to an earlier question is dropped
    const t = setTimeout(() => {
      api<{ rows: Hit[] }>('GET', `/api/students?${new URLSearchParams({ q: term })}`).then(
        (r) => { if (live) { setFound({ term, rows: r.rows }); setFailed(null); } },
        (error) => { if (live) setFailed({ term, error }); },
      );
    }, wait.current);
    wait.current = SEARCH_WAIT_MS;
    return () => { live = false; clearTimeout(t); };
  }, [term, again]);
  const retry = useCallback(() => { wait.current = 0; setFailed(null); setAgain((n) => n + 1); }, []);
  if (term.length < 2) return { state: 'short' as const, rows: NO_HITS, error: null, retry };
  if (failed?.term === term) return { state: 'failed' as const, rows: NO_HITS, error: failed.error, retry };
  if (found?.term === term) return { state: 'ready' as const, rows: found.rows, error: null, retry };
  return { state: 'searching' as const, rows: found && term.startsWith(found.term) ? found.rows : NO_HITS, error: null, retry };
}

// ── The list ─────────────────────────────────────────────────────────────────────────────────────────────────────

// Every fetch of a page is written to the access log and counts towards the paging limit, so the list reloads only
// when something may have changed, and never in bursts.
const QUIET_MS = 2_000; // after a live update, wait for the rest of the burst
const APART_MS = 15_000; // live updates reload the page at most this often
const OLD_MS = 5 * 60_000; // back on the tab with nothing heard meanwhile: reload only a page older than this

/**
 * One page of the list. `data` is the last page that arrived, which while a new search or filter is on its way is
 * still the one before it; `fresh` says whether it is the page asked for, and `error` why that page could not be had.
 * A page seen a moment ago is shown at once when the list is opened again, and refreshed behind. A page the server did
 * not answer for is asked for again by itself, further apart each time, while the list is open.
 */
function usePage(url: string) {
  const [got, setGot] = useState<{ url: string; data: Data } | null>(() => { const data = recall<Data>(url); return data && { url, data }; });
  const [failed, setFailed] = useState<{ url: string; error: unknown } | null>(null);
  const want = useRef(url);
  want.current = url;
  const asked = useRef(0); // when this page was last asked for
  const dirty = useRef(false); // something may have changed since then
  const again = useRef({ timer: 0, tries: 0 });
  const ask = useCallback((byItself = false): Promise<void> => {
    clearTimeout(again.current.timer);
    asked.current = Date.now();
    dirty.current = false;
    if (!byItself) setFailed(null); // someone asked: the placeholder shows until it is answered
    const turn = asked.current;
    const keep = keeping();
    return api<Data>('GET', url).then(
      (data) => {
        keep(url, data);
        if (want.current !== url) return;
        again.current.tries = 0;
        setGot({ url, data });
        setFailed(null);
      },
      (error) => {
        if (want.current !== url) return;
        dirty.current = true;
        setFailed({ url, error });
        if (passing(error)) again.current.timer = window.setTimeout(() => { if (want.current === url && asked.current === turn) ask(true); }, backoff(again.current.tries++, 2000, 15_000));
      },
    );
  }, [url]);
  const load = useCallback(() => ask(), [ask]);
  useEffect(() => {
    again.current.tries = 0;
    const data = recall<Data>(url);
    if (data) setGot({ url, data });
    ask();
  }, [ask]);
  useEffect(() => () => { want.current = ''; clearTimeout(again.current.timer); }, []);
  useEffect(() => {
    let timer = 0;
    const seen = () => document.visibilityState === 'visible';
    const soon = (quiet: number) => {
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        if (!dirty.current || !seen()) return; // reloaded meanwhile, or nobody is looking: the return to the tab picks it up
        if (Date.now() - asked.current < APART_MS) soon(0); else load();
      }, Math.max(quiet, asked.current + APART_MS - Date.now()));
    };
    // `queue` is every change to who is in the list and what their row says; `reset` is the demo data being rebuilt.
    const onEvent = (e: Event) => {
      const name = (e as CustomEvent).detail?.event;
      if (name === 'resync') return void ask(true); // the connection was away: whatever changed meanwhile was not heard
      if (name !== 'queue' && name !== 'reset') return;
      dirty.current = true;
      if (seen()) soon(QUIET_MS);
    };
    const onShow = () => {
      if (!seen()) return;
      if (Date.now() - asked.current > OLD_MS) dirty.current = true;
      if (dirty.current) soon(0);
    };
    window.addEventListener('educrm', onEvent);
    document.addEventListener('visibilitychange', onShow);
    return () => { clearTimeout(timer); window.removeEventListener('educrm', onEvent); document.removeEventListener('visibilitychange', onShow); };
  }, [load]);
  const fresh = got?.url === url;
  return { data: got?.data ?? null, fresh, error: failed?.url === url && !fresh ? failed.error : null, reload: load };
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
  const [adding, setAdding, closeAdding] = useOpen(false);
  const typed = q.trim().length >= 2 ? q.trim() : ''; // one letter matches almost everyone: it is not a search yet
  useEffect(() => {
    if (typed === term) return;
    const t = setTimeout(() => { setTerm(typed); setPage(1); }, SEARCH_WAIT_MS);
    return () => clearTimeout(t);
  }, [typed, term]);
  const params = new URLSearchParams({ page: String(page) });
  if (term) params.set('q', term);
  if (filter !== 'all') params.set('filter', filter);
  if (stage) params.set('stage', stage);
  if (course) params.set('course', course);
  if (college) params.set('college', college);
  const list = usePage(`/api/students?${params}`);
  const { data, reload } = list;
  // The rows on screen. A page that could not be loaded shows the reason, never the rows of the search before it, and
  // an empty page is only called empty once it is the page that was asked for.
  // The last student of the last page was handed on or filtered out: show the page that is now the last.
  useEffect(() => { if (data && list.fresh && data.page > Math.max(1, data.pages)) setPage(Math.max(1, data.pages)); }, [data, list.fresh]);
  const shown = list.error || (data && !list.fresh && data.rows.length === 0) ? null : data;
  const pick = (set: (v: string) => void) => (v: string) => { set(v); setPage(1); };
  const filters = me.role === 'counsellor' ? [] : me.role === 'lead' ? [['all', 'All'], ['mine', 'Mine'], ['unassigned', 'Unassigned']] : [['all', 'All'], ['unassigned', 'Unassigned']];

  return (
    <section className="view">
      <div className="head">
        <h1><Tile />Students {shown && <span className="num">{shown.total.toLocaleString('en-IN')}</span>}</h1>
        <div className="acts"><button className="btn primary" onClick={() => setAdding(true)}><Plus className="ic" />Add student</button></div>
      </div>
      <div className="filters">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name or full number" aria-label="Search students" maxLength={60} /></label>
        {filters.length > 0 && <div className="seg">{filters.map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => pick(setFilter)(id)}>{label}</button>)}</div>}
        <Pick label="Stage" value={stage} onChange={pick(setStage)} options={[['', 'All stages'], ...STAGES.map((s) => [s, s] as const), ['Lost', 'Lost']]} />
        <Pick label="Course" value={course} onChange={pick(setCourse)} options={[['', 'All courses'], ...(data?.courses || []).map((c) => [c, c] as const)]} />
        <Pick label="College" value={college} onChange={pick(setCollege)} options={[['', 'All colleges'], ...(data?.colleges || []).map((c) => [c, c] as const)]} />
        {q.trim().length === 1 && <span className="sub filter-note">Type at least two letters to search.</span>}
      </div>
      <div className="card scroll">
        <Waiting of={{ data: shown, error: list.error, reload }} what="the students list" />
        {shown && (shown.rows.length === 0 ? <div className="empty"><b>No students found</b>Try a different name, or clear the filters.</div> : (
          <table className={cx('tbl', team && 'wide')} aria-busy={!list.fresh || typed !== term}>
            <thead><tr><th>Student</th><th>Phone</th><th>Stage</th>{team && <th>Owner</th>}<th>Source</th><th>Last contact</th><th>Next step</th></tr></thead>
            <tbody>{shown.rows.map((r) => { const n = nextLabel(r); return (
              <tr key={r.id} className="go" onClick={() => openFrom(shown.rows.map((x) => x.id), r.id, 'students')}>
                <td><span className="cell-id"><Avatar name={r.name} /><span><a className="plain" href={`#/student/${r.id}`} onClick={plainClick}><b>{r.name}</b></a><small>{[r.course || 'Course not set', r.college].filter(Boolean).join(' · ')}</small></span></span></td>
                <td className="mono t">{r.phone || '–'}</td>
                <td>{r.lostAt ? <span className="pill lost" title={`Lost at ${r.stage}`}>Lost</span> : <Stage stage={r.stage} />}</td>
                {team && <OwnerCell r={r} people={shown.assignees} onDone={reload} />}
                <td><span className="owner"><ChannelIcon channel={sourceChannel(r.source)} />{r.source || '–'}</span></td>
                <td className="t num">{ago(r.lastContactAt || r.createdAt)}</td>
                <td className={cx('next', n.tone)} title={n.text}>{n.text}</td>
              </tr>
            ); })}</tbody>
          </table>
        ))}
        {shown && shown.total > 0 && <Pages page={shown.page} pages={shown.pages} total={shown.total} noun="students" onPage={setPage} />}
      </div>
      {adding && <AddStudent courses={data?.courses || []} colleges={data?.colleges || []} onClose={closeAdding} onDone={(id) => { if (closeAdding()) go(`/student/${id}`); else { toast('That student was added.'); reload(); } }} />}
    </section>
  );
}

/** Who has the student. A team lead or manager hands them on from here; each row saves by itself, one change at a time. */
function OwnerCell({ r, people, onDone }: { r: Row; people?: Person[]; onDone: () => void }) {
  const [assign, busy] = useAction(async (to: Person) => {
    await api('POST', '/api/assign', { studentId: r.id, userId: to.id });
    toast(`${r.name} is now with ${to.name}.`);
    onDone();
  });
  return <td aria-busy={busy}><OwnerPick ownerId={r.ownerId} ownerName={r.ownerName} people={people} onPick={assign} /></td>;
}

const SOURCES = ['Phone call', 'Walk-in', 'Referral', 'Education fair', 'School visit'];

export function AddStudent({ courses, colleges, onClose, onDone }: { courses: string[]; colleges: string[]; onClose: () => void; onDone: (id: string) => void }) {
  const [f, setF] = useState({ name: '', phone: '', email: '', course: '', college: '', source: SOURCES[0], consent: false });
  const [onFile, setOnFile] = useState(false);
  const [once, renew] = useEntryKey(f);
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const [save, busy, fail] = useSave(async () => {
    setOnFile(false);
    checkMobile(f.phone);
    const r = await api<{ id?: string; existing: boolean }>('POST', '/api/students', { ...f, phone: mobileDigits(f.phone), once });
    // A match the caller cannot open comes back without an id, so nothing about that record is disclosed. That was an
    // answer, so the next try, with another number, is a new entry.
    if (!r.id) { renew(); setOnFile(true); return; }
    if (r.existing) toast('This number is already on file. Opening the existing record.');
    onDone(r.id);
  });
  const phoneError = fail?.code === 'bad_phone' ? fail.text : '';
  return (
    <Dialog title="Add student" onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save(); }}>
        <div className="dialog-b">
          <Field label="Full name"><input value={f.name} onChange={set('name')} required minLength={2} maxLength={80} autoFocus /></Field>
          <div className="two">
            <Field label="Mobile number"><input value={f.phone} onChange={set('phone')} inputMode="numeric" maxLength={20} required aria-invalid={!!phoneError || undefined} />{phoneError && <small className="err" role="alert">{phoneError}</small>}</Field>
            <Field label="Email (optional)"><input type="email" value={f.email} onChange={set('email')} maxLength={120} /></Field>
          </div>
          <div className="two">
            <CourseField label="Course" courses={courses} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
            <CollegeField label="College of interest" colleges={colleges} value={f.college} onChange={(college) => setF((x) => ({ ...x, college }))} />
          </div>
          <SelectField label="Source" value={f.source} onChange={(source) => setF((x) => ({ ...x, source }))} options={SOURCES.map((s) => [s, s] as const)} />
          <label className="check"><input type="checkbox" checked={f.consent} onChange={(e) => setF((x) => ({ ...x, consent: e.target.checked }))} />The student agreed to be contacted about admissions.</label>
          {onFile && <p className="err" role="alert">This number or email is already on file with another counsellor. Ask your team lead to assign it to you.</p>}
          {fail && !phoneError && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !f.consent} aria-busy={busy}>{busy ? 'Adding…' : 'Add student'}</button></div>
      </form>
    </Dialog>
  );
}
