import { ArrowRight, Download, TrendingDown, TrendingUp } from 'lucide-react';
import type { CSSProperties } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { CHANNEL, clock, dateShort, rupeesShort, span } from '../lib/fmt';
import { ChannelIcon, cx, Tile, toast } from '../lib/ui';

type Data = {
  summaryDownload?: boolean;
  sources?: { source: string; n: number; enrolled: number }[];
  lost?: { reason: string; n: number }[];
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
const dayLetter = (t: number) => new Date(t).toLocaleDateString('en-IN', { weekday: 'narrow' });
const dayLong = (t: number) => new Date(t).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
/** "14–20 Dec", or "28 Dec – 3 Jan" when the seven days cross a month. */
const rangeOf = (a: { day: number }[]) => (new Date(a[0].day).getMonth() === new Date(a[6].day).getMonth() ? `${new Date(a[0].day).getDate()}–${dateShort(a[6].day)}` : `${dateShort(a[0].day)} – ${dateShort(a[6].day)}`);
const WHOSE: Record<Me['role'], string> = { counsellor: 'Your students', lead: 'Your team', manager: 'The whole office' };

/** The four numbers each role needs first. Each one opens the screen where it is acted on. */
function figures(d: Data): Figure[] {
  const waiting: Figure = { label: d.role === 'counsellor' ? 'Waiting for your reply' : 'Waiting for a reply', value: d.waiting, note: d.waiting ? `Oldest ${span(d.oldestWaitMs)}` : 'None waiting', tone: (d.oldestWaitMs || 0) > 7_200_000 ? 'late' : (d.oldestWaitMs || 0) > 3_600_000 ? 'soon' : '', go: d.role === 'lead' ? 'team' : 'today' };
  const enrolled: Figure = { label: 'Enrolled this month', value: d.enrolled, note: `${plural(d.open, 'open student')}`, go: 'pipeline' };
  // Counted by calendar day, the same way as the chart below it, so the two always agree.
  const [before, fresh7] = [d.days.slice(0, 7), d.days.slice(7)].map((a) => a.reduce((n, x) => n + x.n, 0));
  const change = before ? Math.round(((fresh7 - before) / before) * 100) : null;
  const fresh: Figure = { label: 'New enquiries, 7 days', value: fresh7, note: change == null ? 'None the week before' : change === 0 ? 'Same as the week before' : `${change > 0 ? 'Up' : 'Down'} ${Math.abs(change)}% on the week before`, go: 'students' };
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

/** The counts-only file a manager may switch on: stage, counsellor and channel totals, with no student in it. */
async function downloadSummary() {
  try {
    const r = await api('GET', '/api/reports/summary');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' })), download: r.name });
    a.click(); URL.revokeObjectURL(a.href); toast('Summary downloaded.');
  } catch (e) { toast(explain(e)); }
}

/** The first screen for every role: a few numbers and four small charts, all in the scope that role already sees. */
export function Overview({ me }: { me: Me }) {
  const { data } = useData<Data>('/api/overview', ['queue', 'interaction']);
  if (!data) return <section className="view" />;
  const inPipeline = data.stages.reduce((n, s) => n + s.n, 0);
  const stageMax = Math.max(1, ...data.stages.map((s) => s.n));
  const dayMax = Math.max(1, ...data.days.map((d) => d.n));
  const peak = data.days.reduce((best, d, i) => (d.n > data.days[best].n ? i : best), 0);
  // The fortnight as two weeks side by side, on a scale that ends on a round number.
  const total = (a: { n: number }[]) => a.reduce((n, d) => n + d.n, 0);
  const [beforeN, nowN] = [total(data.days.slice(0, 7)), total(data.days.slice(7))];
  const change = beforeN ? Math.round(((nowN - beforeN) / beforeN) * 100) : null;
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((n) => dayMax / n <= 4) || 1000;
  const top = Math.ceil(dayMax / step) * step;
  const ticks = Array.from({ length: top / step + 1 }, (_, i) => i * step);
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
        {data.summaryDownload && <button className="btn" onClick={downloadSummary} title="Counts only. No student details."><Download className="ic" />Summary</button>}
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
                <a className="col" key={s.stage} href="#/pipeline" style={{ '--i': i, '--h': `${(s.n / stageMax) * 100}%` } as CSSProperties} data-stage={s.stage} data-tip={`${s.stage}: ${plural(s.n, 'student')}${inPipeline ? ` · ${Math.round((s.n / inPipeline) * 100)}%` : ''}`}>
                  <b>{s.n}</b><i />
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
          <div className="card-h">New enquiries <span>Last 14 days</span></div>
          <div className="card-b">
            <div className="trend">
              <b>{nowN}</b>
              <span>in the last 7 days</span>
              {change != null && change !== 0 && <em className={change > 0 ? 'up' : 'down'}>{change > 0 ? <TrendingUp /> : <TrendingDown />}{Math.abs(change)}%</em>}
              {data.days[peak].n > 0 && <small>Busiest day <strong>{dayLong(data.days[peak].day)} · {data.days[peak].n}</strong></small>}
            </div>
            <div className="daychart" role="img" aria-label={`New enquiries a day for the last 14 days: ${data.days.map((d) => `${dateShort(d.day)} ${d.n}`).join(', ')}`}>
              <div className="plot">
                <div className="ticks">{ticks.map((t) => <span key={t} style={{ bottom: `${(t / top) * 100}%` }}><em>{t}</em></span>)}</div>
                <div className="colchart days">
                  {data.days.map((d, i) => (
                    <span className={cx('col', i < 7 && 'before')} key={d.day} style={{ '--i': i, '--h': `${(d.n / top) * 100}%` } as CSSProperties} data-tip={`${i === 13 ? 'Today' : dayLong(d.day)}: ${plural(d.n, 'enquiry', 'enquiries')}`}>
                      {i === peak && d.n > 0 && <b>{d.n}</b>}<i />
                    </span>
                  ))}
                </div>
              </div>
              <div className="letters">{data.days.map((d, i) => <span key={d.day} className={cx(i === 13 && 'today')}>{dayLetter(d.day)}</span>)}</div>
              <div className="weeks">
                <span>{rangeOf(data.days.slice(0, 7))}<b>{beforeN}</b></span>
                <span>{rangeOf(data.days.slice(7))}<b>{nowN}</b></span>
              </div>
            </div>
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

      {data.sources && data.sources.length > 0 && (
        <div className={cx('cols2 even', !data.lost?.length && 'one')}>
          <div className="card">
            <div className="card-h">Lead sources <span>Last 30 days · {plural(data.sources.reduce((n, x) => n + x.n, 0), 'lead')}</span></div>
            <div className="card-b">
              <div className="hbars people">{data.sources.map((x, i) => (
                <div className="hbar" key={x.source} style={nth(i)} data-tip={`${x.source}: ${plural(x.n, 'lead')}, ${x.enrolled} enrolled`}>
                  <span className="name">{x.source}</span>
                  <span className="track"><i style={{ width: `${(x.n / Math.max(1, data.sources![0].n)) * 100}%`, background: 'var(--blue-mid)' }} /></span>
                  <b>{x.n}</b>
                  <small>{Math.round((x.enrolled / x.n) * 100)}% enrolled</small>
                </div>
              ))}</div>
            </div>
          </div>
          {!!data.lost?.length && (
            <div className="card">
              <div className="card-h">Lost, and why <span>Last 30 days · {plural(data.lost.reduce((n, x) => n + x.n, 0), 'student')}</span></div>
              <div className="card-b">
                <div className="hbars">{data.lost.map((x, i) => (
                  <div className="hbar wide" key={x.reason} style={nth(i)} data-tip={`${x.reason}: ${plural(x.n, 'student')}`}>
                    <span className="name">{x.reason}</span>
                    <span className="track"><i style={{ width: `${(x.n / Math.max(1, data.lost![0].n)) * 100}%`, background: 'var(--coral-mid)' }} /></span>
                    <b>{x.n}</b>
                  </div>
                ))}</div>
              </div>
            </div>
          )}
        </div>
      )}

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
