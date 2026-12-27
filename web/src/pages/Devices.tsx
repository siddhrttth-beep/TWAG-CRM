import { PenLine, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, explain, useData } from '../lib/api';
import { ago } from '../lib/fmt';
import { cx, Dialog, Field, toast } from '../lib/ui';

type Data = {
  devices: { id: string; label: string; status: string; enrolledAt: number; lastSeenAt: number | null; userAgent: string | null }[];
  networks: { cidr: string; label: string; fixed?: boolean }[];
  rules: Rules;
  thisDevice: string;
  canSetPolicy: boolean;
};
type LimitKey = 'viewLimit' | 'pageSize' | 'revealPerDay' | 'idleMinutes';
type Rules = { viewLimit: Record<string, number>; viewWindowMinutes: number; pageSize: number; revealPerDay: number; idleMinutes: number; bounds?: Record<LimitKey, { min: number; max: number }> };
const browser = (ua: string | null) => { const u = ua || ''; const b = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Firefox\//.test(u) ? 'Firefox' : /Safari\//.test(u) ? 'Safari' : 'Browser'; const os = /Windows/.test(u) ? 'Windows' : /Mac OS/.test(u) ? 'macOS' : /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Linux/.test(u) ? 'Linux' : ''; return os ? `${b} on ${os}` : b; };

/** The office perimeter: which devices and networks may open student data, and the limits that apply inside it. */
export function Devices() {
  const { data, reload } = useData<Data>('/api/admin/security');
  const [adding, setAdding] = useState(false);
  const [cidr, setCidr] = useState('');
  if (!data) return <section className="view" />;
  const revoke = async (id: string, label: string) => { try { await api('POST', `/api/admin/devices/${id}/revoke`, {}); toast(`${label} can no longer open EduCRM.`); reload(); } catch (e) { toast(explain(e)); } };
  const addNetwork = async (e: FormEvent) => { e.preventDefault(); try { await api('POST', '/api/admin/networks', { cidr: cidr.trim(), label: 'Office network' }); setCidr(''); reload(); } catch (err) { toast(explain(err)); } };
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
            <div className="card-h">Office networks{!data.canSetPolicy && <span>Set by the owner</span>}</div>
            <div className="list">{data.networks.map((n) => (
              <div className="li" key={n.cidr} style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}><div><b className="mono">{n.cidr}</b><small>{n.label}</small></div>{!n.fixed && data.canSetPolicy && <button className="btn sm" onClick={() => removeNetwork(n.cidr)}>Remove</button>}</div>
            ))}</div>
            {data.canSetPolicy && <form className="inline" onSubmit={addNetwork}><input className="input" value={cidr} onChange={(e) => setCidr(e.target.value)} placeholder="203.0.113.0/24" aria-label="Network to add" required /><button className="btn sm">Add</button></form>}
          </div>
          <Limits rules={r} canEdit={data.canSetPolicy} onSaved={reload} />
        </div>
      </div>
      {adding && <NewCode onClose={() => { setAdding(false); reload(); }} />}
    </section>
  );
}

/** The working limits. Only the owner can move them, inside fixed bounds, because the owner is the one role they do not restrain: a manager reads them here but cannot raise the limit on their own reveals. */
function Limits({ rules, canEdit, onSaved }: { rules: Rules; canEdit: boolean; onSaved: () => void }) {
  const now = { viewLimit: rules.viewLimit.counsellor, pageSize: rules.pageSize, revealPerDay: rules.revealPerDay, idleMinutes: rules.idleMinutes };
  const [f, setF] = useState<Record<LimitKey, string> | null>(null);
  const rows: [LimitKey, string, string][] = [
    ['viewLimit', `Records a counsellor can open in ${rules.viewWindowMinutes} minutes`, ''], ['pageSize', 'Rows per list page', ''],
    ['revealPerDay', 'Contact reveals a manager can make per day', ''], ['idleMinutes', 'Minutes of no activity before sign-out', ''],
  ];
  const edit = () => setF({ viewLimit: String(now.viewLimit), pageSize: String(now.pageSize), revealPerDay: String(now.revealPerDay), idleMinutes: String(now.idleMinutes) });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!f) return;
    const body: Partial<Record<LimitKey, number>> = {};
    for (const [k] of rows) if (Number(f[k]) !== now[k]) body[k] = Number(f[k]);
    try { if (Object.keys(body).length) { await api('POST', '/api/admin/limits', body); toast('Limits updated.'); onSaved(); } setF(null); } catch (err) { toast(explain(err)); }
  };
  return (
    <form className="card" onSubmit={save}>
      <div className="card-h">Limits{!canEdit ? <span>Set by the owner</span> : !f && <button type="button" className="btn ghost sm icon" aria-label="Edit the limits" title="Edit" onClick={edit}><PenLine className="ic" /></button>}</div>
      <div className="card-b"><dl className={cx('rules', f && 'editing')}>
        {rows.map(([k, label, unit]) => (
          <div key={k}><dt>{f ? <label htmlFor={`limit-${k}`}>{label}</label> : label}</dt>
            <dd>{f ? <input id={`limit-${k}`} className="input num" type="text" inputMode="numeric" pattern="[0-9]{1,4}" title={`${rules.bounds?.[k].min} to ${rules.bounds?.[k].max}`} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} required /> : now[k]}{unit && ` ${unit}`}</dd></div>
        ))}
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
