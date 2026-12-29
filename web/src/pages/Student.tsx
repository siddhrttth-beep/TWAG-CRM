import { ArrowUp, ArrowUpRight, MessagesSquare, ChevronDown, ChevronLeft, ChevronUp, CircleSlash, Clock, Ellipsis, FileText, Lock, PenLine, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Plus, Video } from 'lucide-react';
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { Me } from '../App';
import { api, ApiError, explain, serverNow, useData } from '../lib/api';
import { at, CHANNEL, clock, dateShort, dayLabel, dayStart, due, KIND, parts, rupees, shortDate, STAGES } from '../lib/fmt';
import { Avatar, ChannelIcon, CollegeField, CourseField, cx, Dialog, Field, go, Menu, OwnerPick, Pick, SelectField, toast, Stage, useAction, useOnce, useOpen, Waiting, type Person } from '../lib/ui';
import { EscalateDialog, EscalationNote, type EscalationInfo } from './Escalations';
import { SessionDialog } from './Session';
import { Problem, useEntryKey, useSave } from './Students';

type Item = { id: string; channel: string; direction: 'in' | 'out' | 'internal'; kind: string; body: string; meta: Record<string, any>; status: string | null; at: number; actor: string | null };
type Rec = {
  id: string; name: string; course: string | null; college: string | null; collegeAdvised: string | null; lostAt: number | null; lostReason: string | null; stage: string; ownerId: string | null; ownerName: string | null; source: string | null; phone: string | null; email: string | null;
  intake: string | null; city: string | null; language: string | null; bestTime: string | null; marks: string | null; campaign: string | null;
  nextStep: string | null; nextDueAt: number | null; waitingChannel: string | null; lastChannel: string | null;
  consent: { purpose: string | null; at: number | null; channels: string[] };
};
type Payment = { id: string; amount: number; kind: string; mode: string; note: string | null; at: number; voidedAt: number | null; byName: string | null };
type Fees = { quoted: number | null; received: number; payments: Payment[]; kinds: string[]; modes: string[]; canVoid: boolean };
type Data = { reveal?: { can: boolean; left: number | null; seconds?: number }; fees: Fees; courses: string[]; colleges: string[]; lostReasons: string[]; student: Rec; timeline: Item[]; earlier?: string | null; call?: { id: string; started: number } | null; upcoming: { id: string; kind: string; startAt: number; minutes: number; status: string }[]; viewers: number; chatLive: boolean; assignees?: Person[]; escalation?: EscalationInfo };

const TEMPLATES = [
  ['Fee structure', 'Hello {name}, here is the fee structure for {course}. Tell me if you would like a call to go through it.'],
  ['Campus visit', 'Hello {name}, you are welcome to visit the campus. Which day this week suits you?'],
  ['Documents', 'Hello {name}, to complete your application we need your Class 12 marksheet and a photo ID.'],
  ['Deadline reminder', 'Hello {name}, a reminder that applications for {course} close soon. Can I help with anything?'],
];
const WHEN = [['Today, 5 PM', 0, 17], ['Tomorrow', 1, 10], ['In 3 days', 3, 10], ['Next week', 7, 10]] as const;
/** The instant the office clock shows `hour`, `days` days from today. */
const dueAt = (days: number, hour: number) => { const p = parts(Date.now()); return at(p.year, p.month, p.day + days, hour); };
/** The due times on offer. 'Today, 5 PM' goes at 4:30 PM office time: after that it would be overdue almost as soon as it was saved. */
const dueChoices = () => { const p = parts(Date.now()); return p.hour * 60 + p.minute >= 16 * 60 + 30 ? WHEN.slice(1) : WHEN; };
// The longest text the server keeps in each box, and the largest amount it takes.
const MAX = { message: 4000, note: 2000, callNotes: 2000, visit: 500, reason: 200, voidReason: 120 };
const MAX_RUPEES = 50_000_000;
/** An amount as typed, without the commas and spaces people put in. It is good when it is whole rupees from 1 to the most the server takes. */
const amountOf = (typed: string) => typed.replace(/[,\s]/g, '');
const goodAmount = (typed: string) => /^\d+$/.test(amountOf(typed)) && Number(amountOf(typed)) >= 1 && Number(amountOf(typed)) <= MAX_RUPEES;
const mins = (sec: number) => (sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} sec`);
const STATUS: Record<string, string> = { waiting: 'Waiting for the visitor', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered' };

/** `forbidden` is the server saying this student, or this action, is not theirs. */
const notTheirs = (e: unknown) => e instanceof ApiError && e.status === 403 && e.code === 'forbidden';
/**
 * Asks for the record again. Every save on the record can reach it without being handed it. Given a refusal, the
 * record says it once it has been read again, unless the student has changed hands and the way back says that instead.
 */
const Refresh = createContext<(refused?: unknown) => void>(() => {});
/**
 * A save from a dialog on the record. When the server refuses it, or no longer knows the record, the record is asked
 * for again: it may have changed hands or been erased while it was open, and the screen then follows what comes back.
 */
function useGuarded<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const refresh = useContext(Refresh);
  return async (...args: A) => {
    try { await fn(...args); }
    catch (e) { if (e instanceof ApiError && (e.status === 403 || e.status === 404)) refresh(); throw e; }
  };
}
/**
 * A change made on the record itself, outside a dialog: a failure is one toast. "Not theirs" is left for the record
 * to say, so a student who has changed hands gets one line and not two.
 */
function useChange<A extends unknown[]>(fn: (...args: A) => Promise<unknown>) {
  const refresh = useContext(Refresh);
  return useAction(async (...args: A) => {
    try { await fn(...args); }
    catch (e) {
      if (notTheirs(e)) refresh(e);
      else { if (e instanceof ApiError && e.status === 404) refresh(); toast(explain(e)); }
      throw e;
    }
  }, { quiet: true });
}

type Queue = { ids: string[]; from: string };
const backTo = (q: Queue) => (q.from === 'today' ? ['Today', '/today'] : ['Students', '/students']);

/** The bar above a record: the way back, the record's own actions, and the step to the next student in the list it was opened from. */
function Head({ id, queue, children }: { id: string; queue: Queue; children?: ReactNode }) {
  const pos = queue.ids.indexOf(id);
  const back = backTo(queue);
  return (
    <div className="head">
      <a className="back" href={`#${back[1]}`}><ChevronLeft className="ic" />{back[0]}</a>
      <span className="sp" />
      <span className="btn-row">{children}</span>
      {pos >= 0 && queue.ids.length > 1 && (
        <div className="pager"><span className="num">{pos + 1} of {queue.ids.length}</span>
          <button className="btn sm icon" aria-label="Previous student" disabled={pos === 0} onClick={() => go(`/student/${queue.ids[pos - 1]}`)}><ChevronUp className="ic" /></button>
          <button className="btn sm icon" aria-label="Next student" disabled={pos === queue.ids.length - 1} onClick={() => go(`/student/${queue.ids[pos + 1]}`)}><ChevronDown className="ic" /></button>
        </div>
      )}
    </div>
  );
}

