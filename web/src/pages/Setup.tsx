import { Check, Copy, Plus, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, explain, useData } from '../lib/api';
import { ChannelIcon, cx, Dialog, Field, Tile, toast } from '../lib/ui';
import { NewCode, NewNetwork } from './Devices';
import { PersonDialog, type StaffData } from './Staff';

type Step = { id: string; label: string; done: boolean; detail: string; act: string };
type Channel = { channel: string; label: string; provider: string; mode: string; today: number; ready: boolean; needs: string; custom?: boolean };
type Data = { steps: Step[]; channels: Channel[]; colleges: string[]; offered: string[]; links: { chat: string; book: string }; siteLinked: boolean };

/** What is in place and what is still to do before the office goes live. Every line is read from the system's real state. */
export function Setup() {
  const { data, reload } = useData<Data>('/api/admin/setup');
  const [college, setCollege] = useState('');
  // Each line of the checklist is done here, in a dialog, without leaving the page.
  const [doing, setDoing] = useState('');
  const [issued, setIssued] = useState<{ name: string; email: string; password: string } | null>(null);
  const { data: staff } = useData<StaffData>('/api/staff');
  if (!data) return <section className="view" />;
  const DO: Record<string, string> = { network: 'Add a network', device: 'Register a device', person: 'Add a person', channel: 'Add a channel' };
  const close = () => { setDoing(''); reload(); };
  const removeChannel = (c: Channel) => api('POST', '/api/admin/channels', { id: c.channel, remove: true }).then(() => { toast(`${c.label} removed.`); reload(); }, (e) => toast(explain(e)));
  const done = data.steps.filter((s) => s.done).length;
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Link copied.'), () => toast('Select the link and copy it.'));
  const confirmSite = () => api('POST', '/api/admin/setup/site', { done: !data.siteLinked }).then(reload, (e) => toast(explain(e)));
  const addCollege = (e: FormEvent) => { e.preventDefault(); api('POST', '/api/admin/colleges', { name: college }).then(() => { setCollege(''); toast('College added.'); reload(); }, (err) => toast(explain(err))); };
  const removeCollege = (name: string) => api('POST', '/api/admin/colleges', { name, remove: true }).then(reload, (err) => toast(explain(err)));
  const links: [string, string, string][] = [['Web chat', 'Visitors message a counsellor from the website', data.links.chat], ['Booking page', 'Visitors pick a free time for a call, video session or campus visit', data.links.book]];

  return (
    <section className="view">
      <div className="head"><h1><Tile />Setup <span className="count">{done} of {data.steps.length} done</span></h1></div>
      <div className="cols2 even">
        <div className="stack">
          <div className="card">
            <div className="card-h">Go-live checklist</div>
            <div className="list checklist">{data.steps.map((s) => (
              <div className="li" key={s.id}>
                <span className={cx('tick', s.done && 'on')}>{s.done && <Check className="ic" />}</span>
                <div><b>{s.label}</b><small>{s.detail}</small></div>
                {s.id === 'site' ? <button className="btn sm" onClick={confirmSite}>{data.siteLinked ? 'Undo' : 'Mark as done'}</button>
                  : DO[s.act] ? <button className="btn sm" onClick={() => setDoing(s.act)}>{DO[s.act]}</button> : <span />}
              </div>
            ))}</div>
          </div>
          <div className="card">
            <div className="card-h">Links for the website</div>
            <div className="list">{links.map(([name, what, url]) => (
              <div className="li link-row" key={name}>
                <div><b>{name}</b><small>{what}</small><code className="mono">{url}</code></div>
                <span className="btn-row"><button className="btn sm icon" aria-label={`Copy the ${name.toLowerCase()} link`} title="Copy link" onClick={() => copy(url)}><Copy className="ic" /></button><a className="btn sm" href={url} target="_blank" rel="noreferrer">Open</a></span>
              </div>
            ))}</div>
          </div>
        </div>
        <div className="stack">
        <div className="card">
          <div className="card-h">Channels <button className="btn ghost sm" onClick={() => setDoing('channel')}><Plus className="ic" />Add a channel</button></div>
          <div className="list">{data.channels.map((c) => (
            <div className={cx('li chn-setup', c.custom && 'custom')} key={c.channel}>
              <ChannelIcon channel={c.channel} />
              <div><b>{c.label}</b><small>{c.ready ? c.provider : c.needs}</small></div>
              <span className={cx('state', !c.ready && 'soon')}><span className={cx('dot', c.ready ? 'mint' : 'peach')} />{c.ready ? 'Ready' : c.channel === 'video' ? 'Public server' : 'Test mode'}</span>
              {c.custom && <button className="btn ghost sm icon" aria-label={`Remove ${c.label}`} title="Remove this channel" onClick={() => removeChannel(c)}><X className="ic" /></button>}
            </div>
          ))}</div>
        </div>
        <div className="card">
          <div className="card-h">Colleges <span>{data.colleges.length}</span></div>
          <div className="card-b">
            {data.colleges.length > 0 && <div className="tags">{data.colleges.map((c) => (
              <span className="tag" key={c}>{c}{data.offered.includes(c) && <button type="button" aria-label={`Remove ${c}`} title="Remove" onClick={() => removeCollege(c)}><X className="ic" /></button>}</span>
            ))}</div>}
            <form className="add-row" onSubmit={addCollege}>
              <input className="input" value={college} onChange={(e) => setCollege(e.target.value)} placeholder="Add a college" aria-label="College name" minLength={2} maxLength={60} required />
              <button className="btn sm"><Plus className="ic" />Add</button>
            </form>
          </div>
        </div>
        </div>
      </div>
      {doing === 'network' && <NewNetwork onClose={() => setDoing('')} onDone={close} />}
      {doing === 'device' && <NewCode onClose={close} />}
      {doing === 'person' && staff && <PersonDialog data={staff} onClose={() => setDoing('')} onDone={(made) => { close(); if (made) setIssued(made); }} />}
      {doing === 'channel' && <NewChannel onClose={() => setDoing('')} onDone={close} />}
      {issued && (
        <Dialog title={`Temporary password for ${issued.name}`} onClose={() => setIssued(null)} footer={<button className="btn primary" onClick={() => setIssued(null)}>Done</button>}>
          <div className="dialog-b"><p className="sub">Give this to them in person. It is shown once and only works on a registered office device. They sign in as {issued.email}.</p><div className="code">{issued.password}</div></div>
        </Dialog>
      )}
    </section>
  );
}

/** A channel the office starts using later. It gets its own address on the gateway; messages sent there land on the student's timeline. */
function NewChannel({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState({ label: '', provider: '' });
  const [error, setError] = useState('');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try { const r = await api('POST', '/api/admin/channels', f); toast(`${r.label} added. It starts in test mode.`); onDone(); } catch (err) { setError(explain(err)); }
  };
  return (
    <Dialog title="Add a channel" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="dialog-b">
          <Field label="Channel"><input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Instagram" minLength={2} maxLength={30} required autoFocus /></Field>
          <Field label="Provider (optional)"><input value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })} placeholder="Meta Graph API" maxLength={60} /></Field>
          <p className="sub">Incoming messages are received at once. Replies from EduCRM need the provider's send call added by a developer.</p>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">Add channel</button></div>
      </form>
    </Dialog>
  );
}
