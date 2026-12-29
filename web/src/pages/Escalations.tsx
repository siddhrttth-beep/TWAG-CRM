import { ArrowUp, Check } from 'lucide-react';
import { useState } from 'react';
import { api, ApiError, explain, useData } from '../lib/api';
import { ago, span } from '../lib/fmt';
import { cx, Dialog, Field, toast, useAction, useOpen, Waiting } from '../lib/ui';
import { useEntryKey } from './Students';

export type Escalation = {
  id: string; studentId: string; studentName?: string; course?: string | null; raisedBy?: string; mine: boolean; level: 'lead' | 'manager'; holder: string;
  reason: string; note: string; status: string; at: number; movedAt: number | null; movedHow: string | null; dueAt: number | null;
  resolvedAt: number | null; resolvedBy?: string | null; resolution: string | null; canSettle: boolean; canPass: boolean;
};
export type EscalationInfo = { open: Escalation | null; last: Escalation | null; canRaise: boolean; to: string | null; reasons: string[] };
const since = (t: number) => (ago(t) === 'Just now' ? 'just now' : `${ago(t)} ago`);
/** Where it sits now, and for a team lead how long is left before it moves up by itself. */
const where = (e: Escalation) => (e.level === 'manager' ? 'With the manager' : `With ${e.holder}`);
const left = (e: Escalation) => (e.dueAt ? (e.dueAt > Date.now() ? `${span(e.dueAt - Date.now())} before it moves to the manager` : 'Moving to the manager') : '');

const GONE = 'This escalation is no longer waiting for you.';

