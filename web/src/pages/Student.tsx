import { ArrowUp, ArrowUpRight, MessagesSquare, ChevronDown, ChevronLeft, ChevronUp, CircleSlash, Clock, Ellipsis, FileText, Lock, PenLine, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Plus, Video } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { CHANNEL, clock, dateShort, dayLabel, dayStart, due, KIND, rupees, shortDate, STAGES } from '../lib/fmt';
import { Avatar, ChannelIcon, CollegeField, CourseField, cx, Dialog, Field, go, Menu, OwnerPick, Pick, SelectField, toast, Stage, type Person } from '../lib/ui';
import { EscalateDialog, EscalationNote, type EscalationInfo } from './Escalations';
import { SessionDialog } from './Session';

type Item = { id: string; channel: string; direction: 'in' | 'out' | 'internal'; kind: string; body: string; meta: Record<string, any>; status: string | null; at: number; actor: string | null };
type Rec = {
  id: string; name: string; course: string | null; college: string | null; collegeAdvised: string | null; lostAt: number | null; lostReason: string | null; stage: string; ownerId: string | null; ownerName: string | null; source: string | null; phone: string | null; email: string | null;
  intake: string | null; city: string | null; language: string | null; bestTime: string | null; marks: string | null; campaign: string | null;
  nextStep: string | null; nextDueAt: number | null; waitingChannel: string | null; lastChannel: string | null;
  consent: { purpose: string | null; at: number | null; channels: string[] };
};
type Payment = { id: string; amount: number; kind: string; mode: string; note: string | null; at: number; voidedAt: number | null; byName: string | null };
type Fees = { quoted: number | null; received: number; payments: Payment[]; kinds: string[]; modes: string[]; canVoid: boolean };
type Data = { reveal?: { can: boolean; left: number | null; seconds?: number }; fees: Fees; courses: string[]; colleges: string[]; lostReasons: string[]; student: Rec; timeline: Item[]; upcoming: { id: string; kind: string; startAt: number; minutes: number; status: string }[]; viewers: number; chatLive: boolean; assignees?: Person[]; escalation?: EscalationInfo };

