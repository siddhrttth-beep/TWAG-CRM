import { ChevronDown, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import type { Me } from '../App';
import { api, ApiError, useData } from '../lib/api';
import { ago, clock, rupeesShort, span } from '../lib/fmt';
import { Avatar, ChannelIcon, cx, Dialog, PeopleMenu, Tile, toast, useAction, useOnce, useOpen, Waiting } from '../lib/ui';
import { EscalationsCard } from './Escalations';

export type Alert = { id: string; kind: string; userId: string | null; title: string; detail: string; at: number };
type Person = { id: string; name: string; role: string; status: string; presence: string; open: number; waiting: number; oldestWaitMs: number | null; overdue: number; firstReplyMs: number | null; enrolled: number; fees: number };
type Lead = { id: string; name: string; course: string | null; source: string | null; lastChannel: string | null; createdAt: number; suggest: { id: string; name: string; open: number } | null };
type Data = {
  figures: { waiting: number; waitingOverHour: number; firstReplyMs: number | null; firstReplyTargetMs: number; unassigned: number; oldestUnassignedMs: number | null; enrolled: number; fees: number; feesDue: number; lost: number; lostTop: string | null };
  counsellors: Person[]; unassigned: Lead[]; channels: { channel: string; label: string; provider: string; mode: string; today: number }[]; autoAssign: boolean; canToggleAuto: boolean; alerts: Alert[];
};

export function AlertCard({ alert, onDone }: { alert: Alert; onDone: () => unknown }) {
  const [open, setOpen] = useState(false);
  // Each choice has its own key: a retry of the same choice is the same review, the other choice never passes for it.
  const [keeping] = useOnce();
  const [resuming] = useOnce();
  // On the shared demo a pause holds one visitor's browser for a couple of minutes, and the account goes on working.
  const oneDevice = alert.title.endsWith('on one device');
  const [resolve, busy] = useAction(async (resume: boolean) => {
    const r = await api<{ already: boolean }>('POST', `/api/alerts/${alert.id}/resolve`, { resume, once: resume ? resuming : keeping })
      .catch((e) => { if (e instanceof ApiError && e.status === 404) return { already: true }; throw e; }); // the alert itself is gone: nothing is left to review
    // Reviewed a moment ago, here or by someone else: the server did nothing more, so the line does not claim it did.
    toast(r.already ? 'This was already reviewed.' : resume ? (oneDevice ? 'The pause was lifted.' : 'Account resumed.') : oneDevice ? 'Marked as reviewed.' : 'Marked as reviewed. The account stays paused.');
    await onDone(); // the card leaves with the fresh list, so it cannot be reviewed a second time
    setOpen(false);
  });
  return (
    <div className="card alert">
      <span className="tile"><TriangleAlert className="ic" /></span>
      <div><b>{alert.title}</b><span>{alert.detail.replace(/\.$/, '')}, at {clock(alert.at)}.</span></div>
      <span className="sp" />
      <button className="btn sm" onClick={() => setOpen(true)}>Review</button>
      {open && (
        <Dialog title={alert.title} onClose={() => setOpen(false)} footer={<><button className="btn" disabled={busy} aria-busy={busy} onClick={() => resolve(false)}>{oneDevice ? 'Mark as reviewed' : 'Keep paused'}</button><button className="btn primary" disabled={busy} aria-busy={busy} onClick={() => resolve(true)}>{oneDevice ? 'Lift the pause' : 'Resume account'}</button></>}>
          <div className="dialog-b"><p className="sub">{alert.detail} {oneDevice ? 'It lifts by itself. The access log shows which records were opened.' : 'The account was paused automatically and the session was ended. Check the access log before resuming.'}</p></div>
        </Dialog>
      )}
    </div>
  );
}

/** Lets a paused person back in. Asked for wherever a paused account is listed, so "Keep paused" is never the last word. */
export function ResumeDialog({ person, onClose, onDone }: { person: { id: string; name: string }; onClose: () => void; onDone: () => unknown }) {
  const [resume, busy] = useAction(async () => {
    await api('POST', `/api/staff/${person.id}/resume`);
    toast(`${person.name} can sign in again.`);
    await onDone();
    onClose();
  });
  return (
    <Dialog title={`Resume ${person.name}'s account`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy} onClick={resume}>Resume account</button></>}>
      <div className="dialog-b"><p className="sub">The account was paused and its session was ended. Resuming lets them sign in again. Check the access log first if you have not.</p></div>
    </Dialog>
  );
}

