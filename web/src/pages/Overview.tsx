import { ArrowRight } from 'lucide-react';
import type { CSSProperties } from 'react';
import type { Me } from '../App';
import { useData } from '../lib/api';
import { CHANNEL, clock, dateShort, rupeesShort, span } from '../lib/fmt';
import { ChannelIcon, cx, Tile } from '../lib/ui';

type Data = {
  role: Me['role'];
  waiting: number; oldestWaitMs: number | null; dueToday: number; overdue: number; sessionsToday: number; nextSessionAt: number | null;
  open: number; enrolled: number; new7: number; prev7: number; unassigned?: number; fees?: number;
  stages: { stage: string; n: number }[]; days: { day: number; n: number }[]; channels: { channel: string; n: number }[];
  people?: { id: string; name: string; open: number; waiting: number }[];
  security?: { blocked: number; reveals: number; paused: number; devices: number | null };
};
type Figure = { label: string; value: string | number; note: string; tone?: 'soon' | 'late' | ''; go: string };

const nth = (i: number) => ({ '--i': i }) as CSSProperties; // its place in the row, read by the opening animation
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const SHORT: Record<string, string> = { Contacted: 'Cont.', Counselled: 'Couns.', Applied: 'Appl.', Enrolled: 'Enrol.' }; // on a phone the six stage names do not fit under their bars
const WHOSE: Record<Me['role'], string> = { counsellor: 'Your students', lead: 'Your team', manager: 'The whole office' };

/** The four numbers each role needs first. Each one opens the screen where it is acted on. */
function figures(d: Data): Figure[] {
  const waiting: Figure = { label: d.role === 'counsellor' ? 'Waiting for your reply' : 'Waiting for a reply', value: d.waiting, note: d.waiting ? `Oldest ${span(d.oldestWaitMs)}` : 'None waiting', tone: (d.oldestWaitMs || 0) > 7_200_000 ? 'late' : (d.oldestWaitMs || 0) > 3_600_000 ? 'soon' : '', go: d.role === 'lead' ? 'team' : 'today' };
  const enrolled: Figure = { label: 'Enrolled this month', value: d.enrolled, note: `${plural(d.open, 'open student')}`, go: 'pipeline' };
  const change = d.prev7 ? Math.round(((d.new7 - d.prev7) / d.prev7) * 100) : null;
  const fresh: Figure = { label: 'New enquiries, 7 days', value: d.new7, note: change == null ? 'None the week before' : change === 0 ? 'Same as the week before' : `${change > 0 ? 'Up' : 'Down'} ${Math.abs(change)}% on the week before`, go: 'students' };
  if (d.role === 'counsellor') return [
    waiting,
    { label: 'Follow-ups due today', value: d.dueToday, note: d.overdue ? `${d.overdue} overdue` : 'None overdue', tone: d.overdue ? 'soon' : '', go: 'today' },
    { label: 'Sessions today', value: d.sessionsToday, note: d.nextSessionAt ? `Next at ${clock(d.nextSessionAt)}` : d.sessionsToday ? 'All done' : 'None booked', go: 'calendar' },
    enrolled,
  ];
  const unassigned: Figure = { label: 'Unassigned leads', value: d.unassigned || 0, note: d.unassigned ? 'Waiting for an owner' : 'Everyone has an owner', tone: d.unassigned ? 'soon' : '', go: 'team' };
  if (d.role === 'lead') return [waiting, unassigned, { label: 'Follow-ups overdue', value: d.overdue, note: `${d.dueToday} due by tonight`, tone: d.overdue ? 'soon' : '', go: 'students' }, enrolled];
  return [fresh, waiting, enrolled, { label: 'Fees received this month', value: rupeesShort(d.fees || 0), note: unassigned.value ? `${plural(Number(unassigned.value), 'lead')} unassigned` : 'Every lead has an owner', go: 'team' }];
}