const TEMPLATES = [
  ['Fee structure', 'Hello {name}, here is the fee structure for {course}. Tell me if you would like a call to go through it.'],
  ['Campus visit', 'Hello {name}, you are welcome to visit the campus. Which day this week suits you?'],
  ['Documents', 'Hello {name}, to complete your application we need your Class 12 marksheet and a photo ID.'],
  ['Deadline reminder', 'Hello {name}, a reminder that applications for {course} close soon. Can I help with anything?'],
];
const WHEN = [['Today, 5 PM', 0, 17], ['Tomorrow', 1, 10], ['In 3 days', 3, 10], ['Next week', 7, 10]] as const;
const at = (days: number, hour: number) => dayStart() + days * 86_400_000 + hour * 3_600_000;
const mins = (sec: number) => (sec >= 60 ? `${Math.round(sec / 60)} min` : `${sec} sec`);
const STATUS: Record<string, string> = { sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Not delivered' };

export function Student({ me, id }: { me: Me; id: string }) {
  const { data, error, reload } = useData<Data>(`/api/students/${id}`, ['interaction'], (d) => d.studentId === id);
  const queue = useMemo(() => { try { return JSON.parse(sessionStorage.getItem('queue') || '') as { ids: string[]; from: string }; } catch { return { ids: [], from: 'students' }; } }, []);
  const pos = queue.ids.indexOf(id);
  const [dialog, setDialog] = useState<'' | 'session' | 'visit' | 'reveal' | 'consent' | 'erase' | 'enquiry' | 'lost' | 'pay' | 'escalate'>('');
  const [more, setMore] = useState(false); // the rest of the enquiry, and the privacy card, open on request
  const [privacy, setPrivacy] = useState(false);
  const back = queue.from === 'today' ? ['Today', '/today'] : ['Students', '/students'];

  const head = (
    <div className="head">
      <a className="back" href={`#${back[1]}`}><ChevronLeft className="ic" />{back[0]}</a>
      <span className="sp" />
      <span className="btn-row">
      {data && <a className="btn sm" href={`#/messages?student=${id}&name=${encodeURIComponent(data.student.name)}`} title="Share this record with a colleague in Messages"><MessagesSquare className="ic" /><span className="lbl">Discuss</span></a>}
      {data?.escalation?.canRaise && <button className="btn sm" onClick={() => setDialog('escalate')} title={`Escalate to ${data.escalation.to}`}><ArrowUp className="ic" /><span className="lbl">Escalate</span></button>}
      </span>
      {pos >= 0 && queue.ids.length > 1 && (
        <div className="pager"><span className="num">{pos + 1} of {queue.ids.length}</span>
          <button className="btn sm icon" aria-label="Previous student" disabled={pos === 0} onClick={() => go(`/student/${queue.ids[pos - 1]}`)}><ChevronUp className="ic" /></button>
          <button className="btn sm icon" aria-label="Next student" disabled={pos === queue.ids.length - 1} onClick={() => go(`/student/${queue.ids[pos + 1]}`)}><ChevronDown className="ic" /></button>
        </div>
      )}
    </div>
  );
  if (error && !data) return <section className="view">{head}<div className="card empty"><b>{error.status === 403 ? 'This student is assigned to someone else' : 'Student not found'}</b>{error.status === 403 ? 'The attempt was logged.' : 'The record may have been removed.'}</div></section>;
  if (!data) return <section className="view fit">{head}</section>;
  const s = data.student;
  const stageIndex = STAGES.indexOf(s.stage);
  const patch = (body: object) => api('PATCH', `/api/students/${id}`, body).then(reload, (e) => toast(explain(e)));

  return (
    <section className="view fit">
      {head}
      <div className="record">
        <div className="col">
          <div className="card id">
            <div className="id-top"><Avatar name={s.name} size="lg" /><div><h1>{s.name}</h1><p className="sub">{[s.course, s.city].filter(Boolean).join(' · ') || 'Course not set'}</p></div></div>
            <div className={cx('steps', !!s.lostAt && 'closed')} data-stage={s.stage} aria-label={`Stage ${stageIndex + 1} of 6`}>{STAGES.map((x, i) => <i key={x} className={cx(i <= stageIndex && 'f')} />)}</div>
            <div className="id-row">
              <Menu button={(open) => <button className="pill" data-stage={s.stage} onClick={open}><i className="sdot" />{s.stage}<ChevronDown className="ic" /></button>}>
                {(close) => (<>
                  {STAGES.map((x) => <button key={x} role="menuitemradio" aria-checked={x === s.stage} onClick={() => { close(); if (x !== s.stage) patch({ stage: x }); }}><Stage stage={x} dot />{x}</button>)}
                  {!s.lostAt && s.stage !== 'Enrolled' && <><hr /><button onClick={() => { close(); setDialog('lost'); }}><CircleSlash className="ic" />Close as lost…</button></>}
                </>)}
              </Menu>
              <OwnerPick ownerId={s.ownerId} ownerName={s.ownerName} people={data.assignees} onPick={(p) => api('POST', '/api/assign', { studentId: s.id, userId: p.id }).then(() => { toast(`${s.name} is now with ${p.name}.`); reload(); }, (e) => toast(explain(e)))} />
            </div>
            {s.lostAt && <div className="closed-note"><span><b>Closed as lost</b>{s.lostReason} · {dateShort(s.lostAt)}</span><button className="btn sm" onClick={() => patch({ reopen: true })}>Reopen</button></div>}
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

        <Conversation data={data} id={id} reload={reload} onVisit={() => setDialog('visit')} />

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
          <FeesCard fees={data.fees} onPay={() => setDialog('pay')} onQuote={() => setDialog('enquiry')} onVoid={(p, reason) => api('POST', `/api/payments/${p.id}/void`, { reason }).then(() => { toast('Payment voided.'); reload(); }, (e) => toast(explain(e)))} />
          <div className="card">
            <button type="button" className="card-h fold-h" aria-expanded={privacy} onClick={() => setPrivacy(!privacy)}>Privacy <span>{s.consent.at ? 'Consent given' : 'Consent not recorded'}</span><ChevronDown className="ic" /></button>
            {privacy && <div className="card-b">
              <dl className="props" style={{ marginBottom: 12 }}>
                <dt>Consent</dt><dd>{s.consent.at ? `Given ${new Date(s.consent.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : 'Not recorded'}</dd>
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
      {dialog === 'session' && <SessionDialog student={s} onClose={() => setDialog('')} onDone={() => { setDialog(''); reload(); }} />}
      {dialog === 'visit' && <VisitDialog id={id} onClose={() => setDialog('')} />}
      {dialog === 'consent' && <ConsentDialog id={id} channels={s.consent.channels} onClose={() => setDialog('')} />}
      {dialog === 'erase' && <EraseDialog id={id} name={s.name} onClose={() => setDialog('')} />}
      {dialog === 'enquiry' && <EnquiryDialog s={s} fee={data.fees.quoted} courses={data.courses} colleges={data.colleges} onClose={() => setDialog('')} onSave={(body) => patch(body).then(() => setDialog(''))} />}
      {dialog === 'escalate' && data.escalation && <EscalateDialog studentId={s.id} name={s.name} info={data.escalation} onClose={() => setDialog('')} onDone={() => { setDialog(''); reload(); }} />}
      {dialog === 'lost' && <LostDialog name={s.name} reasons={data.lostReasons} onClose={() => setDialog('')} onSave={(lost) => patch({ lost }).then(() => { setDialog(''); toast(`${s.name} is closed as lost.`); })} />}
      {dialog === 'pay' && <PaymentDialog id={id} fees={data.fees} onClose={() => setDialog('')} onDone={() => { setDialog(''); reload(); }} />}
    </section>
  );
}

type Reveal = { can: boolean; left: number | null; seconds?: number };
/** A contact detail. Counsellors only ever see the mask. A team lead can reveal a few a day and a manager whenever needed, each for a stated reason, briefly. */
function Masked({ value, field, id, reveal }: { value: string | null; field: 'phone' | 'email'; id: string; reveal?: Reveal }) {
  const canReveal = !!reveal?.can;
  const [ask, setAsk] = useState(false);
  const [shown, setShown] = useState('');
  useEffect(() => { if (!shown) return; const t = setTimeout(() => setShown(''), 20_000); return () => clearTimeout(t); }, [shown]);
  if (!value) return <>–</>;
  if (shown) return <span className="reveal">{shown}</span>;
  const inner = <><span className="mono">{value}</span><Lock className="ic" /></>;
  return (
    <span className="masked">
      {canReveal ? <button onClick={() => setAsk(true)} title="Reveal for a stated reason">{inner}</button> : <span className="masked" title="Hidden. Calls and messages go through EduCRM.">{inner}</span>}
      {ask && <RevealDialog id={id} field={field} left={reveal?.left ?? null} seconds={reveal?.seconds ?? 20} onClose={() => setAsk(false)} onValue={(v) => { setAsk(false); setShown(v); }} />}
    </span>
  );
}

function RevealDialog({ id, field, left, seconds, onClose, onValue }: { id: string; field: string; left: number | null; seconds: number; onClose: () => void; onValue: (v: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { onValue((await api('POST', `/api/students/${id}/reveal`, { field, reason })).value); }
    catch (err) { setError(explain(err)); }
  };
  return (
    <Dialog title={`Reveal the ${field === 'phone' ? 'phone number' : 'email address'}`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Fee refund call requested by the parent" minLength={8} required autoFocus /></Field>
          <p className="sub">It shows for {seconds} seconds. The reveal and your reason go in the access log.{left != null && ` You have ${left} left today.`}</p>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={left === 0}>Reveal</button></div>
      </form>
    </Dialog>
  );
}

function NextStep({ s, patch }: { s: Rec; patch: (b: object) => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [when, setWhen] = useState(1);
  const d = due(s.nextDueAt);
  if (s.stage === 'Enrolled' && !s.nextStep && !editing) return null;
  const save = async (e: FormEvent) => { e.preventDefault(); const [, days, hour] = WHEN[when]; await patch({ nextStep: text.trim(), nextDueAt: at(days, hour) }); setEditing(false); setText(''); };
  return (
    <div className="card">
      <div className="card-h">Next step{s.nextStep && !editing && <button className="btn ghost sm icon" aria-label="Edit the next step" onClick={() => { setText(s.nextStep || ''); setEditing(true); }}><PenLine className="ic" /></button>}</div>
      <div className="card-b">
        {s.nextStep && !editing ? (<>
          <p className="task">{s.nextStep}</p>
          <p className={cx('due', d.tone)}><Clock className="ic" />{d.text}{s.nextDueAt && d.text.startsWith('Due ') && !d.text.includes(':') ? `, ${clock(s.nextDueAt)}` : ''}</p>
          <div className="btn-row"><button className="btn sm" onClick={() => patch({ done: true })}>Done</button>
            <Menu button={(open) => <button className="btn sm ghost" onClick={open}>Snooze</button>}>
              {(close) => WHEN.slice(1).map(([label, days, hour]) => <button key={label} onClick={() => { close(); patch({ nextDueAt: at(days, hour) }); }}>{label}</button>)}
            </Menu>
          </div>
        </>) : (
          <form className="next-form" onSubmit={save}>
            <input className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder="What happens next?" maxLength={160} required aria-label="Next step" />
            <div className="btn-row">
              <Pick small label="Due" value={String(when)} onChange={(v) => setWhen(Number(v))} options={WHEN.map(([label], i) => [String(i), label] as const)} />
              <span className="sp" />
              {editing && <button type="button" className="btn sm ghost" onClick={() => setEditing(false)}>Cancel</button>}
              <button className="btn sm primary" disabled={!text.trim()}>Save</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

/** One thread for every channel, and one place to answer on any of them. */
function Conversation({ data, id, reload, onVisit }: { data: Data; id: string; reload: () => void; onVisit: () => void }) {
  const s = data.student;
  const allowed = (c: string) => s.consent.channels.includes(c);
  const sendable = ['whatsapp', 'sms', 'email', ...(data.chatLive ? ['chat'] : [])];
  const first = [s.waitingChannel, s.lastChannel, 'whatsapp', 'sms', 'email'].find((c) => c && sendable.includes(c) && allowed(c)) || 'note';
  const [channel, setChannel] = useState(first);
  const [text, setText] = useState('');
  const [subject, setSubject] = useState('');
  const [tab, setTab] = useState('all');
  const [busy, setBusy] = useState(false);
  const [call, setCall] = useState<{ id: string; since: number } | null>(null);
  const [notes, setNotes] = useState('');
  const [tick, setTick] = useState(0);
  const thread = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => { const t = thread.current; if (t) t.scrollTop = t.scrollHeight; }, [data.timeline.length, tab]);
  useEffect(() => { if (!call) return; const t = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(t); }, [call]);
  useEffect(() => { if (channel === 'chat' && !data.chatLive) setChannel(first); }, [data.chatLive]);

  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      if (channel === 'note') await api('POST', `/api/students/${id}/note`, { body: text });
      else await api('POST', `/api/students/${id}/send`, { channel, body: text, subject: channel === 'email' ? subject || undefined : undefined });
      setText('');
      setSubject('');
      reload();
    } catch (e) { toast(explain(e)); }
    setBusy(false);
    box.current?.focus();
  };
  const startCall = async () => { try { const r = await api('POST', `/api/students/${id}/call`); setCall({ id: r.id, since: Date.now() }); setNotes(''); } catch (e) { toast(explain(e)); } };
  const endCall = async () => { if (!call) return; await api('POST', `/api/calls/${call.id}/end`, { seconds: Math.round((Date.now() - call.since) / 1000), notes }).catch((e) => toast(explain(e))); setCall(null); reload(); };
  const startVideo = async () => { try { const r = await api('POST', `/api/students/${id}/video`); window.open(r.room, '_blank', 'noopener'); toast('Video room opened. The join link was sent to the student.'); } catch (e) { toast(explain(e)); } };
  const secs = call ? Math.floor((Date.now() - call.since) / 1000) + tick * 0 : 0;

  const shown = data.timeline.filter((i) => tab === 'all' || group(i) === tab);
  const rows: React.ReactNode[] = [];
  let day = 0;
  for (const i of shown) {
    if (dayStart(i.at) !== day) { day = dayStart(i.at); rows.push(<div className="day" key={`d${day}`}>{dayLabel(i.at)}</div>); }
    rows.push(<Entry key={i.id} i={i} />);
  }
  const placeholder = channel === 'note' ? 'Add a note for your team' : channel === 'email' ? 'Write an email' : channel === 'sms' ? 'Write an SMS' : channel === 'chat' ? 'Reply in the website chat' : 'Reply on WhatsApp';
  const options: [string, string][] = [['whatsapp', 'WhatsApp'], ['sms', 'SMS'], ['email', 'Email'], ...(data.chatLive ? [['chat', 'Web chat'] as [string, string]] : []), ['note', 'Note']];

  return (
    <div className="card thread-card">
      <div className="tabs" role="tablist">
        {[['all', 'All'], ['msg', 'Messages'], ['call', 'Calls'], ['visit', 'Visits'], ['note', 'Notes']].map(([k, label]) => (
          <button key={k} className="tab" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      <div className="thread" ref={thread}>{rows.length ? rows : <div className="empty">Nothing here yet.</div>}</div>
      <div className="composer">
        {call && (
          <div className="callbar"><Phone className="ic" /><span className="num">On a call · {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}</span>
            <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Call notes" aria-label="Call notes" autoFocus />
            <button className="btn sm primary" onClick={endCall}>End call</button></div>
        )}
        <div className={cx('bar', options.length > 4 && 'many')} role="group" aria-label="Reply channel">
          {options.map(([c, label]) => { const off = c !== 'note' && c !== 'chat' && !allowed(c); return (
            <button key={c} className="ch" aria-pressed={channel === c} aria-label={label} disabled={off} title={off ? `No consent for ${label}` : label} onClick={() => { setChannel(c); box.current?.focus(); }}><ChannelIcon channel={c} /><span className="lbl">{label}</span></button>
          ); })}
          <span className="sp" />
          <button className="btn sm live call" aria-label="Call" disabled={!!call || !allowed('call')} title={allowed('call') ? 'Call through the office line' : 'No consent for calls'} onClick={startCall}><Phone data-ch="call" className="ic" /><span className="lbl">Call</span></button>
          <button className="btn sm live" aria-label="Start a video session" onClick={startVideo}><Video className="ic" data-ch="video" /><span className="lbl">Video</span></button>
          <Menu align="right" up button={(open) => <button className="btn sm icon" aria-label="More" onClick={open}><Ellipsis className="ic" /></button>}>
            {(close) => <button onClick={() => { close(); onVisit(); }}><ChannelIcon channel="walkin" />Log a campus visit</button>}
          </Menu>
        </div>
        {channel === 'email' && <input className="subject" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Subject" aria-label="Subject" />}
        <textarea ref={box} rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label="Message"
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } }} />
        <div className="bar">
          {channel !== 'note' && (
            <Menu up button={(open) => <button className="btn ghost sm" style={{ marginLeft: -3 }} onClick={open}><FileText className="ic" />Templates</button>}>
              {(close) => TEMPLATES.map(([label, body]) => <button key={label} onClick={() => { close(); setText(body.replace('{name}', s.name.split(' ')[0]).replace('{course}', s.course || 'your course')); box.current?.focus(); }}>{label}</button>)}
            </Menu>
          )}
          <span className="sp" />
          <button className="btn primary sm" disabled={!text.trim() || busy} onClick={send} title="Ctrl + Enter">{channel === 'note' ? 'Save note' : 'Send'}</button>
        </div>
      </div>
    </div>
  );
}

const group = (i: Item) => (i.kind === 'message' ? 'msg' : i.kind === 'call' ? 'call' : i.kind === 'visit' || i.kind === 'session' ? 'visit' : i.kind === 'note' ? 'note' : 'sys');

function Entry({ i }: { i: Item }) {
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
}

function VisitDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const [purpose, setPurpose] = useState('');
  const [minutes, setMinutes] = useState(30);
  const submit = async (e: FormEvent) => { e.preventDefault(); await api('POST', `/api/students/${id}/visit`, { purpose, minutes }).catch((err) => toast(explain(err))); onClose(); };
  return (
    <Dialog title="Log a campus visit" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <Field label="What happened"><textarea value={purpose} onChange={(e) => setPurpose(e.target.value)} rows={3} placeholder="Toured the hostel and the library with a parent." autoFocus /></Field>
          <SelectField label="Length" value={String(minutes)} onChange={(v) => setMinutes(Number(v))} options={[15, 30, 45, 60, 90].map((m) => [String(m), `${m} min`] as const)} />
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Save visit</button></div>
      </form>
    </Dialog>
  );
}

function ConsentDialog({ id, channels, onClose }: { id: string; channels: string[]; onClose: () => void }) {
  const [on, setOn] = useState(new Set(channels));
  const toggle = (c: string) => setOn((s) => { const n = new Set(s); n.has(c) ? n.delete(c) : n.add(c); return n; });
  const save = async () => { await api('POST', `/api/students/${id}/consent`, { channels: [...on] }).catch((e) => toast(explain(e))); onClose(); };
  return (
    <Dialog title="Consent to be contacted" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" onClick={save}>Save</button></>}>
      <div className="dialog-b">
        <p className="sub">Messages and calls are sent only on the channels the student agreed to.</p>
        <div className="chips">{['call', 'whatsapp', 'sms', 'email'].map((c) => <button key={c} className="chip" aria-pressed={on.has(c)} onClick={() => toggle(c)}><ChannelIcon channel={c} />{CHANNEL[c]}</button>)}</div>
      </div>
    </Dialog>
  );
}

function EraseDialog({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const submit = async (e: FormEvent) => { e.preventDefault(); await api('POST', `/api/students/${id}/erase`, { reason }).then(() => { toast('Contact details and messages were erased.'); go('/students'); }, (err) => toast(explain(err))); onClose(); };
  return (
    <Dialog title={`Erase ${name}'s data`} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <p className="sub">This removes the name, phone number, email address and every message. It cannot be undone. The access log keeps a record that the erasure happened.</p>
          <Field label="Request reference"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Erasure request by email, 27 Dec" required autoFocus /></Field>
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Erase</button></div>
      </form>
    </Dialog>
  );
}

/** What the student has been quoted, what has come in, and what is still due. Payments are added, never edited. */
function FeesCard({ fees, onPay, onQuote, onVoid }: { fees: Fees; onPay: () => void; onQuote: () => void; onVoid: (p: Payment, reason: string) => void }) {
  const [voiding, setVoiding] = useState<Payment | null>(null);
  const [reason, setReason] = useState('');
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
            {fees.canVoid && !p.voidedAt && <button className="btn ghost sm icon" aria-label={`Void the payment of ${rupees(p.amount)}`} title="Void" onClick={() => { setReason(''); setVoiding(p); }}><CircleSlash className="ic" /></button>}
          </li>
        ))}</ul>}
      </div>
      {voiding && (
        <Dialog title={`Void the payment of ${rupees(voiding.amount)}`} onClose={() => setVoiding(null)}>
          <form onSubmit={(e) => { e.preventDefault(); onVoid(voiding, reason); setVoiding(null); }}>
            <div className="dialog-b"><Field label="Reason"><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Entered twice" minLength={4} required autoFocus /></Field><p className="sub">The entry stays on file, marked as voided. The access log records who voided it.</p></div>
            <div className="dialog-f"><button type="button" className="btn" onClick={() => setVoiding(null)}>Cancel</button><button className="btn primary">Void payment</button></div>
          </form>
        </Dialog>
      )}
    </div>
  );
}

