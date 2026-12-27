import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Me } from '../App';
import { api, useData } from '../lib/api';
import { ago, ROLE } from '../lib/fmt';
import { cx, Pages, Pick, Tile, toast } from '../lib/ui';
import { AlertCard, type Alert } from './Team';

type Row = { seq: number; at: number; actorId: string | null; actor: string; role: string | null; device: string | null; network: string; action: string; targetId: string | null; target: string | null; detail: string | null; result: string };
type Data = { total: number; page: number; pages: number; rows: Row[]; chain: { ok: boolean; entries: number; brokenAt?: number; checkedAt: number }; people: { id: string; name: string }[]; alerts: Alert[] };

const ACTION: Record<string, string> = {
  'access.denied': 'Access attempt', 'auth.signin': 'Signed in', 'auth.signout': 'Signed out', 'session.revoked': 'Session ended',
  'student.escalate': 'Escalated a student', 'escalation.settle': 'Settled an escalation', 'chat.contact_removed': 'Contact removed from a staff message', 'report.summary': 'Downloaded summary figures',
  'student.view': 'Viewed student', 'student.create': 'Added student', 'student.stage': 'Changed stage', 'student.assign': 'Assigned student', 'student.erase': 'Erased student data',
  'students.list': 'Opened the student list', 'students.search': 'Searched students', 'queue.view': 'Opened Today', 'pipeline.view': 'Opened the pipeline', 'calendar.view': 'Opened the calendar', 'team.view': 'Opened Team',
  'contact.reveal': 'Revealed contact', 'consent.update': 'Updated consent', 'message.send': 'Sent a message', 'call.start': 'Started a call', 'video.start': 'Started a video session',
  'copy.blocked': 'Tried to copy', 'print.blocked': 'Tried to print', 'export.blocked': 'Tried to export',
  'device.enrol': 'Registered a device', 'device.revoke': 'Revoked a device', 'device.code': 'Created an enrolment code', 'network.add': 'Added an office network', 'network.remove': 'Removed an office network',
  'alert.resolve': 'Reviewed an alert', 'settings.change': 'Changed a setting', 'gateway.simulate': 'Ran a channel test', 'walkin.view': 'Opened the walk-in list',
  'student.edit': 'Edited student details', 'student.match': 'Matched a number already on file', 'student.lost': 'Closed as lost', 'student.reopen': 'Reopened student',
  'note.add': 'Added a note', 'visit.log': 'Logged a visit', 'appointment.book': 'Booked a session', 'appointment.change': 'Changed a session', 'appointment.cancel': 'Cancelled a session', 'booking.create': 'Booking from the website',
  'payment.record': 'Recorded a payment', 'payment.void': 'Voided a payment', 'walkin.arrive': 'Marked a visitor as arrived', 'walkin.edit': 'Corrected a walk-in entry',
  'staff.add': 'Added a staff account', 'staff.change': 'Changed a staff account', 'staff.password': 'Issued a temporary password', 'audit.view': 'Opened the access log', 'audit.rekey': 'Access log key started',
};
const GROUPS: [string, string][] = [['', 'All actions'], ['student.view', 'Viewed student'], ['students', 'Lists and searches'], ['contact.reveal', 'Revealed contact'], ['message', 'Messages'], ['call', 'Calls'], ['auth', 'Sign-ins'], ['access', 'Access attempts'], ['copy', 'Copy attempts'], ['device', 'Devices']];
const stamp = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour12: false });