export function Team({ me }: { me: Me }) {
  const q = useData<Data>('/api/team', ['queue', 'alert', 'interaction']);
  const { data, reload } = q;
  const [resuming, setResuming, closeResuming] = useOpen<Person | null>(null);
  // One hand-over at a time. The buttons stay off until the list is fresh, so a second click cannot land on a row that has already gone.
  const [assign, assigning] = useAction(async (body: object) => {
    const r = await api('POST', '/api/assign', body);
    toast(r.assigned === 1 ? 'Assigned.' : `${r.assigned} leads assigned.`);
    await reload();
  });
  const [toggleAuto, toggling] = useAction(async (on: boolean) => {
    const r = await api('POST', '/api/team/auto-assign', { on });
    toast(!r.on ? 'Automatic assignment is off. New leads wait here for you.' : r.assigned ? `Automatic assignment is on. ${r.assigned} waiting lead${r.assigned === 1 ? '' : 's'} assigned.` : 'Automatic assignment is on.');
    await reload();
  });
  if (!data) return <section className="view"><div className="head"><h1><Tile />Team</h1></div><Waiting of={q} what="the team" /></section>;
  const f = data.figures;
  const max = Math.max(40, ...data.counsellors.map((c) => c.open));
  const presence = (p: Person) => (p.status === 'paused' ? ['coral', 'Paused'] : p.presence === 'away' ? ['', 'Away'] : ['mint', 'Available']);

  return (
    <section className="view">
      <div className="head">
        <h1><Tile />Team</h1>
        {data.canToggleAuto && <label className="check" style={{ alignItems: 'center' }}><input type="checkbox" checked={data.autoAssign} disabled={toggling} onChange={() => toggleAuto(!data.autoAssign)} style={{ marginTop: 0 }} />Assign new leads automatically</label>}
      </div>
      {data.alerts.map((a) => <AlertCard key={a.id} alert={a} onDone={reload} />)}
      <div className="card figures three">
        <div><span>Waiting over 1 hour</span><b>{f.waitingOverHour}</b><small className={cx(f.waitingOverHour > 0 && 'soon')}>{f.waiting} waiting in all</small></div>
        <div><span>First reply, median</span><b>{span(f.firstReplyMs)}</b><small>Target {span(f.firstReplyTargetMs)}</small></div>
        <div><span>Unassigned leads</span><b>{f.unassigned}</b><small className={cx(f.unassigned > 0 && ((f.oldestUnassignedMs || 0) > 7_200_000 ? 'late' : (f.oldestUnassignedMs || 0) > 3_600_000 && 'soon'))}>{f.unassigned ? `Oldest ${span(f.oldestUnassignedMs)}` : 'None waiting'}</small></div>
      </div>
      <div className="split wide">
        <div className="card scroll">
          <div className="card-h">Counsellors</div>
          <table className="tbl" style={{ marginTop: 6 }}>
            <thead><tr><th>Name</th><th>Open students</th><th className="r">Waiting</th><th className="r">Oldest wait</th><th className="r">Overdue</th><th className="r">First reply</th><th className="r">Enrolled</th><th className="r">Fees</th></tr></thead>
            <tbody>{data.counsellors.map((p) => { const [dot, label] = presence(p); return (
              <tr key={p.id}>
                <td><span className="cell-id"><Avatar name={p.name} /><span><b>{p.name}</b><small className="state"><span className={cx('dot', dot)} />{label}{p.status === 'paused' && <button className="link" onClick={() => setResuming(p)}>Resume</button>}</small></span></span></td>
                <td className="num">{p.open}<span className="load"><i style={{ width: `${Math.round((p.open / max) * 100)}%` }} /></span></td>
                <td className="r num">{p.waiting}</td>
                <td className={cx('r num', p.oldestWaitMs != null && (p.oldestWaitMs > 7_200_000 ? 'late' : p.oldestWaitMs > 3_600_000 && 'soon'))}>{span(p.oldestWaitMs)}</td>
                <td className={cx('r num', p.overdue > 3 && 'late')}>{p.overdue > 3 && <span className="dot coral" />}{p.overdue}</td>
                <td className="r num">{span(p.firstReplyMs)}</td>
                <td className="r num">{p.enrolled}</td>
                <td className="r num">{p.fees ? rupeesShort(p.fees) : '–'}</td>
              </tr>
            ); })}</tbody>
          </table>
        </div>
        <div className="stack">
          <EscalationsCard />
          <div className="card">
            <div className="card-h">Unassigned <span>{data.unassigned.length}</span><span className="sp" />{data.unassigned.length > 1 && <button className="link" disabled={assigning} aria-busy={assigning} onClick={() => assign({ all: true })}>Assign all</button>}</div>
            {data.unassigned.length === 0 ? <div className="card-b"><p className="sub">{data.autoAssign ? 'Every lead has an owner. New leads go straight to the counsellor with the fewest open students.' : 'Every lead has an owner.'}</p></div> : (
              <div className="list">{data.unassigned.map((s) => (
                <div className="li" key={s.id}><Avatar name={s.name} /><div><b>{s.name}</b><small><ChannelIcon channel={s.lastChannel || 'form'} />{s.course || 'Course not set'} · {ago(s.createdAt)}</small></div>
                  <span className="btn-group">
                    <button className="btn sm" disabled={!s.suggest || assigning} aria-busy={assigning} title={s.suggest ? `${s.suggest.name} has the fewest open students (${s.suggest.open})` : undefined} onClick={() => assign({ studentId: s.id, userId: s.suggest?.id })}>{s.suggest ? `Assign to ${s.suggest.name.split(' ')[0]}` : 'No one free'}</button>
                    <PeopleMenu align="right" people={data.counsellors.filter((c) => c.status === 'active')} current={null} onPick={(p) => assign({ studentId: s.id, userId: p.id })}
                      button={(open, isOpen) => <button className="btn sm icon" disabled={assigning} aria-haspopup="menu" aria-expanded={isOpen} aria-label={`Assign ${s.name} to someone else`} title="Assign to someone else" onClick={open}><ChevronDown className="ic" /></button>} />
                  </span></div>
              ))}</div>
            )}
          </div>
        </div>
      </div>
      {resuming && <ResumeDialog person={resuming} onClose={closeResuming} onDone={reload} />}
    </section>
  );
}