export function Student({ me, id }: { me: Me; id: string }) {
  const rec = useData<Data>(`/api/students/${id}`, ['interaction'], (d) => d.studentId === id);
  const { data, error, reload } = rec;
  const queue = useMemo(() => { try { return JSON.parse(sessionStorage.getItem('queue') || '') as Queue; } catch { return { ids: [], from: 'students' }; } }, []);
  // Only `forbidden` means the student is not theirs to open; any other refusal is a failed load.
  const refusedHere = notTheirs(error);
  // The record was open and now belongs to someone else: back to the list it was opened from, with one line saying why.
  const name = data?.student.name;
  const handedOn = !!data && refusedHere;
  useEffect(() => { if (handedOn) { toast(`${name} is now assigned to someone else.`); go(backTo(queue)[1]); } }, [handedOn]);
  // A change the server refused while the student is still theirs: said in the server's words, after the reload has shown which it is.
  const refused = useRef<unknown>(null);
  const refresh = useCallback((e?: unknown) => { if (e) refused.current = e; reload(); }, [reload]);
  useEffect(() => { const e = refused.current; refused.current = null; if (e && !handedOn) toast(explain(e)); }, [data, error]);

  // Only a 404 means the record is gone, and then nothing of it stays on screen. Any other failure says what failed.
  if (error?.status === 404) return <section className="view"><Head id={id} queue={queue} /><div className="card empty"><b>Student not found</b>The record may have been removed.</div></section>;
  if (!data) {
    return (
      <section className="view"><Head id={id} queue={queue} />
        {refusedHere ? <div className="card empty"><b>This student is assigned to someone else</b>The attempt was logged.</div> : <div className="card"><Waiting of={rec} what="this student's record" /></div>}
      </section>
    );
  }
  return <Refresh.Provider value={refresh}><Record me={me} id={id} data={data} reload={reload} queue={queue} /></Refresh.Provider>;
}