/** The first screen for every role: a few numbers and four small charts, all in the scope that role already sees. */
export function Overview({ me }: { me: Me }) {
  const { data } = useData<Data>('/api/overview', ['queue', 'interaction']);
  if (!data) return <section className="view" />;
  const inPipeline = data.stages.reduce((n, s) => n + s.n, 0);
  const stageMax = Math.max(1, ...data.stages.map((s) => s.n));
  const dayMax = Math.max(1, ...data.days.map((d) => d.n));
  const peak = data.days.reduce((best, d, i) => (d.n > data.days[best].n ? i : best), 0);
  const channels = [...data.channels].sort((a, b) => b.n - a.n);
  const chMax = Math.max(1, ...channels.map((c) => c.n));
  const talks = channels.reduce((n, c) => n + c.n, 0);
  const people = data.people || [];
  const openMax = Math.max(1, ...people.map((p) => p.open));
  const sec = data.security;

  return (
    <section className="view overview">
      <div className="head">
        <h1><Tile />Overview <span className="count">{WHOSE[data.role]}</span></h1>
        <a className="btn" href={`#/${data.role === 'lead' ? 'team' : 'today'}`}>{data.role === 'counsellor' ? 'Open my day' : data.role === 'lead' ? 'Open the team' : 'Open the office queue'}<ArrowRight className="ic" /></a>
      </div>

      <div className="card figures">
        {figures(data).map((f) => <a key={f.label} href={`#/${f.go}`}><span>{f.label}</span><b>{f.value}</b><small className={cx(f.tone)}>{f.note}</small></a>)}
      </div>

      <div className="cols2 even">
        <div className="card">
          <div className="card-h">Pipeline <span>{plural(inPipeline, 'student')}</span></div>
          <div className="card-b">
            <div className="colchart stages" role="img" aria-label={`Students by stage: ${data.stages.map((s) => `${s.stage} ${s.n}`).join(', ')}`}>
              {data.stages.map((s, i) => (
                <a className="col" key={s.stage} href="#/pipeline" style={nth(i)} data-stage={s.stage} data-tip={`${s.stage}: ${plural(s.n, 'student')}${inPipeline ? ` · ${Math.round((s.n / inPipeline) * 100)}%` : ''}`}>
                  <b>{s.n}</b><i style={{ height: `${(s.n / stageMax) * 100}%` }} />
                </a>
              ))}
            </div>
            <div className="colaxis stages">{data.stages.map((s) => <span key={s.stage} data-short={SHORT[s.stage] || s.stage}><em>{s.stage}</em></span>)}</div>
          </div>
        </div>
        <div className="card">
          <div className="card-h">Conversations by channel <span>Last 7 days · {talks}</span></div>
          <div className="card-b">
            <div className="hbars">{channels.map((c, i) => (
              <div className="hbar" key={c.channel} style={nth(i)} data-tip={`${CHANNEL[c.channel]}: ${plural(c.n, 'conversation')}`}>
                <span className="name"><ChannelIcon channel={c.channel} />{CHANNEL[c.channel]}</span>
                <span className="track"><i style={{ width: `${(c.n / chMax) * 100}%`, background: `var(--ch-${c.channel})` }} /></span>
                <b>{c.n}</b>
              </div>
            ))}</div>
          </div>
        </div>
      </div>

      <div className={cx('cols2 even', !people.length && 'one')}>
        <div className="card">
          <div className="card-h">New enquiries <span>Last 14 days · {data.days.reduce((n, d) => n + d.n, 0)}</span></div>
          <div className="card-b">
            <div className="colchart days" role="img" aria-label={`New enquiries a day for the last 14 days: ${data.days.map((d) => `${dateShort(d.day)} ${d.n}`).join(', ')}`}>
              {data.days.map((d, i) => (
                <span className="col" key={d.day} style={nth(i)} data-tip={`${i === 13 ? 'Today' : dateShort(d.day)}: ${plural(d.n, 'enquiry', 'enquiries')}`}>
                  {(i === peak || i === 13) && d.n > 0 && <b>{d.n}</b>}<i style={{ height: `${(d.n / dayMax) * 100}%` }} />
                </span>
              ))}
            </div>
            <div className="colaxis"><span>{dateShort(data.days[0].day)}</span><span>{dateShort(data.days[7].day)}</span><span>Today</span></div>
          </div>
        </div>
        {people.length > 0 && (
          <div className="card">
            <div className="card-h">Workload <span>Open students</span></div>
            <div className="card-b">
              <div className="hbars people">{people.map((p, i) => (
                <a className="hbar" key={p.id} href="#/team" style={nth(i)} data-tip={`${p.name}: ${p.open} open, ${p.waiting} waiting for a reply`}>
                  <span className="name">{p.name}</span>
                  <span className="track"><i style={{ width: `${(p.open / openMax) * 100}%` }} /></span>
                  <b>{p.open}</b>
                  <small className={cx(p.waiting > 0 && 'soon')}>{p.waiting ? `${p.waiting} waiting` : ''}</small>
                </a>
              ))}</div>
            </div>
          </div>
        )}
      </div>

      {sec && (
        <div className={cx('card figures', sec.devices == null && 'three')}>
          <a href="#/access-log?result=blocked"><span>Blocked attempts today</span><b>{sec.blocked}</b><small>Outside the rules, stopped and logged</small></a>
          <a href="#/access-log?action=contact.reveal"><span>Contacts revealed today</span><b>{sec.reveals}</b><small>Each with a stated reason</small></a>
          <a href="#/access-log"><span>Paused accounts</span><b>{sec.paused}</b><small className={cx(sec.paused > 0 && 'late')}>{sec.paused ? 'Waiting for a review' : 'None to review'}</small></a>
          {sec.devices != null && <a href="#/devices"><span>Registered devices</span><b>{sec.devices}</b><small>Only these can open EduCRM</small></a>}
        </div>
      )}
    </section>
  );
}
