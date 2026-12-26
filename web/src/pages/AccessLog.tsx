import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Me } from '../App';
import { api, useData } from '../lib/api';
import { ago, ROLE } from '../lib/fmt';
import { cx, Pages, toast } from '../lib/ui';
import { AlertCard, type Alert } from './Team';

type Row = { seq: number; at: number; actorId: string | null; actor: string; role: string | null; device: string | null; network: string; action: string; targetId: string | null; target: string | null; detail: string | null; result: string };
type Data = { total: number; page: number; pages: number; rows: Row[]; chain: { ok: boolean; entries: number; brokenAt?: number; checkedAt: number }; people: { id: string; name: string }[]; alerts: Alert[] };

const ACTION: Record<string, string> = {
  'access.denied': 'Access attempt', 'auth.signin': 'Signed in', 'auth.signout': 'Signed out', 'session.revoked': 'Session ended',
  'student.view': 'Viewed student', 'student.create': 'Added student', 'student.stage': 'Changed stage', 'student.assign': 'Assigned student', 'student.erase': 'Erased student data',
  'students.list': 'Opened the student list', 'students.search': 'Searched students', 'queue.view': 'Opened Today', 'pipeline.view': 'Opened the pipeline', 'calendar.view': 'Opened the calendar', 'team.view': 'Opened Team',
  'contact.reveal': 'Revealed contact', 'consent.update': 'Updated consent', 'message.send': 'Sent a message', 'call.start': 'Started a call', 'video.start': 'Started a video session',
  'copy.blocked': 'Tried to copy', 'print.blocked': 'Tried to print', 'export.blocked': 'Tried to export',
  'device.enrol': 'Registered a device', 'device.revoke': 'Revoked a device', 'device.code': 'Created an enrolment code', 'network.add': 'Added an office network', 'network.remove': 'Removed an office network',
  'alert.resolve': 'Reviewed an alert', 'settings.change': 'Changed a setting', 'gateway.simulate': 'Ran a channel test',
};
const GROUPS = [['', 'Action'], ['student.view', 'Viewed student'], ['students', 'Lists and searches'], ['contact.reveal', 'Revealed contact'], ['message', 'Messages'], ['call', 'Calls'], ['auth', 'Sign-ins'], ['access', 'Access attempts'], ['copy', 'Copy attempts'], ['device', 'Devices']];
const stamp = (t: number) => new Date(t).toLocaleTimeString('en-GB', { hour12: false });

/** Every view, send, reveal and refusal, in an append-only log whose entries are chained by hash. */
export function AccessLog({ me, query }: { me: Me; query: URLSearchParams }) {
  const [q, setQ] = useState(query.get('q') || '');
  const [term, setTerm] = useState(q);
  const [person, setPerson] = useState('');
  const [action, setAction] = useState('');
  const [days, setDays] = useState(query.get('q') ? '7' : '1');
  const [blocked, setBlocked] = useState(false);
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
        <h1>Access log</h1>
        {data && <button className={cx('state', !data.chain.ok && 'late')} onClick={verify} title="Check every entry again">
          <span className={cx('dot', data.chain.ok ? 'mint' : 'coral')} />{data.chain.ok ? `Log verified ${ago(data.chain.checkedAt) === 'Just now' ? 'just now' : `${ago(data.chain.checkedAt)} ago`}` : `Log altered at entry ${data.chain.brokenAt}`}
        </button>}
      </div>
      {data?.alerts.map((a) => <AlertCard key={a.id} alert={a} onDone={reload} />)}
      <div className="filters">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search people, students, devices" aria-label="Search the log" /></label>
        <select className="btn" value={person} onChange={(e) => pick(setPerson)(e.target.value)} aria-label="Person"><option value="">Person</option>{data?.people.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
        <select className="btn" value={action} onChange={(e) => pick(setAction)(e.target.value)} aria-label="Action">{GROUPS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}</select>
        <select className="btn" value={days} onChange={(e) => pick(setDays)(e.target.value)} aria-label="Period"><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option></select>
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