function Record({ me, id, data, reload, queue }: { me: Me; id: string; data: Data; reload: () => Promise<void>; queue: Queue }) {
  const [dialog, setDialog, closeDialog] = useOpen<'' | 'session' | 'visit' | 'consent' | 'erase' | 'enquiry' | 'lost' | 'pay' | 'escalate'>('');
  const [more, setMore] = useState(false); // the rest of the enquiry, and the privacy card, open on request
  const [privacy, setPrivacy] = useState(false);
  const s = data.student;
  const stageIndex = STAGES.indexOf(s.stage);
  const patch = (body: object) => api('PATCH', `/api/students/${id}`, body).then(reload);
  // Changes made with one click. Nothing typed can be lost, so a failure is a toast and the record stays as it was.
  const [move, moving] = useChange((stage: string) => patch({ stage }));
  const [reopen, reopening] = useChange(() => patch({ reopen: true }));
  const [assign, assigning] = useChange(async (p: Person) => {
    await api('POST', '/api/assign', { studentId: s.id, userId: p.id });
    toast(`${s.name} is now with ${p.name}.`);
    reload();
  });

  return (
    <section className="view fit">
      <Head id={id} queue={queue}>
        <a className="btn sm" href={`#/messages?student=${id}&name=${encodeURIComponent(s.name)}`} title="Share this record with a colleague in Messages"><MessagesSquare className="ic" /><span className="lbl">Discuss</span></a>
        {data.escalation?.canRaise && <button className="btn sm" onClick={() => setDialog('escalate')} title={`Escalate to ${data.escalation.to}`}><ArrowUp className="ic" /><span className="lbl">Escalate</span></button>}
      </Head>
      <div className="record">
        <div className="col">
          <div className="card id">
            <div className="id-top"><Avatar name={s.name} size="lg" /><div><h1>{s.name}</h1><p className="sub">{[s.course, s.city].filter(Boolean).join(' · ') || 'Course not set'}</p></div></div>
            <div className={cx('steps', !!s.lostAt && 'closed')} data-stage={s.stage} aria-label={`Stage ${stageIndex + 1} of 6`}>{STAGES.map((x, i) => <i key={x} className={cx(i <= stageIndex && 'f')} />)}</div>
            <div className="id-row" aria-busy={moving || assigning}>
              <Menu button={(open) => <button className="pill" data-stage={s.stage} disabled={moving} onClick={open}><i className="sdot" />{s.stage}<ChevronDown className="ic" /></button>}>
                {(close) => (<>
                  {STAGES.map((x) => <button key={x} role="menuitemradio" aria-checked={x === s.stage} onClick={() => { close(); if (x !== s.stage) move(x); }}><Stage stage={x} dot />{x}</button>)}
                  {!s.lostAt && s.stage !== 'Enrolled' && <><hr /><button onClick={() => { close(); setDialog('lost'); }}><CircleSlash className="ic" />Close as lost…</button></>}
                </>)}
              </Menu>
              <OwnerPick ownerId={s.ownerId} ownerName={s.ownerName} people={data.assignees} onPick={assign} />
            </div>
            {s.lostAt && <div className="closed-note"><span><b>Closed as lost</b>{s.lostReason} · {dateShort(s.lostAt)}</span><button className="btn sm" disabled={reopening} aria-busy={reopening} onClick={() => reopen()}>{reopening ? 'Reopening…' : 'Reopen'}</button></div>}
          </div>
          <div className="card">
            <div className="card-h">Contact</div>
            <div className="card-b"><dl className="props">
              <dt>Phone</dt><dd><Masked value={s.phone} field="phone" id={id} reveal={data.reveal} /></dd>
              <dt>Email</dt><dd><Masked value={s.email} field="email" id={id} reveal={data.reveal} /></dd>
              <dt>Language</dt><dd>{s.language || '–'}</dd>
              <dt>Best time</dt><dd>{s.bestTime || '–'}</dd>
            </dl></div>
          </div>
          <div className="card">
            <div className="card-h">Enquiry<button className="btn ghost sm icon" aria-label="Edit the enquiry" title="Edit" onClick={() => setDialog('enquiry')}><PenLine className="ic" /></button></div>
            <div className="card-b"><dl className="props wrap">
              <dt>Course</dt><dd>{s.course || '–'}</dd>
              <dt>College</dt><dd title={s.college || undefined}>{s.college || '–'}</dd>
              <dt>Advised</dt><dd title={s.collegeAdvised || undefined}>{s.collegeAdvised || '–'}</dd>
              <dt>Intake</dt><dd>{s.intake || '–'}</dd>
              <dt>Source</dt><dd>{s.source || '–'}</dd>
              {more && <>
                {s.campaign && <><dt>Campaign</dt><dd title={s.campaign}>{s.campaign}</dd></>}
                <dt>Class 12</dt><dd>{s.marks || '–'}</dd>
              </>}
            </dl>
            <button type="button" className="link more" aria-expanded={more} onClick={() => setMore(!more)}>{more ? 'Show less' : 'Show all'}</button></div>
          </div>
        </div>

        <Conversation me={me} data={data} id={id} reload={reload} onVisit={() => setDialog('visit')} />

        <div className="col">
          <EscalationNote info={data.escalation} name={s.name} onChange={reload} />
          <NextStep s={s} patch={patch} />
          <div className="card">
            <div className="card-h">Upcoming <button className="btn ghost sm icon" aria-label="Schedule a session" onClick={() => setDialog('session')}><Plus className="ic" /></button></div>
            <div className="card-b">
              {data.upcoming.length === 0 && <p className="sub">Nothing booked.</p>}
              {data.upcoming.map((a) => (
                <a className="slot" href="#/calendar" key={a.id}><span className="tile"><ChannelIcon channel={a.kind} /></span><span><b>{KIND[a.kind]}</b><small>{shortDate(a.startAt)} · {clock(a.startAt)} · {a.minutes} min</small></span></a>
              ))}
            </div>
          </div>
          <FeesCard fees={data.fees} onPay={() => setDialog('pay')} onQuote={() => setDialog('enquiry')} />
          <div className="card">
            <button type="button" className="card-h fold-h" aria-expanded={privacy} onClick={() => setPrivacy(!privacy)}>Privacy <span>{s.consent.at ? 'Consent given' : 'Consent not recorded'}</span><ChevronDown className="ic" /></button>
            {privacy && <div className="card-b">
              <dl className="props" style={{ marginBottom: 12 }}>
                <dt>Consent</dt><dd>{s.consent.at ? `Given ${dateShort(s.consent.at)}` : 'Not recorded'}</dd>
                <dt>Channels</dt><dd>{s.consent.channels.length ? <span className="consent">{['call', 'whatsapp', 'sms', 'email'].filter((c) => s.consent.channels.includes(c)).map((c) => <span key={c} title={CHANNEL[c]}><ChannelIcon channel={c} /></span>)}</span> : 'None'}</dd>
                <dt>Viewed by</dt><dd>{data.viewers} {data.viewers === 1 ? 'person' : 'people'} this week</dd>
              </dl>
              <div className="link-row-wrap">
                <button className="link" onClick={() => setDialog('consent')}>Edit consent</button>
                {me.role !== 'counsellor' && <a className="link" href={`#/access-log?q=${encodeURIComponent(s.name)}`}>Access log<ArrowUpRight className="ic" /></a>}
                {me.role === 'manager' && <button className="link danger-link" onClick={() => setDialog('erase')}>Erase on request</button>}
              </div>
            </div>}
          </div>
        </div>
      </div>
      {dialog === 'session' && <SessionDialog student={s} onClose={closeDialog} onDone={() => { closeDialog(); reload(); }} />}
      {dialog === 'visit' && <VisitDialog id={id} onClose={closeDialog} />}
      {dialog === 'consent' && <ConsentDialog id={id} channels={s.consent.channels} onClose={closeDialog} />}
      {dialog === 'erase' && <EraseDialog id={id} name={s.name} onClose={closeDialog} />}
      {dialog === 'enquiry' && <EnquiryDialog s={s} fee={data.fees.quoted} courses={data.courses} colleges={data.colleges} onClose={closeDialog} save={patch} />}
      {dialog === 'escalate' && data.escalation && <EscalateDialog studentId={s.id} name={s.name} info={data.escalation} onClose={closeDialog} onDone={() => { closeDialog(); reload(); }} />}
      {dialog === 'lost' && <LostDialog name={s.name} reasons={data.lostReasons} onClose={closeDialog} save={(lost) => patch({ lost })} />}
      {dialog === 'pay' && <PaymentDialog id={id} fees={data.fees} onClose={closeDialog} onDone={() => { closeDialog(); reload(); }} />}
    </section>
  );
}

