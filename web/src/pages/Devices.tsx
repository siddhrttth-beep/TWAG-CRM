import { PenLine, Plus } from 'lucide-react';
import { Fragment, useState, type FormEvent } from 'react';
import { api, ApiError, explain, useData } from '../lib/api';
import { ago, dateShort } from '../lib/fmt';
import { cx, Dialog, Field, Tile, toast, useAction, useOnce, useOpen, Waiting } from '../lib/ui';

type Data = {
  devices: { id: string; label: string; status: string; enrolledAt: number; lastSeenAt: number | null; userAgent: string | null }[];
  networks: { cidr: string; label: string; fixed?: boolean; yours?: boolean }[];
  rules: Rules;
  thisDevice: string;
};
type Rules = { adjustable: { key: string; label: string; group: string; min: number; max: number; value: number; choices?: string[] }[] };
const browser = (ua: string | null) => { const u = ua || ''; const b = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Browser'; const os = /Windows/.test(u) ? 'Windows' : /Mac OS/.test(u) ? 'macOS' : /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Linux/.test(u) ? 'Linux' : ''; return os ? `${b} on ${os}` : b; };

/** The office perimeter, run by the manager: which devices and networks may open student data, and the limits that apply inside it. */
export function Devices() {
  const q = useData<Data>('/api/admin/security');
  const { data, reload } = q;
  const [adding, setAdding, closeAdding] = useOpen(false);
  const [network, setNetwork, closeNetwork] = useOpen(false);
  // Revoke and remove run one at a time, and their buttons stay off until the list is fresh: the row a second click
  // would land on has gone by then.
  const [revoke, revoking] = useAction(async (id: string, label: string) => {
    await api('POST', `/api/admin/devices/${id}/revoke`, {});
    toast(`${label} can no longer open EduCRM.`);
    await reload();
  });
  const [removeNetwork, removing] = useAction(async (cidr: string) => {
    // Already off the list (removed from another window): that is what was asked for, not a fault.
    try { await api('POST', '/api/admin/networks/remove', { cidr }); } catch (e) { if (!(e instanceof ApiError && e.status === 404)) throw e; }
    await reload();
  });
  if (!data) return <section className="view"><div className="head"><h1><Tile />Devices and limits</h1></div><Waiting of={q} what="the devices and limits" /></section>;
  const r = data.rules;

  return (
    <section className="view">
      <div className="head"><h1><Tile />Devices and limits</h1><button className="btn primary" onClick={() => setAdding(true)}><Plus className="ic" />Register a device</button></div>
      <div className="cols2">
        <div className="card scroll">
          <div className="card-h">Registered devices <span>{data.devices.filter((d) => d.status === 'active').length}</span></div>
          <table className="tbl" style={{ marginTop: 6 }}>
            <thead><tr><th>Device</th><th>Registered</th><th>Last used</th><th /></tr></thead>
            <tbody>{data.devices.map((d) => (
              <tr key={d.id}>
                <td><b style={{ fontWeight: 600 }}>{d.label}</b><small>{browser(d.userAgent)}{d.id === data.thisDevice ? ' · This device' : ''}</small></td>
                <td className="t num">{dateShort(d.enrolledAt)}</td>
                <td className="t num">{d.lastSeenAt ? (ago(d.lastSeenAt) === 'Just now' ? 'Just now' : `${ago(d.lastSeenAt)} ago`) : 'Never'}</td>
                <td className="r">{d.status !== 'active' ? <span className={cx('state', 'late')}><span className="dot coral" />Revoked</span> : d.id !== data.thisDevice && <button className="btn sm" disabled={revoking} aria-busy={revoking} onClick={() => revoke(d.id, d.label)}>Revoke</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <div className="stack">
          <div className="card">
            <div className="card-h">Office networks<button type="button" className="btn ghost sm icon" aria-label="Add an office network" title="Add a network" onClick={() => setNetwork(true)}><Plus className="ic" /></button></div>
            <div className="list">{data.networks.map((n) => (
              <div className="li" key={n.cidr} style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}><div><b className="mono">{n.cidr}</b><small>{n.label}</small></div>{n.yours ? <span className="sub">You are on this network</span> : !n.fixed && <button className="btn sm" disabled={removing} aria-busy={removing} onClick={() => removeNetwork(n.cidr)}>Remove</button>}</div>
            ))}</div>
          </div>
          <Limits rules={r} onSaved={reload} />
        </div>
      </div>
      {adding && <NewCode onClose={() => { closeAdding(); reload(); }} />}
      {network && <NewNetwork onClose={closeNetwork} onDone={() => { closeNetwork(); reload(); }} />}
    </section>
  );
}

/** The working limits, grouped by who they apply to. The manager sets all of them, inside fixed bounds, and every change is logged. */
function Limits({ rules, onSaved }: { rules: Rules; onSaved: () => void }) {
  const [f, setF] = useState<Record<string, string> | null>(null);
  const edit = () => setF(Object.fromEntries(rules.adjustable.map((l) => [l.key, String(l.value)])));
  const [send, busy] = useAction(async (body: Record<string, number>) => {
    await api('POST', '/api/admin/limits', body);
    toast('Limits updated.');
    onSaved();
    setF(null);
  });
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!f) return;
    const body: Record<string, number> = {};
    for (const l of rules.adjustable) if (Number(f[l.key]) !== l.value) body[l.key] = Number(f[l.key]);
    if (Object.keys(body).length) send(body); else setF(null);
  };
  const groups = [...new Set(rules.adjustable.map((l) => l.group))];
  return (
    <form className="card" onSubmit={save}>
      <div className="card-h">Limits{!f && <button type="button" className="btn ghost sm icon" aria-label="Edit the limits" title="Edit" onClick={edit}><PenLine className="ic" /></button>}</div>
      <div className="card-b"><dl className={cx('rules', f && 'editing')}>
        {groups.map((g) => (
          <Fragment key={g}>
            <p className="grp">{g}</p>
            {rules.adjustable.filter((l) => l.group === g).map((l) => (
              <div key={l.key}><dt>{f ? <label htmlFor={`limit-${l.key}`}>{l.label}</label> : l.label}</dt>
                <dd>{!f ? (l.choices ? l.choices[l.value] : l.value)
                  : l.choices ? <select id={`limit-${l.key}`} className="input" value={f[l.key]} onChange={(e) => setF({ ...f, [l.key]: e.target.value })}>{l.choices.map((c, i) => <option key={c} value={i}>{c}</option>)}</select>
                  : <><input id={`limit-${l.key}`} className="input num" type="text" inputMode="numeric" pattern="[0-9]{1,4}" title={`${l.min} to ${l.max}`} aria-describedby={`range-${l.key}`} value={f[l.key]} onChange={(e) => setF({ ...f, [l.key]: e.target.value })} required /><small id={`range-${l.key}`}>{l.min}–{l.max}</small></>}</dd></div>
            ))}
          </Fragment>
        ))}
      </dl>
      {f && <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 14 }}><button type="button" className="btn sm" onClick={() => setF(null)}>Cancel</button><button className="btn sm primary" disabled={busy} aria-busy={busy}>Save</button></div>}
      </div>
    </form>
  );
}

