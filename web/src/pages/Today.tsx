import { ArrowRight } from 'lucide-react';
import type { Me } from '../App';
import { useData } from '../lib/api';
import { ago, clock, due, greeting, KIND, longDate, sourceChannel, waitTone } from '../lib/fmt';
import { Avatar, ChannelIcon, cx, go, Stage, Tile, Waiting } from '../lib/ui';
import { EscalationsCard } from './Escalations';

type Row = { id: string; name: string; stage?: string; course: string | null; source: string | null; lastChannel: string | null; nextStep: string | null; nextDueAt: number | null; waitingSince: number | null; waitingChannel: string | null; waitingText: string | null; createdAt: number; ownerName?: string | null };
type Data = { office?: boolean; waiting: Row[]; due: Row[]; fresh: Row[]; schedule: { id: string; kind: string; startAt: number; minutes: number; status: string; studentId: string; name: string; ownerName?: string | null }[] };

/** Remembers the list a record was opened from, so the record can offer "next" without going back. */
export function openFrom(ids: string[], id: string, from: string) {
  sessionStorage.setItem('queue', JSON.stringify({ ids, from }));
  go(`/student/${id}`);
}

export function Today({ me }: { me: Me }) {
  const today = useData<Data>('/api/today', ['queue', 'interaction']);
  const { data } = today;
  const now = Date.now();
  const title = <h1><Tile />{me.role === 'counsellor' ? greeting(me.name, now) : 'Today'} <span className="count">{longDate(now)}</span></h1>;
  if (!data) return <section className="view"><div className="head">{title}</div><div className="card"><Waiting of={today} what="today's list" /></div></section>;
  const groups: [string, Row[], (r: Row) => { icon: string; text: string; when: string; tone: string }][] = [
    [data.office ? 'Waiting longest for a reply' : 'Waiting for your reply', data.waiting, (r) => ({ icon: r.waitingChannel || 'call', text: r.waitingText || 'Missed call', when: ago(r.waitingSince, now), tone: waitTone(r.waitingSince!, now) })],
    [data.office ? 'Overdue follow-ups' : 'Follow-ups due', data.due, (r) => { const d = due(r.nextDueAt, now); return { icon: r.lastChannel || 'call', text: r.nextStep || 'Follow up', when: d.text.replace(/^Due /, ''), tone: d.tone }; }],
    ['New leads', data.fresh, (r) => ({ icon: sourceChannel(r.source), text: r.source || 'New enquiry', when: ago(r.createdAt, now), tone: '' })],
  ];
  const ids = groups.flatMap(([, rows]) => rows.map((r) => r.id));
  const shown = groups.filter(([, rows]) => rows.length);

  return (
    <section className="view">
      <div className="head">
        {title}
        {ids.length > 0 && !data.office && <button className="btn primary" onClick={() => openFrom(ids, ids[0], 'today')}>Start queue</button>}
      </div>
      <div className="split">
        <div className="stack">
          {shown.length === 0 && <div className="card empty"><b>{data.office ? 'The office is caught up' : "You're all caught up"}</b>{data.office ? 'No one is waiting for a reply and no follow-up is overdue.' : 'No one is waiting and nothing is due today.'}</div>}
          {shown.map(([title, rows, view]) => (
            <div className="card" key={title}>
              <div className="card-h"><div>{title} <span className="num">{rows.length}</span></div></div>
              <div className="rows">{rows.map((r) => { const v = view(r); return (
                <button className={cx('row', data.office && 'office')} key={r.id} onClick={() => openFrom(ids, r.id, 'today')}>
                  <Avatar name={r.name} />
                  <span className="who"><b>{r.name}</b><span>{r.stage && <><Stage stage={r.stage} dot />{r.stage} · </>}{r.course || 'Course not set'}</span></span>
                  <span className="what"><ChannelIcon channel={v.icon} /><span>{v.text}</span></span>
                  {data.office && <span className={cx('by', !r.ownerName && 'none')}>{r.ownerName || 'Unassigned'}</span>}
                  <span className={cx('when', v.tone)}>{v.when}</span>
                </button>
              ); })}</div>
            </div>
          ))}
        </div>
        <div className="stack">
        {me.role === 'counsellor' ? <EscalationsCard hideEmpty /> : !!me.counts?.escalations && (
          <a className="card passlink" href="#/team"><b>{me.counts.escalations === 1 ? '1 escalation is' : `${me.counts.escalations} escalations are`} waiting for you</b><span>Decide in Team</span><ArrowRight className="ic" /></a>
        )}
        <div className="card">
          <div className="card-h">Schedule <a className="link" href="#/calendar">Calendar</a></div>
          <div className="card-b">
            {data.schedule.length === 0 ? <p className="sub">No sessions today.</p> : (
              <div className="agenda">{data.schedule.map((a) => { const past = a.startAt + a.minutes * 60_000 < now || a.status === 'done'; return [
                <time key={a.id + 't'} className={cx(past && 'past')}>{clock(a.startAt)}</time>,
                <ChannelIcon key={a.id + 'i'} channel={a.kind} />,
                <a key={a.id} className={cx(past && 'past')} href={`#/student/${a.studentId}`}><b>{a.name}</b><small>{KIND[a.kind]} · {a.minutes} min{a.ownerName ? ` · ${a.ownerName.split(' ')[0]}` : ''}</small></a>,
              ]; })}</div>
            )}
          </div>
        </div>
        </div>
      </div>
    </section>
  );
}