type Reveal = { can: boolean; left: number | null; seconds?: number };
/** A contact detail. Counsellors only ever see the mask. A team lead can reveal a few a day and a manager whenever needed, each for a stated reason, briefly. */
function Masked({ value, field, id, reveal }: { value: string | null; field: 'phone' | 'email'; id: string; reveal?: Reveal }) {
  const canReveal = !!reveal?.can;
  const seconds = reveal?.seconds ?? 20;
  const [ask, setAsk] = useState(false);
  const [shown, setShown] = useState<{ value: string; ms: number } | null>(null);
  // It goes after the time the server gave with the value, which is the limit the manager set.
  useEffect(() => { if (!shown) return; const t = setTimeout(() => setShown(null), shown.ms); return () => clearTimeout(t); }, [shown]);
  if (!value) return <>–</>;
  if (shown) return <span className="reveal">{shown.value}</span>;
  const inner = <><span className="mono">{value}</span><Lock className="ic" /></>;
  return (
    <span className="masked">
      {canReveal ? <button onClick={() => setAsk(true)} title="Reveal for a stated reason">{inner}</button> : <span className="masked" title="Hidden. Calls and messages go through EduCRM.">{inner}</span>}
      {ask && <RevealDialog id={id} field={field} left={reveal?.left ?? null} seconds={seconds} onClose={() => setAsk(false)} onValue={(r) => { setAsk(false); setShown({ value: r.value, ms: r.hideAfterMs ?? seconds * 1000 }); }} />}
    </span>
  );
}

function RevealDialog({ id, field, left, seconds, onClose, onValue }: { id: string; field: string; left: number | null; seconds: number; onClose: () => void; onValue: (r: { value: string; hideAfterMs?: number }) => void }) {
  const refresh = useContext(Refresh);
  const [reason, setReason] = useState('');
  const [reveal, busy, fail] = useSave(useGuarded(async () => {
    onValue(await api('POST', `/api/students/${id}/reveal`, { field, reason }));
    refresh(); // so the count of reveals left today is right the next time
  }));
  return (
    <Dialog title={`Reveal the ${field === 'phone' ? 'phone number' : 'email address'}`} onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); reveal(); }}>
        <div className="dialog-b">
          <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Fee refund call requested by the parent" minLength={8} maxLength={MAX.reason} required autoFocus /></Field>
          <p className="sub">It shows for {seconds} {seconds === 1 ? 'second' : 'seconds'}. The reveal and your reason go in the access log.{left != null && ` You have ${left} left today.`}</p>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={left === 0 || busy} aria-busy={busy}>{busy ? 'Revealing…' : 'Reveal'}</button></div>
      </form>
    </Dialog>
  );
}