export function NewNetwork({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ cidr: '', label: '' });
  const [error, setError] = useState('');
  const [once] = useOnce();
  const [add, busy] = useAction(async () => {
    setError('');
    try { await api('POST', '/api/admin/networks', { ...f, once }); } catch (err) { setError(explain(err)); throw err; }
    toast('Network added.');
    onDone();
  }, { quiet: true });
  return (
    <Dialog title="Add an office network" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); add(); }}>
        <div className="dialog-b">
          <Field label="Network or address"><input className="mono" value={f.cidr} onChange={(e) => setF({ ...f, cidr: e.target.value })} placeholder="203.0.113.0/24" maxLength={50} required autoFocus /></Field>
          <Field label="What it is"><input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Second office line" maxLength={40} /></Field>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>Add network</button></div>
      </form>
    </Dialog>
  );
}

export function NewCode({ onClose }: { onClose: () => void }) {
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<{ code: string; hours: number } | null>(null);
  const [once] = useOnce();
  // The code is shown once, so it must be made once: a repeat with the same key gets the same code back.
  const [create, busy] = useAction(async () => { setMade(await api('POST', '/api/admin/codes', { label, hours: 24, once })); });
  return (
    <Dialog title="Register a device" onClose={onClose} footer={made ? <button className="btn primary" onClick={onClose}>Done</button> : undefined}>
      {made ? (
        <div className="dialog-b"><p className="sub">Open EduCRM on the new device, on the office network, and enter this code. It works once, for {made.hours} hours, and is not shown again.</p><div className="code">{made.code}</div></div>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); create(); }}>
          <div className="dialog-b"><Field label="Who or what is it for"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Desk 14" maxLength={40} required autoFocus /></Field></div>
          <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>Create one-time code</button></div>
        </form>
      )}
    </Dialog>
  );
}
