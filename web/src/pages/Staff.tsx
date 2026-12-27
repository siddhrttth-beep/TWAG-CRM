import { Ellipsis, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { clock, ROLE } from '../lib/fmt';
import { Avatar, ChoiceField, cx, Dialog, Field, Menu, SelectField, Tile, toast } from '../lib/ui';

type Row = {
  id: string; name: string; email: string; role: string; team: string | null; desk: string | null; courses: string[]; status: string; presence: string;
  open: number; inAt: number | null; lastAt: number | null; days: number; canEdit: boolean; canManage: boolean; canSwitchOff: boolean; sample: boolean;
};
export type StaffData = Data;
type Data = { rows: Row[]; workdays: number; roles: string[]; teams: string[]; courses: string[] };

/**
 * Everyone with an account: who they are, what they handle, and whether they are in today.
 * A manager adds, changes and switches off team leads and counsellors. Manager accounts are made where the server is installed.
 * Attendance is not a separate register: the first and last signed request from an office device are the day's marks.
 */
export function Staff({ me }: { me: Me }) {
  const { data, reload } = useData<Data>('/api/staff', ['queue']);
  const [dialog, setDialog] = useState<{ kind: 'add' } | { kind: 'edit'; row: Row } | { kind: 'off'; row: Row } | null>(null);
  const [issued, setIssued] = useState<{ name: string; email: string; password: string } | null>(null);
  if (!data) return <section className="view" />;
  const act = async (fn: () => Promise<unknown>, done: string) => { try { await fn(); toast(done); reload(); } catch (e) { toast(explain(e)); } };
  const reset = async (r: Row) => { try { const out = await api('POST', `/api/staff/${r.id}/password`, {}); setIssued({ name: r.name, email: r.email, password: out.password }); } catch (e) { toast(explain(e)); } };
  const state = (r: Row) => (r.status === 'off' ? ['', 'Switched off'] : r.status === 'paused' ? ['coral', 'Paused'] : !r.inAt ? ['', 'Not in today'] : ['mint', 'In today']);
  const inToday = data.rows.filter((r) => r.status !== 'off' && r.inAt).length;
  const active = data.rows.filter((r) => r.status !== 'off').length;

  return (
    <section className="view">
      <div className="head">
        <h1><Tile />Staff <span className="count">{inToday} of {active} in today</span></h1>
        {data.roles.length > 0 && <button className="btn primary" onClick={() => setDialog({ kind: 'add' })}><Plus className="ic" />Add a person</button>}
      </div>
      <div className="card scroll">
        <table className="tbl staff">
          <thead><tr><th>Name</th><th>Role</th><th>Team and desk</th><th>Courses handled</th><th className="r">Open students</th><th>Today</th><th className="r">Days this month</th><th /></tr></thead>
          <tbody>{data.rows.map((r) => { const [dot, label] = state(r); return (
            <tr key={r.id} className={cx(r.status === 'off' && 'off')}>
              <td><span className="cell-id"><Avatar name={r.name} /><span><b>{r.name}{r.id === me.id && <em> (you)</em>}</b><small>{r.email}</small></span></span></td>
              <td>{ROLE[r.role] || r.role}</td>
              <td className="t">{[r.team, r.desk].filter(Boolean).join(' · ') || '–'}</td>
              <td className="t clip" title={r.courses.join(', ')}>{r.courses.join(', ') || '–'}</td>
              <td className="r num">{r.role === 'counsellor' || r.role === 'lead' ? r.open : '–'}</td>
              <td><span className="state"><span className={cx('dot', dot)} />{r.inAt && r.status !== 'off' ? <span className="num">{clock(r.inAt)} – {clock(r.lastAt || r.inAt)}</span> : label}</span></td>
              <td className="r num">{r.days}<span className="of"> / {data.workdays}</span></td>
              <td className="r">{r.canSwitchOff && !r.canManage && <button className="btn sm" onClick={() => setDialog({ kind: 'off', row: r })}>Switch off</button>}{r.canEdit && !r.canManage && <button className="btn sm" onClick={() => setDialog({ kind: 'edit', row: r })}>Edit</button>}{r.canManage && (
                <Menu float align="right" button={(open, isOpen) => <button className="btn ghost sm icon" aria-haspopup="menu" aria-expanded={isOpen} aria-label={`Manage ${r.name}`} onClick={open}><Ellipsis className="ic" /></button>}>
                  {(close) => (<>
                    <button role="menuitem" onClick={() => { close(); setDialog({ kind: 'edit', row: r }); }}>Edit details</button>
                    <button role="menuitem" onClick={() => { close(); reset(r); }}>Issue a new password</button>
                    <hr />
                    {r.status === 'off'
                      ? <button role="menuitem" onClick={() => { close(); (async () => { try { const out = await api('PATCH', `/api/staff/${r.id}`, { status: 'active' }); reload(); if (out.password) setIssued({ name: r.name, email: r.email, password: out.password }); else toast(`${r.name} can sign in again.`); } catch (e) { toast(explain(e)); } })(); }}>Switch the account on</button>
                      : <button role="menuitem" className="danger" onClick={() => { close(); setDialog({ kind: 'off', row: r }); }}>Switch the account off…</button>}
                  </>)}
                </Menu>
              )}</td>
            </tr>
          ); })}</tbody>
        </table>
      </div>
      {dialog?.kind === 'add' && <PersonDialog data={data} onClose={() => setDialog(null)} onDone={(made) => { setDialog(null); reload(); if (made) setIssued(made); }} />}
      {dialog?.kind === 'edit' && <PersonDialog data={data} row={dialog.row} onClose={() => setDialog(null)} onDone={() => { setDialog(null); reload(); }} />}
      {dialog?.kind === 'off' && (
        <Dialog title={`Switch off ${dialog.row.name}'s account`} onClose={() => setDialog(null)}
          footer={<><button className="btn" onClick={() => setDialog(null)}>Cancel</button><button className="btn primary" onClick={() => { const r = dialog.row; setDialog(null); api('PATCH', `/api/staff/${r.id}`, { status: 'off' }).then((out) => { toast(out.released ? `Account switched off. ${out.released} open students are back in Unassigned.` : 'Account switched off.'); reload(); }, (e) => toast(explain(e))); }}>Switch off</button></>}>
          <div className="dialog-b"><p className="sub">They are signed out at once and cannot sign in again.{dialog.row.open > 0 && ` Their ${dialog.row.open} open students go back to Unassigned for you to hand over.`} Their history stays on every record.</p></div>
        </Dialog>
      )}
      {issued && (
        <Dialog title={`Temporary password for ${issued.name}`} onClose={() => setIssued(null)} footer={<button className="btn primary" onClick={() => setIssued(null)}>Done</button>}>
          <div className="dialog-b"><p className="sub">Give this to them in person. It is shown once and only works on a registered office device. They sign in as {issued.email}.</p><div className="code">{issued.password}</div></div>
        </Dialog>
      )}
    </section>
  );
}

export function PersonDialog({ data, row, onClose, onDone }: { data: Data; row?: Row; onClose: () => void; onDone: (made?: { name: string; email: string; password: string }) => void }) {
  const [f, setF] = useState({ name: row?.name || '', email: row?.email || '', role: row?.role || data.roles[0], team: row?.team || '', desk: row?.desk || '', courses: row?.courses.join(', ') || '' });
  const [error, setError] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const handlesLeads = f.role === 'counsellor' || f.role === 'lead';
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      if (row) { await api('PATCH', `/api/staff/${row.id}`, { name: f.name, role: f.role, team: f.team, desk: f.desk, courses: f.courses }); toast('Details saved.'); onDone(); }
      else { const out = await api('POST', '/api/staff', f); onDone({ name: f.name, email: f.email.trim().toLowerCase(), password: out.password }); }
    } catch (err) { setError(explain(err)); }
  };
  return (
    <Dialog title={row ? 'Edit details' : 'Add a person'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <Field label="Full name"><input value={f.name} onChange={set('name')} required minLength={2} maxLength={60} autoFocus /></Field>
          {!row && <Field label="Work email"><input type="email" value={f.email} onChange={set('email')} placeholder="name@institute.example" required /></Field>}
          <div className="two">
            {row && !row.canManage
              ? <Field label="Role"><input value={ROLE[f.role] || f.role} readOnly disabled title={row.sample ? 'The sample sign-in accounts keep their role in demo mode' : 'Your own role is changed where the server is installed'} /></Field>
              : <SelectField label="Role" value={f.role} onChange={(role) => setF((x) => ({ ...x, role }))} options={(data.roles.includes(f.role) ? data.roles : [f.role, ...data.roles]).map((r) => [r, ROLE[r] || r] as const)} />}
            <ChoiceField label="Team" options={data.teams} value={f.team} onChange={(v) => setF((x) => ({ ...x, team: v }))} none="No team" other="Type the team name" />
          </div>
          <div className="two">
            <Field label="Desk"><input value={f.desk} onChange={set('desk')} placeholder="Desk 14" maxLength={30} /></Field>
            {handlesLeads ? <Field label="Courses handled"><input value={f.courses} onChange={set('courses')} placeholder="BBA, B.Com" maxLength={160} /></Field> : <span />}
          </div>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">{row ? 'Save' : 'Create account'}</button></div>
      </form>
    </Dialog>
  );
}
