import { ChevronLeft, ChevronRight, Clock, MapPin, Plus, UserRound } from 'lucide-react';
import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react';
import type { Me } from '../App';
import { api, ApiError, explain, useData } from '../lib/api';
import { addDays, at, clock, dayStart, fromLocalInput, KIND, longDate, parts, shortDate, toLocalInput, weekday } from '../lib/fmt';
import { Avatar, ChannelIcon, cx, Dialog, go, Loading, LoadError, Pick, SelectField, Tile, toast, useAction } from '../lib/ui';
import { SessionDialog } from './Session';

type Evt = { id: string; kind: string; startAt: number; minutes: number; status: string; place: string | null; studentId: string; name: string; course: string | null; ownerId: string | null; ownerName: string | null };
type Data = { rows: Evt[]; owners: { id: string; name: string }[] };
const MIN = 60_000, HOUR = 72, OPENS = 9, CLOSES = 18; // a grid hour is 72px tall; the office day runs 9 AM to 6 PM unless a session says otherwise
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const GONE = 'That session is no longer on the calendar.';
const pad = (n: number) => String(n).padStart(2, '0');
// Everything below is worked out on the office clock with parts() and at(), so a browser in another time zone draws the same week.
const monday = (t: number) => { const p = parts(t); return at(p.year, p.month, p.day - ((p.weekday + 6) % 7)); };
const hourOf = (t: number) => { const p = parts(t); return p.hour + p.minute / 60; };
const short = (t: number) => clock(t).replace(/ (AM|PM)$/, '');
const timeLabel = (h: number, m: number) => `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
const gone = (e: unknown) => e instanceof ApiError && e.status === 404;

/** Whose session this is, when it is someone else's: a team lead sees the team's sessions and a manager everyone's. */
const ownerOf = (e: Evt, me: Me): string => (e.ownerId && e.ownerId !== me.id ? e.ownerName || '' : '');

/**
 * Ties an answer to the address it was asked for. useData keeps the last rows while a new address loads, which is right
 * for a reload of the same list; after the week or a filter changes, the old rows and an old failure are not the new ones.
 */
export function useFresh<T>(q: { data: T | null; error: unknown; reload: () => Promise<unknown> }, url: string) {
  const data = useRef({ value: q.data, url });
  const error = useRef({ value: q.error, url });
  if (data.current.value !== q.data) data.current = { value: q.data, url };
  if (error.current.value !== q.error) error.current = { value: q.error, url };
  return { data: data.current.url === url ? q.data : null, error: error.current.url === url ? q.error : null, reload: q.reload };
}

/** Sessions that overlap share their column side by side, so none is drawn over another. */
function lanes(day: Evt[]) {
  const out = new Map<string, { lane: number; of: number }>();
  let group: [Evt, number][] = [];
  let ends: number[] = []; // when each lane of the group is free again
  const close = () => { for (const [e, lane] of group) out.set(e.id, { lane, of: ends.length }); group = []; ends = []; };
  for (const e of [...day].sort((a, b) => a.startAt - b.startAt || b.minutes - a.minutes)) {
    if (ends.every((t) => t <= e.startAt)) close();
    let lane = ends.findIndex((t) => t <= e.startAt);
    if (lane < 0) lane = ends.length;
    ends[lane] = e.startAt + e.minutes * MIN;
    group.push([e, lane]);
  }
  close();
  return out;
}

/** A week of sessions, each block as tall as the session is long, so a 15-minute call looks like 15 minutes. */
export function Calendar({ me }: { me: Me }) {
  const [week, setWeek] = useState(() => monday(Date.now()));
  // On a Sunday the working week is over. The calendar opens on the week that starts tomorrow, unless something is
  // booked for today: that is known only once this week's sessions have arrived.
  const [deciding, setDeciding] = useState(() => parts(Date.now()).weekday === 0);
  const [now, setNow] = useState(Date.now());
  const [sel, setSel] = useState<{ id: string; flip: boolean } | null>(null);
  const [booking, setBooking] = useState<number | null>(null);
  const [moving, setMoving] = useState('');
  const [owner, setOwner] = useState(''); // one person's sessions, or everyone's the viewer may see
  const url = `/api/calendar?from=${week}&to=${addDays(week, 7)}${owner ? `&owner=${owner}` : ''}`;
  const all = useData<Data>(url, ['queue']);
  const q = useFresh(all, url);
  const owners = all.data?.owners || [];
  const rows = deciding ? null : q.data?.rows ?? null;
  const today = dayStart(now);

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!deciding || !q.data) return;
    if (!q.data.rows.some((e) => dayStart(e.startAt) === dayStart())) setWeek(addDays(week, 7));
    setDeciding(false);
  }, [deciding, q.data]);
  useEffect(() => {
    if (!sel) return;
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setSel(null); };
    // A click on the grid is left to the grid, which closes the details without opening a new session.
    const away = (e: MouseEvent) => { if (!(e.target instanceof Element) || !e.target.closest('.pop, .daycol')) setSel(null); };
    document.addEventListener('keydown', key);
    document.addEventListener('mousedown', away);
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('mousedown', away); };
  }, [sel]);
  // A session can leave the calendar under an open screen: someone cancels it, or the demo data is rebuilt. Let go of it.
  const toMove = rows?.find((e) => e.id === moving);
  useEffect(() => {
    if (!rows) return;
    if (sel && !rows.some((e) => e.id === sel.id)) setSel(null);
    if (moving && !toMove) { setMoving(''); toast(GONE); }
  }, [rows]);

  const sunday = addDays(week, 6);
  const days = Array.from({ length: rows?.some((e) => dayStart(e.startAt) === sunday) ? 7 : 6 }, (_, i) => addDays(week, i));
  const events = rows || [];
  // The grid starts and ends with the office day, and earlier or later when a session this week needs it.
  const first = Math.min(OPENS, ...events.map((e) => Math.floor(hourOf(e.startAt))));
  const last = Math.max(CLOSES, ...events.map((e) => Math.min(24, Math.ceil(hourOf(e.startAt) + e.minutes / 60))));
  const height = (last - first) * HOUR;
  const nowH = hourOf(now);
  const showNow = days.includes(today) && nowH >= first && nowH <= last;
  const next = events.filter((e) => e.startAt + e.minutes * MIN > now && e.status !== 'done').slice(0, 4);
  const title = parts(addDays(week, 3));

  const [setStatus, saving] = useAction(async (e: Evt, status: string) => {
    try { await api('PATCH', `/api/appointments/${e.id}`, { status }); }
    catch (err) { if (!gone(err)) throw err; toast(GONE); }
    setSel(null);
    await q.reload();
  });
  const open = (t: number) => { setSel(null); setWeek(monday(t)); setDeciding(false); };
  const thisWeek = () => { const t = Date.now(); setSel(null); setWeek(monday(t)); setDeciding(parts(t).weekday === 0); };
  const slotClick = (day: number, e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return;
    if (sel) return setSel(null);
    const quarters = Math.floor(((e.clientY - e.currentTarget.getBoundingClientRect().top) / HOUR) * 4);
    const p = parts(day);
    const t = at(p.year, p.month, p.day, first + Math.floor(quarters / 4), (quarters % 4) * 15);
    setBooking(t > Date.now() ? t : 0); // a slot that has passed opens the dialog on its usual next free time
  };
  // The details open beside the session, on the side that has room for them.
  const pick = (e: Evt, el: HTMLElement) => setSel(sel?.id === e.id ? null : { id: e.id, flip: (el.parentElement?.offsetLeft || 0) < 300 });

  return (
    <section className="view fit">
      <div className="head">
        <h1><Tile />{MONTHS[title.month - 1]} <span>{title.year}</span></h1>
        <div className="acts">
          {owners.length > 1 && <Pick label="Person" value={owner} onChange={(v) => { setSel(null); setOwner(v); }} options={[['', 'Everyone'], ...owners.map((p) => [p.id, p.id === me.id ? 'My sessions' : p.name] as const)]} />}
          <button className="btn" onClick={thisWeek}>This week</button>
          <button className="btn icon" aria-label="Previous week" onClick={() => open(addDays(week, -7))}><ChevronLeft className="ic" /></button>
          <button className="btn icon" aria-label="Next week" onClick={() => open(addDays(week, 7))}><ChevronRight className="ic" /></button>
          <button className="btn primary" onClick={() => setBooking(0)}><Plus className="ic" />Session</button>
        </div>
      </div>
      {deciding ? (q.error ? <LoadError error={q.error} onRetry={q.reload} what="the calendar" /> : <Loading what="the calendar" />) : (
        <div className="cal">
          <div className="stack">
            <div className="card mini"><MiniMonth week={week} span={days.length} today={today} onPick={open} /></div>
            <div className="card">
              <div className="card-h">Up next</div>
              <div className="card-b">
                {!rows ? <p className="sub" role="status">{q.error ? 'Not loaded.' : 'Loading…'}</p> : next.length === 0 ? <p className="sub">Nothing else this week.</p> : (
                  <div className="agenda compact">{next.map((e) => [
                    <ChannelIcon key={e.id + 'i'} channel={e.kind} />,
                    <a key={e.id} href={`#/student/${e.studentId}`}><b>{e.name}</b><small>{dayStart(e.startAt) === today ? '' : `${weekday(e.startAt)} · `}{clock(e.startAt)} · {e.minutes} min</small></a>,
                  ])}</div>
                )}
              </div>
            </div>
            <div className="key"><span><i />Call</span><span><i data-kind="video" />Video</span><span><i data-kind="visit" />Campus visit</span><span><i className="maybe" />Tentative</span></div>
          </div>
          <div className={cx('card week', !rows && !q.error && 'wait')} style={{ '--days': days.length } as CSSProperties} aria-busy={!rows && !q.error}>
            <div className="week-h"><div />{days.map((d) => <div key={d} className={cx(d === today && 'now')}>{weekday(d)}<b>{parts(d).day}</b></div>)}</div>
            {!rows && q.error ? <LoadError error={q.error} onRetry={q.reload} what="this week" /> : (
              <div className="grid">
                <div className="hours">
                  {Array.from({ length: last - first }, (_, i) => <div key={i} style={showNow && Math.abs(first + i - nowH) < 0.3 ? { visibility: 'hidden' } : undefined}>{timeLabel((first + i) % 24, 0).replace(':00', '')}</div>)}
                  {showNow && <div className="t" style={{ top: (nowH - first) * HOUR - 7 }}>{short(now)}</div>}
                </div>
                {days.map((d) => {
                  const mine = events.filter((e) => dayStart(e.startAt) === d);
                  const lane = lanes(mine);
                  return (
                    <div className="daycol" key={d} style={{ height }} onClick={(e) => slotClick(d, e)}>
                      {showNow && d === today && <div className="nowline" style={{ top: (nowH - first) * HOUR }} />}
                      {mine.map((e) => {
                        const top = (hourOf(e.startAt) - first) * HOUR + 1;
                        const tall = Math.min(Math.max(16, (e.minutes / 60) * HOUR - 2), height - top); // a session that runs past midnight stops at the foot of its day
                        const { lane: n, of } = lane.get(e.id)!;
                        const state = sel?.id === e.id ? 'sel' : e.status === 'done' ? 'done' : e.status === 'tentative' ? 'maybe' : '';
                        const range = `${short(e.startAt)} – ${clock(e.startAt + e.minutes * MIN)}`;
                        const owner = ownerOf(e, me);
                        return [
                          <button key={e.id} className={cx('evt', e.minutes >= 30 && 'tall', of > 1 && 'shared', state)} data-kind={e.kind} style={{ top, height: tall, '--lane': n, '--of': of } as CSSProperties}
                            title={`${KIND[e.kind]}, ${range}${owner ? `, ${owner}` : ''}`} aria-expanded={sel?.id === e.id} onClick={(ev) => pick(e, ev.currentTarget)}>
                            {e.minutes >= 30 ? <><div><ChannelIcon channel={e.kind} /><b>{e.name}</b></div><span>{range}{owner && ` · ${owner.split(' ')[0]}`}</span></> : <><ChannelIcon channel={e.kind} /><b>{e.name}</b></>}
                          </button>,
                          sel?.id === e.id && <div key="shade" className="pop-shade" onClick={() => setSel(null)} />,
                          sel?.id === e.id && (
                            <div key="pop" className={cx('pop', sel.flip && 'flip')} role="dialog" aria-label={`${KIND[e.kind]} with ${e.name}`} style={top < height / 2 ? { top } : { bottom: Math.max(0, height - top - tall) }}>
                              <div><h2>{KIND[e.kind]}</h2><p className="sub">{e.name}{e.course ? ` · ${e.course}` : ''}</p></div>
                              <dl>
                                <dt><Clock className="ic" /></dt><dd>{shortDate(e.startAt)}, {range}</dd>
                                {e.place && <><dt><MapPin className="ic" /></dt><dd>{e.place}</dd></>}
                                {owner && <><dt><UserRound className="ic" /></dt><dd>{owner}</dd></>}
                              </dl>
                              <div className="btn-row">
                                <button className="btn sm primary" onClick={() => go(`/student/${e.studentId}`)}>Open student</button>
                                {e.status === 'done'
                                  ? <button className="btn sm" disabled={saving} aria-busy={saving} onClick={() => setStatus(e, 'booked')}>Not done</button>
                                  : <>
                                    <button className="btn sm" disabled={saving} onClick={() => { setSel(null); setMoving(e.id); }}>Move</button>
                                    <button className="btn sm" disabled={saving} aria-busy={saving} onClick={() => setStatus(e, 'done')}>Done</button>
                                    <button className="btn sm ghost" disabled={saving} aria-busy={saving} onClick={() => setStatus(e, 'cancelled')}>Cancel</button>
                                  </>}
                              </div>
                            </div>
                          ),
                        ];
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
      {booking !== null && <SessionDialog at={booking || undefined} onClose={() => setBooking(null)} onDone={() => { setBooking(null); q.reload(); }} />}
      {toMove && (
        <MoveDialog e={toMove} onClose={() => setMoving('')}
          onGone={() => { setMoving(''); toast(GONE); q.reload(); }}
          onDone={(t) => { setMoving(''); if (monday(t) === week) q.reload(); else open(t); }} />
      )}
    </section>
  );
}

/** The next five weeks, named the way the rest of the app names days. The session's own day is kept when it is not among them. */
function dayChoices(current: string): [string, string][] {
  const out: [string, string][] = [];
  const start = dayStart();
  for (let i = 0; i < 35; i++) {
    const t = addDays(start, i);
    out.push([toLocalInput(t).date, i === 0 ? `Today, ${shortDate(t)}` : i === 1 ? `Tomorrow, ${shortDate(t)}` : shortDate(t)]);
  }
  if (!out.some(([v]) => v === current)) out.unshift([current, shortDate(fromLocalInput(current, '12:00'))]);
  return out;
}
/** Quarter-hour starts across the working day, and the session's own time when it is outside them. */
function timeChoices(current: string): [string, string][] {
  const out: [string, string][] = [];
  for (let h = 8; h < 20; h++) for (let m = 0; m < 60; m += 15) out.push([`${pad(h)}:${pad(m)}`, timeLabel(h, m)]);
  if (!out.some(([v]) => v === current)) { const [h, m] = current.split(':').map(Number); out.push([current, timeLabel(h!, m!)]); out.sort((a, b) => a[0].localeCompare(b[0])); }
  return out;
}

/** Moves a booked session to another day or time. The reason a time cannot be used is shown beside the choice. */
function MoveDialog({ e, onClose, onDone, onGone }: { e: Evt; onClose: () => void; onDone: (startAt: number) => void; onGone: () => void }) {
  const [was] = useState(() => ({ ...toLocalInput(e.startAt), at: e.startAt }));
  const [date, setDate] = useState(was.date);
  const [time, setTime] = useState(was.time);
  const [error, setError] = useState('');
  const startAt = fromLocalInput(date, time);
  const changed = startAt !== was.at;
  const past = changed && startAt < Date.now();
  const [save, busy] = useAction(async () => {
    try { await api('PATCH', `/api/appointments/${e.id}`, { startAt }); }
    catch (err) { if (gone(err)) return onGone(); setError(explain(err)); throw err; }
    toast(`Moved to ${shortDate(startAt)}, ${clock(startAt)}.`);
    onDone(startAt);
  }, { quiet: true });
  const choose = (set: (v: string) => void) => (v: string) => { set(v); setError(''); };
  const submit = (ev: FormEvent) => { ev.preventDefault(); if (changed && !past) save(); };

  return (
    <Dialog title="Move session" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <div className="slot"><Avatar name={e.name} /><span><b>{e.name}</b><small>{KIND[e.kind]} · {e.minutes} min · now {shortDate(was.at)}, {clock(was.at)}</small></span></div>
          <div className="two">
            <SelectField label="Date" value={date} onChange={choose(setDate)} options={dayChoices(was.date)} />
            <SelectField label="Time" value={time} onChange={choose(setTime)} options={timeChoices(was.time)} />
          </div>
          {(past || error) && <p className="err" role="alert">{past ? 'Choose a time in the future.' : error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || !changed || past} aria-busy={busy}>Move session</button></div>
      </form>
    </Dialog>
  );
}

function MiniMonth({ week, span, today, onPick }: { week: number; span: number; today: number; onPick: (t: number) => void }) {
  const anchor = parts(addDays(week, 3));
  const first = monday(at(anchor.year, anchor.month, 1));
  const cells = Array.from({ length: 42 }, (_, i) => addDays(first, i)).filter((_, i, all) => i < 35 || parts(all[35]!).month === anchor.month);
  return (
    <div className="mini-g">
      {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((d, i) => <span className="dow" key={i}>{d}</span>)}
      {cells.map((t) => { const d = parts(t); const inWeek = t >= week && t < addDays(week, span); return (
        <button key={t} className={cx(d.month !== anchor.month && 'off', inWeek && 'wk', t === week && 'a', t === addDays(week, span - 1) && 'z', t === today && 'now')} onClick={() => onPick(t)} aria-label={longDate(t)}>
          {t === today ? <b>{d.day}</b> : d.day}
        </button>
      ); })}
    </div>
  );
}