/** Raise a question one level: a counsellor to the team lead, a team lead to the manager. */
export function EscalateDialog({ studentId, name, info, onClose, onDone }: { studentId: string; name: string; info: EscalationInfo; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState(info.reasons[0]);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [once] = useEntryKey([reason, note]);
  const [raise, busy] = useAction(async () => {
    setError('');
    try { await api('POST', `/api/students/${studentId}/escalate`, { reason, note, once }); } catch (err) { setError(explain(err)); throw err; }
    toast(`Escalated to ${info.to}.`);
    onDone();
  }, { quiet: true });
  return (
    <Dialog title={`Escalate ${name}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); raise(); }}>
        <div className="dialog-b">
          <p className="sub">Goes to {info.to}. {name.split(' ')[0]} stays with their counsellor.</p>
          <Field label="What it is about"><select value={reason} onChange={(e) => setReason(e.target.value)}>{info.reasons.map((r) => <option key={r}>{r}</option>)}</select></Field>
          <Field label="What needs deciding"><textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="The family asks for the fee in three parts instead of two." minLength={8} maxLength={500} required autoFocus /></Field>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}><ArrowUp className="ic" />Escalate</button></div>
      </form>
    </Dialog>
  );
}

/**
 * The decision, written by whoever it was escalated to. A team lead can pass it to the manager instead.
 * `onDone` brings the fresh list and closes the dialog; it is waited for, so the row that offered "Decide" has gone by
 * the time the dialog does and cannot be decided twice.
 */
export function SettleDialog({ e, name, onClose, onDone }: { e: Escalation; name: string; onClose: () => void; onDone: () => unknown }) {
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  // Deciding and passing on are different sends, each with its own key: a retry of one never passes for the other.
  const [deciding] = useEntryKey(['settle', note]);
  const [passing] = useEntryKey(['pass', note]);
  const [send, busy] = useAction(async (path: 'settle' | 'pass') => {
    setError('');
    try {
      const r = await api<{ already?: boolean }>('POST', `/api/escalations/${e.id}/${path}`, { note, once: path === 'settle' ? deciding : passing });
      toast(r.already ? GONE : path === 'settle' ? 'Decision sent.' : 'Passed to the manager.'); // decided a moment ago in another browser: that decision stands
    } catch (err) {
      // Decided or passed on a moment ago, by this person or another: there is nothing left to send.
      if (!(err instanceof ApiError && (err.status === 403 || err.status === 404 || err.code === 'already_escalated'))) { setError(explain(err)); throw err; }
      toast(GONE);
    }
    await onDone();
  }, { quiet: true });
  const settle = () => { if (note.trim().length < 4) setError('Write the decision first.'); else send('settle'); };
  return (
    <Dialog title={`${name}: ${e.reason}`} onClose={onClose} footer={<>
      {e.canPass && <button className="btn" disabled={busy} aria-busy={busy} onClick={() => send('pass')}><ArrowUp className="ic" />Pass to the manager</button>}
      <span className="sp" /><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy} onClick={settle}><Check className="ic" />Send decision</button>
    </>}>
      <div className="dialog-b">
        <p className="quote">{e.note}<small>{e.raisedBy} · {since(e.at)}</small></p>
        <Field label={e.canPass ? 'Your decision, or a line for the manager' : 'Your decision'}><textarea rows={3} value={note} onChange={(ev) => setNote(ev.target.value)} placeholder="Approved: three parts, the first before 10 January." maxLength={500} autoFocus /></Field>
        {error && <p className="err" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}

/** On a student's record: the open escalation and what can be done with it, or the decision that came back. */
export function EscalationNote({ info, name, onChange }: { info?: EscalationInfo; name: string; onChange: () => unknown }) {
  const [settling, setSettling, closeSettling] = useOpen(false);
  const e = info?.open || info?.last;
  if (!e) return null;
  const open = e.status === 'open';
  return (
    <div className={cx('card esc', open ? 'open' : 'done')}>
      <div className="card-h">{open ? 'Escalated' : 'Decision'}<span>{open ? where(e) : e.resolvedBy}</span></div>
      <div className="card-b">
        <b>{e.reason}</b>
        <p>{open ? e.note : e.resolution}</p>
        <small>{open ? `${e.mine ? 'You' : e.raisedBy} · ${since(e.at)}${left(e) ? ` · ${left(e)}` : ''}` : `Settled ${since(e.resolvedAt || e.at)}`}</small>
        {open && e.canSettle && <button className="btn sm primary" onClick={() => setSettling(true)}>Decide</button>}
      </div>
      {settling && <SettleDialog e={e} name={name} onClose={closeSettling} onDone={async () => { await onChange(); closeSettling(); }} />}
    </div>
  );
}

/** Every escalation this person has to do with: the ones waiting on them first, then the ones they raised. */
export function EscalationsCard({ hideEmpty }: { hideEmpty?: boolean }) {
  const q = useData<{ rows: Escalation[]; hours: number }>('/api/escalations', ['queue']);
  const { data, reload } = q;
  const [settling, setSettling, closeSettling] = useOpen<Escalation | null>(null);
  // Where the card is shown only when there is something in it, it does not flash while loading; a failed load is said either way.
  if (!data) return hideEmpty && !q.error ? null : <div className="card"><div className="card-h">Escalations</div><Waiting of={q} what="the escalations" /></div>;
  const open = data.rows.filter((e) => e.status === 'open');
  const done = data.rows.filter((e) => e.status !== 'open').slice(0, 3);
  if (hideEmpty && !data.rows.length) return null;
  return (
    <div className="card">
      <div className="card-h">Escalations <span>{open.length}</span></div>
      {data.rows.length === 0 ? <div className="card-b"><p className="sub">Nothing escalated. A counsellor escalates from a student's record; it comes to the team lead, then the manager after {data.hours} hours.</p></div> : (
        <div className="list esc-list">
          {open.map((e) => (
            <div className="li" key={e.id}>
              <span className={cx('lvl', e.level)} title={where(e)}>{e.level === 'manager' ? 'M' : 'TL'}</span>
              <div><a href={`#/student/${e.studentId}`}><b>{e.studentName}</b></a><small>{e.reason} · {e.mine ? 'you' : e.raisedBy} · {since(e.at)}</small><small className={cx(!!e.dueAt && e.dueAt - Date.now() < 3_600_000 && 'soon')}>{where(e)}{left(e) ? ` · ${left(e)}` : e.movedHow ? ` · ${e.movedHow}` : ''}</small></div>
              {e.canSettle ? <button className="btn sm" onClick={() => setSettling(e)}>Decide</button> : <span />}
            </div>
          ))}
          {done.map((e) => (
            <div className="li settled" key={e.id}>
              <span className="lvl ok"><Check className="ic" /></span>
              <div><a href={`#/student/${e.studentId}`}><b>{e.studentName}</b></a><small>{e.reason} · settled by {e.resolvedBy}</small><small>{e.resolution}</small></div><span />
            </div>
          ))}
        </div>
      )}
      {settling && <SettleDialog e={settling} name={settling.studentName || 'Student'} onClose={closeSettling} onDone={async () => { await reload(); closeSettling(); }} />}
    </div>
  );
}
