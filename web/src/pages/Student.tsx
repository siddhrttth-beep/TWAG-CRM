import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronUp, Clock, Ellipsis, FileText, Lock, PenLine, Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Plus, Video } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { CHANNEL, clock, dayLabel, dayStart, due, KIND, shortDate, STAGES } from '../lib/fmt';
import { Avatar, ChannelIcon, cx, Dialog, Field, go, Menu, OwnerPick, Pick, toast, Stage, type Person } from '../lib/ui';
import { SessionDialog } from './Session';

type Item = { id: string; channel: string; direction: 'in' | 'out' | 'internal'; kind: string; body: string; meta: Record<string, any>; status: string | null; at: number; actor: string | null };
type Rec = {
  id: string; name: string; course: string | null; stage: string; ownerId: string | null; ownerName: string | null; source: string | null; phone: string | null; email: string | null;
  intake: string | null; city: string | null; language: string | null; bestTime: string | null; marks: string | null; campaign: string | null;
  nextStep: string | null; nextDueAt: number | null; waitingChannel: string | null; lastChannel: string | null;
  consent: { purpose: string | null; at: number | null; channels: string[] };
};
type Data = { student: Rec; timeline: Item[]; upcoming: { id: string; kind: string; startAt: number; minutes: number; status: string }[]; viewers: number; chatLive: boolean; assignees?: Person[] };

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
  const [dialog, setDialog] = useState<'' | 'session' | 'visit' | 'reveal' | 'consent' | 'erase'>('');
  const back = queue.from === 'today' ? ['Today', '/today'] : ['Students', '/students'];

  const head = (
    <div className="head">
      <a className="back" href={`#${back[1]}`}><ChevronLeft className="ic" />{back[0]}</a>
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
            <div className="steps" data-stage={s.stage} aria-label={`Stage ${stageIndex + 1} of 6`}>{STAGES.map((x, i) => <i key={x} className={cx(i <= stageIndex && 'f')} />)}</div>
            <div className="id-row">
              <Menu button={(open) => <button className="pill" data-stage={s.stage} onClick={open}><i className="sdot" />{s.stage}<ChevronDown className="ic" /></button>}>
                {(close) => STAGES.map((x) => <button key={x} role="menuitemradio" aria-checked={x === s.stage} onClick={() => { close(); if (x !== s.stage) patch({ stage: x }); }}><Stage stage={x} dot />{x}</button>)}
              </Menu>
              <OwnerPick ownerId={s.ownerId} ownerName={s.ownerName} people={data.assignees} onPick={(p) => api('POST', '/api/assign', { studentId: s.id, userId: p.id }).then(() => { toast(`${s.name} is now with ${p.name}.`); reload(); }, (e) => toast(explain(e)))} />
            </div>
          </div>
          <div className="card">
            <div className="card-h">Contact</div>
            <div className="card-b"><dl className="props">
              <dt>Phone</dt><dd><Masked value={s.phone} field="phone" id={id} canReveal={me.role === 'manager'} /></dd>
              <dt>Email</dt><dd><Masked value={s.email} field="email" id={id} canReveal={me.role === 'manager'} /></dd>
              <dt>Language</dt><dd>{s.language || '–'}</dd>
              <dt>Best time</dt><dd>{s.bestTime || '–'}</dd>
            </dl></div>
          </div>
          <div className="card">
            <div className="card-h">Enquiry</div>
            <div className="card-b"><dl className="props">
              <dt>Course</dt><dd>{s.course || '–'}</dd>
              <dt>Intake</dt><dd>{s.intake || '–'}</dd>
              <dt>Source</dt><dd>{s.source || '–'}</dd>
              {s.campaign && <><dt>Campaign</dt><dd title={s.campaign}>{s.campaign}</dd></>}
              <dt>Class 12</dt><dd>{s.marks || '–'}</dd>
            </dl></div>
          </div>
        </div>

        <Conversation data={data} id={id} reload={reload} onVisit={() => setDialog('visit')} />

        <div className="col">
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
          <div className="card">
            <div className="card-h">Privacy <button className="btn ghost sm" onClick={() => setDialog('consent')}>Edit</button></div>
            <div className="card-b">
              <dl className="props" style={{ marginBottom: 12 }}>
                <dt>Consent</dt><dd>{s.consent.at ? `Given ${new Date(s.consent.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}` : 'Not recorded'}</dd>
                <dt>Channels</dt><dd>{s.consent.channels.length ? <span className="consent">{['call', 'whatsapp', 'sms', 'email'].filter((c) => s.consent.channels.includes(c)).map((c) => <span key={c} title={CHANNEL[c]}><ChannelIcon channel={c} /></span>)}</span> : 'None'}</dd>
                <dt>Viewed by</dt><dd>{data.viewers} {data.viewers === 1 ? 'person' : 'people'} this week</dd>
              </dl>
              {me.role !== 'counsellor' && <a className="link" href={`#/access-log?q=${encodeURIComponent(s.name)}`}>Access log<ArrowUpRight className="ic" /></a>}
              {me.role === 'manager' && <button className="link danger-link" style={{ marginLeft: 16 }} onClick={() => setDialog('erase')}>Erase on request</button>}
            </div>
          </div>
        </div>
      </div>
      {dialog === 'session' && <SessionDialog student={s} onClose={() => setDialog('')} onDone={() => { setDialog(''); reload(); }} />}
      {dialog === 'visit' && <VisitDialog id={id} onClose={() => setDialog('')} />}
      {dialog === 'consent' && <ConsentDialog id={id} channels={s.consent.channels} onClose={() => setDialog('')} />}
      {dialog === 'erase' && <EraseDialog id={id} name={s.name} onClose={() => setDialog('')} />}
    </section>
  );
}

/** A contact detail. Counsellors only ever see the mask; a manager can reveal it for a stated reason, briefly. */
function Masked({ value, field, id, canReveal }: { value: string | null; field: 'phone' | 'email'; id: string; canReveal: boolean }) {
  const [ask, setAsk] = useState(false);
  const [shown, setShown] = useState('');
  useEffect(() => { if (!shown) return; const t = setTimeout(() => setShown(''), 20_000); return () => clearTimeout(t); }, [shown]);
  if (!value) return <>–</>;
  if (shown) return <span className="reveal">{shown}</span>;
  const inner = <><span className="mono">{value}</span><Lock className="ic" /></>;
  return (
    <span className="masked">
      {canReveal ? <button onClick={() => setAsk(true)} title="Reveal for a stated reason">{inner}</button> : <span className="masked" title="Hidden. Calls and messages go through EduCRM.">{inner}</span>}
      {ask && <RevealDialog id={id} field={field} onClose={() => setAsk(false)} onValue={(v) => { setAsk(false); setShown(v); }} />}
    </span>
  );
}

function RevealDialog({ id, field, onClose, onValue }: { id: string; field: string; onClose: () => void; onValue: (v: string) => void }) {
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
          <p className="sub">It shows for 20 seconds. The reveal and your reason go in the access log.</p>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Reveal</button></div>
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
            <Menu up button={(open) => <button className="btn ghost sm" style={{ marginLeft: 0 }} onClick={open}><FileText className="ic" />Templates</button>}>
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
          <Field label="Length"><select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>{[15, 30, 45, 60, 90].map((m) => <option key={m} value={m}>{m} min</option>)}</select></Field>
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