/** Every view, send, reveal and refusal, in an append-only log whose entries are chained by hash. */
export function AccessLog({ me, query }: { me: Me; query: URLSearchParams }) {
  const [q, setQ] = useState(query.get('q') || '');
  const [term, setTerm] = useState(q);
  const [person, setPerson] = useState('');
  const [action, setAction] = useState(query.get('action') || '');
  const [days, setDays] = useState(query.get('q') ? '7' : '1');
  const [blocked, setBlocked] = useState(query.get('result') === 'blocked');
  const [page, setPage] = useState(1);
  useEffect(() => { const t = setTimeout(() => { setTerm(q.trim()); setPage(1); }, 300); return () => clearTimeout(t); }, [q]);
  const params = new URLSearchParams({ page: String(page), days });
  if (term) params.set('q', term);
  if (person) params.set('person', person);
  if (action) params.set('action', action);
  if (blocked) params.set('result', 'blocked');
  const { data, reload } = useData<Data>(`/api/audit?${params}`, ['alert']);
  const pick = (set: (v: any) => void) => (v: any) => { set(v); setPage(1); };
  const verify = async () => { const r = await api('POST', '/api/audit/verify'); toast(r.ok ? `Verified ${r.entries.toLocaleString('en-IN')} entries. Nothing was altered.` : `The chain breaks at entry ${r.brokenAt}.`); reload(); };
  const multiDay = days !== '1';

  return (
    <section className="view">
      <div className="head">
        <h1><Tile />Access log</h1>
        {data && <button className={cx('state', !data.chain.ok && 'late')} onClick={verify} title="Check every entry again">
          <span className={cx('dot', data.chain.ok ? 'mint' : 'coral')} />{data.chain.ok ? `Log verified ${ago(data.chain.checkedAt) === 'Just now' ? 'just now' : `${ago(data.chain.checkedAt)} ago`}` : `Log altered at entry ${data.chain.brokenAt}`}
        </button>}
      </div>
      {data?.alerts.map((a) => <AlertCard key={a.id} alert={a} onDone={reload} />)}
      <div className="filters">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people, students, devices" aria-label="Search the log" /></label>
        <Pick label="Person" value={person} onChange={pick(setPerson)} options={[['', 'Everyone'], ...(data?.people || []).map((p) => [p.id, p.name] as const)]} />
        <Pick label="Action" value={action} onChange={pick(setAction)} options={GROUPS} />
        <Pick label="Period" value={days} onChange={pick(setDays)} options={[['1', 'Today'], ['7', 'Last 7 days'], ['30', 'Last 30 days']]} />
        <span className="sp" />
        <div className="seg"><button aria-pressed={!blocked} onClick={() => pick(setBlocked)(false)}>All</button><button aria-pressed={blocked} onClick={() => pick(setBlocked)(true)}>Blocked</button></div>
      </div>
      <div className="card scroll">
        {data && data.rows.length === 0 ? <div className="empty"><b>No entries</b>Nothing matches these filters.</div> : (
          <table className="tbl">
            <thead><tr><th>Time</th><th>Person</th><th>Action</th><th>Student</th><th>Device</th><th>Network</th><th>Result</th></tr></thead>
            <tbody>{data?.rows.map((r) => (
              <tr key={r.seq}>
                <td className="t mono">{stamp(r.at)}{multiDay && <small>{new Date(r.at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</small>}</td>
                <td>{r.actor}{r.role && <small>{ROLE[r.role] || r.role}</small>}</td>
                <td className="wrap">{ACTION[r.action] || r.action}{r.detail && <small>{r.detail}</small>}</td>
                <td>{r.target && r.action.startsWith('student') || r.targetId?.startsWith('stu') ? r.target : <span className="t">–</span>}</td>
                <td>{r.device || <span className="t">Not registered</span>}</td>
                <td>{r.network === 'office' ? 'Office' : 'Outside'}</td>
                <td><span className={cx('state', r.result === 'blocked' && 'late')}><span className={cx('dot', r.result === 'blocked' ? 'coral' : 'mint')} />{r.result === 'blocked' ? 'Blocked' : 'Allowed'}</span></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {data && data.total > 0 && <Pages page={data.page} pages={data.pages} total={data.total} noun="entries" onPage={setPage} />}
      </div>
    </section>
  );
}
