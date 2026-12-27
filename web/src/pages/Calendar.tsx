import { ChevronLeft, ChevronRight, Clock, MapPin, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { clock, dayStart, KIND } from '../lib/fmt';
import { ChannelIcon, cx, go, Tile, toast } from '../lib/ui';
import { SessionDialog } from './Session';

type Evt = { id: string; kind: string; startAt: number; minutes: number; status: string; place: string | null; studentId: string; name: string; course: string | null };
const DAY = 86_400_000, HOUR = 72, START = 9, END = 18;
const monday = (t: number) => { const d = new Date(dayStart(t)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); };
/** The working week to open on: this one, or the coming one when today is Sunday. */
const workWeek = (t: number) => { const d = new Date(dayStart(t)); if (d.getDay() === 0) d.setDate(d.getDate() + 1); return monday(d.getTime()); };
const addDays = (t: number, n: number) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const hourOf = (t: number) => { const d = new Date(t); return d.getHours() + d.getMinutes() / 60; };
const short = (t: number) => clock(t).replace(/ (AM|PM)$/, '');

/** A week of sessions, each block as tall as the session is long, so a 15-minute call looks like 15 minutes. */
export function Calendar({ me }: { me: Me }) {
  const [week, setWeek] = useState(workWeek(Date.now()));
  const [now, setNow] = useState(Date.now());
  const [sel, setSel] = useState('');
  const [booking, setBooking] = useState<number | null>(null);
  const { data, reload } = useData<{ rows: Evt[] }>(`/api/calendar?from=${week}&to=${addDays(week, 6)}`, ['queue']);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(t); }, []);
  useEffect(() => { if (!sel) return; const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(''); }; document.addEventListener('keydown', key); return () => document.removeEventListener('keydown', key); }, [sel]);

  const days = Array.from({ length: 6 }, (_, i) => addDays(week, i));
  const today = dayStart(now);
  const nowH = hourOf(now);
  const showNow = days.includes(today) && nowH >= START && nowH <= END;
  const events = data?.rows || [];
  const next = events.filter((e) => e.startAt + e.minutes * 60_000 > now && e.status !== 'done').slice(0, 4);
  const title = new Date(addDays(week, 3));

  const set = async (id: string, status: string) => { try { await api('PATCH', `/api/appointments/${id}`, { status }); setSel(''); reload(); } catch (e) { toast(explain(e)); } };
  const slotClick = (day: number, e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (sel) return setSel('');
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
    const h = START + Math.floor((y / HOUR) * 4) / 4;
    setBooking(day + h * 3_600_000);
  };

  return (
    <section className="view fit">
      <div className="head">
        <h1><Tile />{title.toLocaleDateString('en-IN', { month: 'long' })} <span>{title.getFullYear()}</span></h1>
        <div className="acts">
          <button className="btn" onClick={() => setWeek(workWeek(Date.now()))}>This week</button>
          <button className="btn icon" aria-label="Previous week" onClick={() => setWeek(addDays(week, -7))}><ChevronLeft className="ic" /></button>
          <button className="btn icon" aria-label="Next week" onClick={() => setWeek(addDays(week, 7))}><ChevronRight className="ic" /></button>
          <button className="btn primary" onClick={() => setBooking(0)}><Plus className="ic" />Session</button>
        </div>
      </div>
      <div className="cal">
        <div className="stack">
          <div className="card mini"><MiniMonth week={week} today={today} onPick={(t) => setWeek(monday(t))} /></div>
          <div className="card">
            <div className="card-h">Up next</div>
            <div className="card-b">
              {next.length === 0 ? <p className="sub">Nothing else this week.</p> : (
                <div className="agenda compact">{next.map((e) => [
                  <ChannelIcon key={e.id + 'i'} channel={e.kind} />,
                  <a key={e.id} href={`#/student/${e.studentId}`}><b>{e.name}</b><small>{dayStart(e.startAt) === today ? '' : `${new Date(e.startAt).toLocaleDateString('en-IN', { weekday: 'short' })} · `}{clock(e.startAt)} · {e.minutes} min</small></a>,
                ])}</div>
              )}
            </div>
          </div>
          <div className="key"><span><i />Call</span><span><i data-kind="video" />Video</span><span><i data-kind="visit" />Campus visit</span><span><i className="maybe" />Tentative</span></div>
        </div>
        <div className="card week">
          <div className="week-h"><div />{days.map((d) => <div key={d} className={cx(d === today && 'now')}>{new Date(d).toLocaleDateString('en-IN', { weekday: 'short' })}<b>{new Date(d).getDate()}</b></div>)}</div>
          <div className="grid">
            <div className="hours">
              {Array.from({ length: END - START }, (_, i) => <div key={i} style={showNow && Math.abs(START + i - nowH) < 0.3 ? { visibility: 'hidden' } : undefined}>{((START + i + 11) % 12) + 1} {START + i < 12 ? 'AM' : 'PM'}</div>)}
              {showNow && <div className="t" style={{ top: (nowH - START) * HOUR - 7 }}>{short(now)}</div>}
            </div>
            {days.map((d, col) => (
              <div className="daycol" key={d} onClick={(e) => slotClick(d, e)}>
                {showNow && d === today && <div className="nowline" style={{ top: (nowH - START) * HOUR }} />}
                {events.filter((e) => dayStart(e.startAt) === d).map((e) => {
                  const s = Math.max(START, hourOf(e.startAt));
                  const top = (s - START) * HOUR + 1;
                  const height = Math.max(16, (e.minutes / 60) * HOUR - 2);
                  const state = sel === e.id ? 'sel' : e.status === 'done' ? 'done' : e.status === 'tentative' ? 'maybe' : '';
                  const range = `${short(e.startAt)} – ${clock(e.startAt + e.minutes * 60_000)}`;
                  return [
                    <button key={e.id} className={cx('evt', e.minutes >= 30 && 'tall', state)} data-kind={e.kind} style={{ top, height }} title={`${KIND[e.kind]}, ${range}`} onClick={() => setSel(sel === e.id ? '' : e.id)}>
                      {e.minutes >= 30 ? <><div><ChannelIcon channel={e.kind} /><b>{e.name}</b></div><span>{range}</span></> : <><ChannelIcon channel={e.kind} /><b>{e.name}</b></>}
                    </button>,
                    sel === e.id && (
                      <div key="pop" className={cx('pop', col < 2 && 'flip')} style={{ top: Math.min(top, (END - START) * HOUR - 190) }}>
                        <div><h2>{KIND[e.kind]}</h2><p className="sub">{e.name}{e.course ? ` · ${e.course}` : ''}</p></div>
                        <dl>
                          <dt><Clock className="ic" /></dt><dd>{new Date(e.startAt).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}, {range}</dd>
                          {e.place && <><dt><MapPin className="ic" /></dt><dd>{e.place}</dd></>}
                        </dl>
                        <div className="btn-row">
                          <button className="btn sm primary" onClick={() => go(`/student/${e.studentId}`)}>Open student</button>
                          {e.status !== 'done' && <button className="btn sm" onClick={() => set(e.id, 'done')}>Done</button>}
                          {e.status !== 'done' && <button className="btn sm ghost" onClick={() => set(e.id, 'cancelled')}>Cancel</button>}
                        </div>
                      </div>
                    ),
                  ];
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
      {booking !== null && <SessionDialog at={booking || undefined} onClose={() => setBooking(null)} onDone={() => { setBooking(null); reload(); }} />}
    </section>
  );
}

function MiniMonth({ week, today, onPick }: { week: number; today: number; onPick: (t: number) => void }) {
  const anchor = new Date(addDays(week, 3));
  const first = monday(new Date(anchor.getFullYear(), anchor.getMonth(), 1).getTime());
  const cells = Array.from({ length: 42 }, (_, i) => addDays(first, i)).filter((_, i, all) => i < 35 || new Date(all[35]).getMonth() === anchor.getMonth());
  return (
    <div className="mini-g">
      {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => <span className="dow" key={i}>{d}</span>)}
      {cells.map((t) => { const d = new Date(t); const inWeek = t >= week && t < addDays(week, 6); return (
        <button key={t} className={cx(d.getMonth() !== anchor.getMonth() && 'off', inWeek && 'wk', t === week && 'a', t === addDays(week, 5) && 'z', t === today && 'now')} onClick={() => onPick(t)} aria-label={d.toDateString()}>
          {t === today ? <b>{d.getDate()}</b> : d.getDate()}
        </button>
      ); })}
    </div>
  );
}