function NextStep({ s, patch }: { s: Rec; patch: (b: object) => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [when, setWhen] = useState<string>(WHEN[1][0]);
  const choices = dueChoices();
  const chosen = choices.find(([label]) => label === when) ?? WHEN[1]; // a choice that is no longer offered falls back to Tomorrow
  const [once, renew] = useEntryKey([text, chosen[0]]);
  const [save, saving, fail] = useSave(useGuarded(async () => {
    const nextDueAt = dueAt(chosen[1], chosen[2]);
    // The form sat open past the time on it: say so, instead of saving a step that is overdue at once.
    if (nextDueAt <= Date.now()) { setWhen(WHEN[1][0]); throw new Problem(`${chosen[0]} has passed. Check the new time and save again.`); }
    await patch({ nextStep: text.trim(), nextDueAt, once });
    setEditing(false);
    setText('');
    renew();
  }));
  const [change, changing] = useChange(patch); // Done and Snooze
  const d = due(s.nextDueAt);
  if (s.stage === 'Enrolled' && !s.nextStep && !editing) return null;
  return (
    <div className="card">
      <div className="card-h">Next step{s.nextStep && !editing && <button className="btn ghost sm icon" aria-label="Edit the next step" onClick={() => { setText(s.nextStep || ''); setEditing(true); }}><PenLine className="ic" /></button>}</div>
      <div className="card-b">
        {s.nextStep && !editing ? (<>
          <p className="task">{s.nextStep}</p>
          <p className={cx('due', d.tone)}><Clock className="ic" />{d.text}{s.nextDueAt && d.text.startsWith('Due ') && !d.text.includes(':') ? `, ${clock(s.nextDueAt)}` : ''}</p>
          <div className="btn-row"><button className="btn sm" disabled={changing} aria-busy={changing} onClick={() => change({ done: true })}>Done</button>
            <Menu button={(open) => <button className="btn sm ghost" disabled={changing} onClick={open}>Snooze</button>}>
              {(close) => WHEN.slice(1).map(([label, days, hour]) => <button key={label} onClick={() => { close(); change({ nextDueAt: dueAt(days, hour) }); }}>{label}</button>)}
            </Menu>
          </div>
        </>) : (
          <form className="next-form" onSubmit={(e: FormEvent) => { e.preventDefault(); save(); }}>
            <input className="input" value={text} onChange={(e) => { setText(e.target.value); setEditing(true); /* a step set by someone else meanwhile does not take the form away */ }} placeholder="What happens next?" maxLength={160} required aria-label="Next step" />
            <div className="btn-row">
              <Pick small label="Due" value={chosen[0]} onChange={setWhen} options={choices.map(([label]) => [label, label] as const)} />
              <span className="sp" />
              {editing && <button type="button" className="btn sm ghost" onClick={() => { setEditing(false); setText(''); }}>Cancel</button>}
              <button className="btn sm primary" disabled={!text.trim() || saving} aria-busy={saving}>{saving ? 'Saving…' : 'Save'}</button>
            </div>
            {fail && <p className="err" role="alert">{fail.text}</p>}
          </form>
        )}
      </div>
    </div>
  );
}

/**
 * The conversation so far. The record brings its newest hundred entries; earlier ones are fetched on request and kept
 * above them. An entry pushed out of the newest hundred by a new one stays on screen once anything earlier is shown,
 * so there is never a gap between the two.
 */
function useHistory(id: string, data: Data, beforeAdding: () => void) {
  const [older, setOlder] = useState<{ rows: Item[]; earlier: string | null } | null>(null);
  const [newest, setNewest] = useState(data.timeline);
  if (newest !== data.timeline) {
    setNewest(data.timeline);
    if (older) {
      const here = new Set([...older.rows, ...data.timeline].map((i) => i.id));
      const from = data.timeline[0]?.at ?? 0;
      const pushedOut = newest.filter((i) => !here.has(i.id) && i.at <= from);
      if (pushedOut.length) setOlder({ ...older, rows: [...older.rows, ...pushedOut] });
    }
  }
  const items = useMemo(() => {
    if (!older) return data.timeline;
    const here = new Set(data.timeline.map((i) => i.id));
    return [...older.rows.filter((i) => !here.has(i.id)), ...data.timeline];
  }, [older, data.timeline]);
  const earlier = older ? older.earlier : data.earlier ?? null;
  const [more, loading] = useChange(async () => {
    const then = data.timeline; // an entry that slips out of the newest hundred while the answer is on its way is kept from here
    const r = await api<{ timeline: Item[]; earlier: string | null }>('GET', `/api/students/${id}?before=${encodeURIComponent(earlier!)}`);
    beforeAdding();
    setOlder((o) => ({ rows: [...r.timeline, ...(o?.rows || then)], earlier: r.earlier }));
  });
  return { items, earlier, more, loading };
}

/** One thread for every channel, and one place to answer on any of them. */
function Conversation({ me, data, id, reload, onVisit }: { me: Me; data: Data; id: string; reload: () => void; onVisit: () => void }) {
  const s = data.student;
  const allowed = (c: string) => s.consent.channels.includes(c);
  const sendable = ['whatsapp', 'sms', 'email', ...(data.chatLive ? ['chat'] : [])];
  const first = [s.waitingChannel, s.lastChannel, 'whatsapp', 'sms', 'email'].find((c) => c && sendable.includes(c) && allowed(c)) || 'note';
  const [channel, setChannel] = useState(first);
  const [text, setText] = useState('');
  const [subject, setSubject] = useState('');
  const [tab, setTab] = useState('all');
  const [placed, setPlaced] = useState<{ id: string; since: number } | null>(null); // the call just started here, until the record brings it
  const [ended, setEnded] = useState<string[]>([]); // calls ended from this page; their row may say "Calling" until the record reloads
  const [notes, setNotes] = useState('');
  const [, setTick] = useState(0);
  const thread = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  // The record names the call this browser has open with the student, so its bar comes back after a reload or a visit
  // to another screen. A colleague's call never shows here.
  const open = data.call && !ended.includes(data.call.id) ? { id: data.call.id, since: data.call.started } : null;
  const call = open ?? placed;
  const callId = call?.id;
  const limit = channel === 'note' ? MAX.note : MAX.message;

  const fromFoot = useRef(0); // where the reader was, measured from the end, while earlier entries are put above
  const { items, earlier, more, loading } = useHistory(id, data, () => { const t = thread.current; if (t) fromFoot.current = t.scrollHeight - t.scrollTop; });
  const newestId = data.timeline.at(-1)?.id;
  useLayoutEffect(() => { const t = thread.current; if (t) t.scrollTop = t.scrollHeight; }, [newestId, tab]);
  useLayoutEffect(() => { const t = thread.current; if (t && fromFoot.current) t.scrollTop = t.scrollHeight - fromFoot.current; fromFoot.current = 0; }, [items]);
  useEffect(() => { if (!callId) return; const t = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(t); }, [callId]);
  useEffect(() => { if (channel === 'chat' && !data.chatLive) setChannel(first); }, [data.chatLive]);

  const [sendKey, renewSend] = useEntryKey([channel, text, subject]);
  const [send, sending] = useChange(async () => {
    if (channel === 'note') await api('POST', `/api/students/${id}/note`, { body: text, once: sendKey });
    else await api('POST', `/api/students/${id}/send`, { channel, body: text, subject: channel === 'email' ? subject || undefined : undefined, once: sendKey });
    setText('');
    setSubject('');
    renewSend();
    reload();
  });
  const submit = async () => { if (!text.trim() || text.length > limit) return; await send(); box.current?.focus(); };
  // While a call from this browser is open the server answers every press with that same call, so none is started twice.
  const [startCall, calling] = useChange(async () => {
    const r = await api<{ id: string; started: number }>('POST', `/api/students/${id}/call`, {});
    setPlaced({ id: r.id, since: r.started });
    setNotes('');
  });
  useEffect(() => { if (placed && data.call?.id === placed.id) setPlaced(null); }, [data, placed]); // from here on the record says whether it is still open
  // The call was closed somewhere else: in another tab, or by the server after some hours. Notes typed here are kept as a note to save.
  const closedElsewhere = () => {
    if (notes.trim()) { setChannel('note'); setText((t) => (t.trim() ? `${t}\n${notes}` : notes)); }
    toast(notes.trim() ? 'That call had already ended. Your notes are in the note box.' : 'That call had already ended.');
    setNotes('');
  };
  const wasOn = useRef('');
  useEffect(() => { const was = wasOn.current; wasOn.current = callId || ''; 
    if (!was || callId || ended.includes(was)) return;
    // Ended from here after all, only the answer was lost: the notes are already on the timeline with the call.
    if (notes.trim() && data.timeline.find((i) => i.id === was)?.body.trim() === notes.trim()) { setNotes(''); return; }
    closedElsewhere();
  }, [callId]);
  const [endKey] = useEntryKey([callId, notes]); // an answer lost on the way back: pressing End call again gets that answer, not "no such call"
  const [endCall, ending] = useChange(async () => {
    if (!call) return;
    try { await api('POST', `/api/calls/${call.id}/end`, { seconds: Math.max(0, Math.round((serverNow() - call.since) / 1000)), notes, once: endKey }); }
    catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e; // any other failure: the bar and the notes stay for another try
      closedElsewhere();
    }
    setEnded((x) => [...x, call.id]);
    setPlaced(null);
    setNotes('');
    reload();
  });
  const [videoKey, renewVideo] = useOnce();
  const [startVideo, opening] = useChange(async () => {
    const r = await api<{ room: string; sentVia: string | null }>('POST', `/api/students/${id}/video`, { once: videoKey });
    window.open(r.room, '_blank', 'noopener');
    toast(r.sentVia ? `Video room opened. The join link went to the student by ${r.sentVia}.` : 'Video room opened. No link was sent: there is no number, or no consent for WhatsApp or SMS.');
    renewVideo();
    reload();
  });
  const secs = call ? Math.max(0, Math.floor((serverNow() - call.since) / 1000)) : 0;

  // Built once for each load of the record, so typing a reply does not draw the whole thread again.
  const rows = useMemo(() => {
    const out: ReactNode[] = [];
    let day = 0;
    for (const i of items) {
      if (tab !== 'all' && group(i) !== tab) continue;
      const d = dayStart(i.at);
      if (d !== day) { day = d; out.push(<div className="day" key={`d${day}`}>{dayLabel(i.at)}</div>); }
      out.push(<Entry key={i.id} i={i} />);
    }
    return out;
  }, [items, tab]);
  const placeholder = channel === 'note' ? 'Add a note for your team' : channel === 'email' ? 'Write an email' : channel === 'sms' ? 'Write an SMS' : channel === 'chat' ? 'Reply in the website chat' : 'Reply on WhatsApp';
  const options: [string, string][] = [['whatsapp', 'WhatsApp'], ['sms', 'SMS'], ['email', 'Email'], ...(data.chatLive ? [['chat', 'Web chat'] as [string, string]] : []), ['note', 'Note']];

  return (
    <div className="card thread-card">
      <div className="tabs" role="tablist">
        {[['all', 'All'], ['msg', 'Messages'], ['call', 'Calls'], ['visit', 'Visits'], ['note', 'Notes']].map(([k, label]) => (
          <button key={k} className="tab" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      <div className="thread" ref={thread}>
        {earlier && <button className="link earlier" disabled={loading} aria-busy={loading} onClick={() => more()}>{loading ? 'Loading…' : 'Show earlier'}</button>}
        {rows.length ? rows : <div className="empty">{earlier ? 'Nothing in the latest entries.' : 'Nothing here yet.'}</div>}
      </div>
      <div className="composer">
        {call && (
          <div className="callbar"><Phone className="ic" /><span className="num">On a call · {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}</span>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Call notes" aria-label="Call notes" maxLength={MAX.callNotes} autoFocus={!!placed} />
            <button className="btn sm primary" disabled={ending} aria-busy={ending} onClick={() => endCall()}>{ending ? 'Ending…' : 'End call'}</button></div>
        )}
        <div className={cx('bar', options.length > 4 && 'many')} role="group" aria-label="Reply channel">
          {options.map(([c, label]) => { const off = c !== 'note' && c !== 'chat' && !allowed(c); return (
            <button key={c} className="ch" aria-pressed={channel === c} aria-label={label} disabled={off} title={off ? `No consent for ${label}` : label} onClick={() => { setChannel(c); box.current?.focus(); }}><ChannelIcon channel={c} /><span className="lbl">{label}</span></button>
          ); })}
          <span className="sp" />
          <button className="btn sm live call" aria-label="Call" disabled={!!call || calling || !allowed('call')} aria-busy={calling} title={allowed('call') ? 'Call through the office line' : 'No consent for calls'} onClick={() => startCall()}><Phone data-ch="call" className="ic" /><span className="lbl">Call</span></button>
          <button className="btn sm live" aria-label="Start a video session" disabled={opening} aria-busy={opening} onClick={() => startVideo()}><Video className="ic" data-ch="video" /><span className="lbl">Video</span></button>
          <Menu align="right" up button={(open) => <button className="btn sm icon" aria-label="More" onClick={open}><Ellipsis className="ic" /></button>}>
            {(close) => <button onClick={() => { close(); onVisit(); }}><ChannelIcon channel="walkin" />Log a campus visit</button>}
          </Menu>
        </div>
        {channel === 'email' && <input className="subject" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" aria-label="Subject" maxLength={160} />}
        <textarea ref={box} rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label="Message" maxLength={limit} readOnly={sending}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } }} />
        {text.length >= limit && <p className={cx('limit', text.length > limit && 'over')} role="status">{channel === 'note' ? 'A note' : 'A message'} can be up to {limit.toLocaleString('en-IN')} characters. {text.length > limit ? `This one is ${text.length.toLocaleString('en-IN')}.` : 'This one is at the limit.'}</p>}
        <div className="bar">
          {channel !== 'note' && (
            <Menu up button={(open) => <button className="btn ghost sm" style={{ marginLeft: -3 }} onClick={open}><FileText className="ic" />Templates</button>}>
              {(close) => TEMPLATES.map(([label, body]) => <button key={label} onClick={() => { close(); setText(body.replace('{name}', s.name.split(' ')[0]).replace('{course}', s.course || 'your course')); box.current?.focus(); }}>{label}</button>)}
            </Menu>
          )}
          <span className="sp" />
          <button className="btn primary sm" disabled={!text.trim() || sending || text.length > limit} aria-busy={sending} onClick={submit} title="Ctrl + Enter">{channel === 'note' ? (sending ? 'Saving…' : 'Save note') : sending ? 'Sending…' : 'Send'}</button>
        </div>
      </div>
    </div>
  );
}

const group = (i: Item) => (i.kind === 'message' ? 'msg' : i.kind === 'call' ? 'call' : i.kind === 'visit' || i.kind === 'session' ? 'visit' : i.kind === 'note' ? 'note' : 'sys');

/** One entry of the thread. It is drawn again only when the record brings a new copy of it, not on every key typed below. */
const Entry = memo(function Entry({ i }: { i: Item }) {
  if (i.kind === 'system') return <div className="sys">{i.body}</div>;
  if (i.kind === 'message') {
    let title = i.meta.subject as string | undefined;
    let body = i.body;
    if (i.channel === 'email' && !title && body.includes('\n\n')) title = body.slice(0, body.indexOf('\n\n'));
    if (title && body.startsWith(title)) body = body.slice(title.length).trimStart();
    return (
      <div className={cx('msg', i.direction === 'in' ? 'in' : 'out')}>
        <div className="bubble">{title && <b>{title}</b>}{body}</div>
        <div className="meta"><ChannelIcon channel={i.channel} />{CHANNEL[i.channel]} · {clock(i.at)}{i.direction === 'out' && i.status && STATUS[i.status] ? ` · ${STATUS[i.status]}` : ''}</div>
      </div>
    );
  }
  let icon = <ChannelIcon channel={i.channel} />;
  let title = '';
  if (i.kind === 'call') {
    const missed = i.status === 'missed' || i.status === 'no-answer';
    icon = missed ? <PhoneMissed className="ic" data-ch="call" /> : i.direction === 'in' ? <PhoneIncoming className="ic" data-ch="call" /> : <PhoneOutgoing className="ic" data-ch="call" />;
    title = i.status === 'ringing' ? 'Calling' : missed ? (i.direction === 'in' ? 'Missed call' : 'No answer') : `${i.direction === 'in' ? 'Incoming' : 'Outbound'} call${i.meta.durationSec ? ` · ${mins(i.meta.durationSec)}` : ''}`;
  } else if (i.kind === 'visit') title = `Campus visit${i.meta.minutes ? ` · ${i.meta.minutes} min` : ''}`;
  else if (i.kind === 'session') title = `Video session${i.meta.minutes ? ` · ${i.meta.minutes} min` : ''}`;
  else title = i.actor ? `Note · ${i.actor}` : 'Note';
  return (
    <div className="event">
      <span className="tile">{icon}</span><b>{title}</b><time>{clock(i.at)}</time>
      {(i.body || i.meta.room) && <p>{i.body}{i.kind === 'session' && i.status === 'started' && i.meta.room ? <> · <a href={i.meta.room} target="_blank" rel="noopener noreferrer">Open the room</a></> : null}</p>}
    </div>
  );
});

function VisitDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const refresh = useContext(Refresh);
  const [purpose, setPurpose] = useState('');
  const [minutes, setMinutes] = useState(30);
  const [once] = useEntryKey([purpose, minutes]);
  const [save, busy, fail] = useSave(useGuarded(async () => {
    await api('POST', `/api/students/${id}/visit`, { purpose, minutes, once });
    refresh();
    onClose();
  }));
  return (
    <Dialog title="Log a campus visit" onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save(); }}>
        <div className="dialog-b">
          <Field label="What happened"><textarea value={purpose} onChange={(e) => setPurpose(e.target.value)} rows={3} placeholder="Toured the hostel and the library with a parent." maxLength={MAX.visit} autoFocus /></Field>
          <SelectField label="Length" value={String(minutes)} onChange={(v) => setMinutes(Number(v))} options={[15, 30, 45, 60, 90].map((m) => [String(m), `${m} min`] as const)} />
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Saving…' : 'Save visit'}</button></div>
      </form>
    </Dialog>
  );
}

