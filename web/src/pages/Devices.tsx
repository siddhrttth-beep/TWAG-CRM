import { PenLine, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, explain, useData } from '../lib/api';
import { ago } from '../lib/fmt';
import { cx, Dialog, Field, toast } from '../lib/ui';

type Data = {
  devices: { id: string; label: string; status: string; enrolledAt: number; lastSeenAt: number | null; userAgent: string | null }[];
  networks: { cidr: string; label: string; fixed?: boolean; yours?: boolean }[];
  rules: Rules;
  thisDevice: string;
};
type Rules = { adjustable: { key: string; label: string; min: number; max: number; value: number }[]; fixed: { label: string; value: number }[] };
const browser = (ua: string | null) => { const u = ua || ''; const b = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Browser'; const os = /Windows/.test(u) ? 'Windows' : /Mac OS/.test(u) ? 'macOS' : /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Linux/.test(u) ? 'Linux' : ''; return os ? `${b} on ${os}` : b; };

/** The office perimeter: which devices and networks may open student data, and the limits that apply inside it. Networks are fixed at install; a manager can only take one away. */
export function Devices() {
  const { data, reload } = useData<Data>('/api/admin/security');
  const [adding, setAdding] = useState(false);
  if (!data) return <section className="view" />;
  const revoke = async (id: string, label: string) => { try { await api('POST', `/api/admin/devices/${id}/revoke`, {}); toast(`${label} can no longer open EduCRM.`); reload(); } catch (e) { toast(explain(e)); } };
  const removeNetwork = async (c: string) => { await api('POST', '/api/admin/networks/remove', { cidr: c }).catch((e) => toast(explain(e))); reload(); };
  const r = data.rules;

  return (
    <section className="view">
      <div className="head"><h1>Devices</h1><button className="btn primary" onClick={() => setAdding(true)}><Plus className="ic" />Register a device</button></div>
      <div className="cols2">
        <div className="card scroll">
          <div className="card-h">Registered devices <span>{data.devices.filter((d) => d.status === 'active').length}</span></div>
          <table className="tbl" style={{ marginTop: 6 }}>
            <thead><tr><th>Device</th><th>Registered</th><th>Last used</th><th /></tr></thead>
            <tbody>{data.devices.map((d) => (
              <tr key={d.id}>
                <td><b style={{ fontWeight: 600 }}>{d.label}</b><small>{browser(d.userAgent)}{d.id === data.thisDevice ? ' · This device' : ''}</small></td>
                <td className="t num">{new Date(d.enrolledAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}</td>
                <td className="t num">{d.lastSeenAt ? (ago(d.lastSeenAt) === 'Just now' ? 'Just now' : `${ago(d.lastSeenAt)} ago`) : 'Never'}</td>
                <td className="r">{d.status !== 'active' ? <span className={cx('state', 'late')}><span className="dot coral" />Revoked</span> : d.id !== data.thisDevice && <button className="btn sm" onClick={() => revoke(d.id, d.label)}>Revoke</button>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <div className="stack">
          <div className="card">
            <div className="card-h">Office networks <span>Fixed at install</span></div>
            <div className="list">{data.networks.map((n) => (
              <div className="li" key={n.cidr} style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}><div><b className="mono">{n.cidr}</b><small>{n.label}</small></div>{n.yours ? <span className="sub">You are on this network</span> : !n.fixed && <button className="btn sm" onClick={() => removeNetwork(n.cidr)}>Remove</button>}</div>
            ))}</div>
          </div>
          <Limits rules={r} onSaved={reload} />
        </div>
      </div>
      {adding && <NewCode onClose={() => { setAdding(false); reload(); }} />}
    </section>
  );
}

/**
 * The working limits. Nobody sets a limit that binds themselves: a manager moves the limits on counsellors and team
 * leads, inside fixed bounds, and reads the ones that also bind managers, which are fixed when the server is installed.
 */
function Limits({ rules, onSaved }: { rules: Rules; onSaved: () => void }) {
  const [f, setF] = useState<Record<string, string> | null>(null);
  const edit = () => setF(Object.fromEntries(rules.adjustable.map((l) => [l.key, String(l.value)])));
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!f) return;
    const body: Record<string, number> = {};
    for (const l of rules.adjustable) if (Number(f[l.key]) !== l.value) body[l.key] = Number(f[l.key]);
    try { if (Object.keys(body).length) { await api('POST', '/api/admin/limits', body); toast('Limits updated.'); onSaved(); } setF(null); } catch (err) { toast(explain(err)); }
  };
  return (
    <form className="card" onSubmit={save}>
      <div className="card-h">Limits{!f && <button type="button" className="btn ghost sm icon" aria-label="Edit the limits for counsellors and team leads" title="Edit" onClick={edit}><PenLine className="ic" /></button>}</div>
      <div className="card-b"><dl className={cx('rules', f && 'editing')}>
        <p className="grp">Counsellors and team leads</p>
        {rules.adjustable.map((l) => (
          <div key={l.key}><dt>{f ? <label htmlFor={`limit-${l.key}`}>{l.label}</label> : l.label}</dt>
            <dd>{f ? <input id={`limit-${l.key}`} className="input num" type="text" inputMode="numeric" pattern="[0-9]{1,4}" title={`${l.min} to ${l.max}`} value={f[l.key]} onChange={(e) => setF({ ...f, [l.key]: e.target.value })} required /> : l.value}</dd></div>
        ))}
        <p className="grp">Everyone, managers included <span>Fixed at install</span></p>
        {rules.fixed.map((l) => <div key={l.label}><dt>{l.label}</dt><dd>{l.value}</dd></div>)}
        <div><dt>Export or download of lists</dt><dd>Off</dd></div>
      </dl>
      {f && <div className="btn-row" style={{ justifyContent: 'flex-end', marginTop: 14 }}><button type="button" className="btn sm" onClick={() => setF(null)}>Cancel</button><button className="btn sm primary">Save</button></div>}
      </div>
    </form>
  );
}

function NewCode({ onClose }: { onClose: () => void }) {
  const [label, setLabel] = useState('');
  const [made, setMade] = useState<{ code: string; hours: number } | null>(null);
  const submit = async (e: FormEvent) => { e.preventDefault(); try { setMade(await api('POST', '/api/admin/codes', { label, hours: 24 })); } catch (err) { toast(explain(err)); } };
  return (
    <Dialog title="Register a device" onClose={onClose} footer={made ? <button className="btn primary" onClick={onClose}>Done</button> : undefined}>
      {made ? (
        <div className="dialog-b"><p className="sub">Open EduCRM on the new device, on the office network, and enter this code. It works once, for {made.hours} hours, and is not shown again.</p><div className="code">{made.code}</div></div>
      ) : (
        <form onSubmit={submit}>
          <div className="dialog-b"><Field label="Who or what is it for"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Desk 14" maxLength={40} required autoFocus /></Field></div>
          <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Create one-time code</button></div>
        </form>
      )}
    </Dialog>
  );
}