function PaymentDialog({ id, fees, onClose, onDone }: { id: string; fees: Fees; onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ amount: '', kind: fees.kinds[0], mode: fees.modes[0], note: '' });
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { await api('POST', `/api/students/${id}/payments`, { ...f, amount: Number(f.amount) }); toast(`${rupees(Number(f.amount))} recorded.`); onDone(); }
    catch (err) { setError(explain(err)); }
  };
  return (
    <Dialog title="Record a payment" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <div className="two">
            <Field label="Amount (₹)"><input className="num" type="text" inputMode="numeric" pattern="[0-9]{1,8}" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} placeholder="25000" required autoFocus /></Field>
            <SelectField label="For" value={f.kind} onChange={(kind) => setF({ ...f, kind })} options={fees.kinds.map((k) => [k, k] as const)} />
          </div>
          <div className="two">
            <SelectField label="Paid by" value={f.mode} onChange={(mode) => setF({ ...f, mode })} options={fees.modes.map((k) => [k, k] as const)} />
            <Field label="Reference (optional)"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="UTR or receipt number" maxLength={80} /></Field>
          </div>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Record payment</button></div>
      </form>
    </Dialog>
  );
}

/** The enquiry in one form: what the student asked for, and what the counsellor advised. */
function EnquiryDialog({ s, fee, courses, colleges, onClose, onSave }: { s: Rec; fee: number | null; courses: string[]; colleges: string[]; onClose: () => void; onSave: (body: object) => void }) {
  const [f, setF] = useState({ course: s.course || '', college: s.college || '', collegeAdvised: s.collegeAdvised || '', intake: s.intake || '', city: s.city || '', marks: s.marks || '', feeQuoted: fee == null ? '' : String(fee) });
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  return (
    <Dialog title="Enquiry" onClose={onClose} wide>
      <form onSubmit={(e) => { e.preventDefault(); onSave({ ...f, feeQuoted: f.feeQuoted === '' ? null : Number(f.feeQuoted) }); }}>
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
            <Field label="Fee quoted (₹)"><input className="num" type="text" inputMode="numeric" pattern="[0-9]{0,8}" value={f.feeQuoted} onChange={set('feeQuoted')} placeholder="180000" /></Field>
          </div>
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Save</button></div>
      </form>
    </Dialog>
  );
}

function LostDialog({ name, reasons, onClose, onSave }: { name: string; reasons: string[]; onClose: () => void; onSave: (lost: { reason: string; note: string }) => void }) {
  const [reason, setReason] = useState(reasons[0]);
  const [note, setNote] = useState('');
  return (
    <Dialog title={`Close ${name} as lost`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onSave({ reason, note }); }}>
        <div className="dialog-b">
          <div className="chips" role="radiogroup" aria-label="Reason">{reasons.map((r) => <button type="button" key={r} role="radio" aria-checked={reason === r} aria-pressed={reason === r} className="chip" onClick={() => setReason(r)}>{r}</button>)}</div>
          <Field label="Note (optional)"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Chose a college closer to home" maxLength={200} /></Field>
          <p className="sub">They leave your Today list and the pipeline. The record and its history stay, and you can reopen it.</p>
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Close as lost</button></div>
      </form>
    </Dialog>
  );
}