function ConsentDialog({ id, channels, onClose }: { id: string; channels: string[]; onClose: () => void }) {
  const refresh = useContext(Refresh);
  const [on, setOn] = useState(new Set(channels));
  const toggle = (c: string) => setOn((s) => { const n = new Set(s); n.has(c) ? n.delete(c) : n.add(c); return n; });
  const [save, busy, fail] = useSave(useGuarded(async () => {
    await api('POST', `/api/students/${id}/consent`, { channels: [...on] });
    refresh();
    onClose();
  }));
  return (
    <Dialog title="Consent to be contacted" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy} onClick={() => save()}>{busy ? 'Saving…' : 'Save'}</button></>}>
      <div className="dialog-b">
        <p className="sub">Messages and calls are sent only on the channels the student agreed to.</p>
        <div className="chips">{['call', 'whatsapp', 'sms', 'email'].map((c) => <button key={c} className="chip" aria-pressed={on.has(c)} onClick={() => toggle(c)}><ChannelIcon channel={c} />{CHANNEL[c]}</button>)}</div>
        {fail && <p className="err" role="alert">{fail.text}</p>}
      </div>
    </Dialog>
  );
}

function EraseDialog({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const [erase, busy, fail] = useSave(useGuarded(async () => {
    await api('POST', `/api/students/${id}/erase`, { reason });
    toast('Contact details and messages were erased.');
    go('/students');
  }));
  return (
    <Dialog title={`Erase ${name}'s data`} onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); erase(); }}>
        <div className="dialog-b">
          <p className="sub">This removes the name, phone number, email address and every message. It cannot be undone. The access log keeps a record that the erasure happened.</p>
          <Field label="Request reference"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Erasure request by email, 27 Dec" maxLength={MAX.reason} required autoFocus /></Field>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Erasing…' : 'Erase'}</button></div>
      </form>
    </Dialog>
  );
}

/** What the student has been quoted, what has come in, and what is still due. Payments are added, never edited. */
function FeesCard({ fees, onPay, onQuote }: { fees: Fees; onPay: () => void; onQuote: () => void }) {
  const [voiding, setVoiding] = useState<Payment | null>(null);
  const balance = fees.quoted == null ? null : Math.max(0, fees.quoted - fees.received);
  return (
    <div className="card">
      <div className="card-h">Fees <button className="btn ghost sm icon" aria-label="Record a payment" title="Record a payment" onClick={onPay}><Plus className="ic" /></button></div>
      <div className="card-b">
        <dl className="props money">
          <dt>Quoted</dt><dd>{fees.quoted == null ? <button className="link" onClick={onQuote}>Set the fee</button> : rupees(fees.quoted)}</dd>
          <dt>Received</dt><dd>{rupees(fees.received)}</dd>
          {balance != null && <><dt>Balance</dt><dd className={cx(balance === 0 && 'ok')}>{balance === 0 ? 'Paid in full' : rupees(balance)}</dd></>}
        </dl>
        {fees.payments.length > 0 && <ul className="pays">{fees.payments.map((p) => (
          <li key={p.id} className={cx(!!p.voidedAt && 'void')} title={[p.mode, p.note, p.byName && `Recorded by ${p.byName}`, p.voidedAt && 'Voided'].filter(Boolean).join(' · ')}>
            <span>{p.kind}<small>{dateShort(p.at)} · {p.voidedAt ? 'Voided' : p.mode}</small></span><b className="num">{rupees(p.amount)}</b>
            {fees.canVoid && !p.voidedAt && <button className="btn ghost sm icon" aria-label={`Void the payment of ${rupees(p.amount)}`} title="Void" onClick={() => setVoiding(p)}><CircleSlash className="ic" /></button>}
          </li>
        ))}</ul>}
      </div>
      {voiding && <VoidDialog p={voiding} onClose={() => setVoiding(null)} />}
    </div>
  );
}

function VoidDialog({ p, onClose }: { p: Payment; onClose: () => void }) {
  const refresh = useContext(Refresh);
  const [reason, setReason] = useState('');
  const [save, busy, fail] = useSave(useGuarded(async () => {
    await api('POST', `/api/payments/${p.id}/void`, { reason });
    toast('Payment voided.');
    refresh();
    onClose();
  }));
  return (
    <Dialog title={`Void the payment of ${rupees(p.amount)}`} onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save(); }}>
        <div className="dialog-b">
          <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Entered twice" minLength={4} maxLength={MAX.voidReason} required autoFocus /></Field>
          <p className="sub">The entry stays on file, marked as voided. The access log records who voided it.</p>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Voiding…' : 'Void payment'}</button></div>
      </form>
    </Dialog>
  );
}

function PaymentDialog({ id, fees, onClose, onDone }: { id: string; fees: Fees; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ amount: '', kind: fees.kinds[0], mode: fees.modes[0], note: '' });
  const [once] = useEntryKey(f);
  const [save, busy, fail] = useSave(useGuarded(async () => {
    if (!goodAmount(f.amount)) throw new Problem(`Enter an amount from ₹1 to ${rupees(MAX_RUPEES)}.`, 'amount');
    const amount = Number(amountOf(f.amount));
    await api('POST', `/api/students/${id}/payments`, { ...f, amount, once });
    toast(`${rupees(amount)} recorded.`);
    onDone();
  }));
  const amountError = fail && (fail.field === 'amount' || fail.code === 'bad_amount') ? fail.text : '';
  return (
    <Dialog title="Record a payment" onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); save(); }}>
        <div className="dialog-b">
          <div className="two">
            <Field label="Amount (₹)"><input className="num" type="text" inputMode="numeric" maxLength={12} value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="25000" required autoFocus aria-invalid={!!amountError || undefined} />{amountError && <small className="err" role="alert">{amountError}</small>}</Field>
            <SelectField label="For" value={f.kind} onChange={(kind) => setF({ ...f, kind })} options={fees.kinds.map((k) => [k, k] as const)} />
          </div>
          <div className="two">
            <SelectField label="Paid by" value={f.mode} onChange={(mode) => setF({ ...f, mode })} options={fees.modes.map((k) => [k, k] as const)} />
            <Field label="Reference (optional)"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="UTR or receipt number" maxLength={80} /></Field>
          </div>
          {fail && !amountError && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Recording…' : 'Record payment'}</button></div>
      </form>
    </Dialog>
  );
}

/** The enquiry in one form: what the student asked for, and what the counsellor advised. */
function EnquiryDialog({ s, fee, courses, colleges, onClose, save }: { s: Rec; fee: number | null; courses: string[]; colleges: string[]; onClose: () => void; save: (body: object) => Promise<unknown> }) {
  const [f, setF] = useState({ course: s.course || '', college: s.college || '', collegeAdvised: s.collegeAdvised || '', intake: s.intake || '', city: s.city || '', marks: s.marks || '', feeQuoted: fee == null ? '' : String(fee) });
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const [submit, busy, fail] = useSave(useGuarded(async () => {
    const typed = f.feeQuoted.trim();
    if (typed && !goodAmount(typed)) throw new Problem(`Enter a fee from ₹1 to ${rupees(MAX_RUPEES)}, or leave it empty.`, 'fee');
    await save({ ...f, feeQuoted: typed ? Number(amountOf(typed)) : null });
    onClose();
  }));
  const feeError = fail && (fail.field === 'fee' || fail.code === 'bad_amount') ? fail.text : '';
  return (
    <Dialog title="Enquiry" onClose={onClose} wide>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); submit(); }}>
        <div className="dialog-b">
          <div className="two">
            <CourseField label="Course" courses={courses} value={f.course} onChange={(course) => setF((x) => ({ ...x, course }))} />
            <Field label="Intake"><input value={f.intake} onChange={set('intake')} placeholder="July 2027" maxLength={30} /></Field>
          </div>
          <div className="two">
            <CollegeField label="College of interest" colleges={colleges} value={f.college} onChange={(college) => setF((x) => ({ ...x, college }))} />
            <CollegeField label="College advised" colleges={colleges} value={f.collegeAdvised} onChange={(collegeAdvised) => setF((x) => ({ ...x, collegeAdvised }))} />
          </div>
          <div className="three even">
            <Field label="City"><input value={f.city} onChange={set('city')} maxLength={40} /></Field>
            <Field label="Class 12 marks"><input value={f.marks} onChange={set('marks')} placeholder="86%, CBSE" maxLength={40} /></Field>
            <Field label="Fee quoted (₹)"><input className="num" type="text" inputMode="numeric" maxLength={12} value={f.feeQuoted} onChange={set('feeQuoted')} placeholder="180000" aria-invalid={!!feeError || undefined} /></Field>
          </div>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
      </form>
    </Dialog>
  );
}

function LostDialog({ name, reasons, onClose, save }: { name: string; reasons: string[]; onClose: () => void; save: (lost: { reason: string; note: string }) => Promise<unknown> }) {
  const [reason, setReason] = useState(reasons[0]);
  const [note, setNote] = useState('');
  const [close, busy, fail] = useSave(useGuarded(async () => {
    await save({ reason, note });
    toast(`${name} is closed as lost.`);
    onClose();
  }));
  return (
    <Dialog title={`Close ${name} as lost`} onClose={onClose}>
      <form onSubmit={(e: FormEvent) => { e.preventDefault(); close(); }}>
        <div className="dialog-b">
          <div className="chips" role="radiogroup" aria-label="Reason">{reasons.map((r) => <button type="button" key={r} role="radio" aria-checked={reason === r} aria-pressed={reason === r} className="chip" onClick={() => setReason(r)}>{r}</button>)}</div>
          <Field label="Note (optional)"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Chose a college closer to home" maxLength={200} /></Field>
          <p className="sub">They leave your Today list and the pipeline. The record and its history stay, and you can reopen it.</p>
          {fail && <p className="err" role="alert">{fail.text}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{busy ? 'Closing…' : 'Close as lost'}</button></div>
      </form>
    </Dialog>
  );
}
