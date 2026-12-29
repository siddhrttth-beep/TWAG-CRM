import { Check, Copy, KeyRound, Plus, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, ApiError, explain, useData } from '../lib/api';
import { ChannelIcon, cx, Dialog, Field, Tile, toast, useAction, useOnce, Waiting } from '../lib/ui';
import { NewCode, NewNetwork } from './Devices';
import { PersonDialog, type StaffData } from './Staff';

type Step = { id: string; label: string; done: boolean; detail: string; act: string };
type KeyField = { key: string; label: string; secret: boolean; optional: boolean; hint: string; set: boolean; shown: string };
type Connect = { provider: string; where: string; connected: boolean; fields: KeyField[] };
type Channel = { channel: string; label: string; provider: string; mode: string; today: number; ready: boolean; needs: string; custom?: boolean; connect?: Connect | null; webhook?: string };
type Data = { steps: Step[]; channels: Channel[]; colleges: string[]; offered: string[]; links: { chat: string; book: string }; siteLinked: boolean };

/** What is in place and what is still to do before the office goes live. Every line is read from the system's real state. */
export function Setup() {
  const q = useData<Data>('/api/admin/setup');
  const { data, reload } = q;
  const [college, setCollege] = useState('');
  const [once, renew] = useOnce();
  // Each line of the checklist is done here, in a dialog, without leaving the page.
  const [doing, setDoing] = useState('');
  const [keys, setKeys] = useState<Channel | null>(null); // the channel whose provider keys are being pasted
  const [issued, setIssued] = useState<{ name: string; email: string; password: string } | null>(null);
  // The dialog that adds a person needs the teams and roles. They are asked for with the page, so the dialog opens
  // complete: its button waits until they are here, and if they could not be loaded the dialog says so.
  const staff = useData<StaffData>('/api/staff');
  const waits = (act: string) => act === 'person' && !staff.data && !staff.error;
  // Something removed a moment ago, here or in another window, is gone: that is what was asked for, so it is not reported as a fault.
  const removed = (e: unknown) => { if (!(e instanceof ApiError && e.status === 404)) throw e; };
  const [removeChannel, removingChannel] = useAction(async (c: Channel) => {
    await api('POST', '/api/admin/channels', { id: c.channel, remove: true }).then(() => toast(`${c.label} removed.`), removed);
    await reload();
  });
  const [removeCollege, removingCollege] = useAction(async (name: string) => {
    await api('POST', '/api/admin/colleges', { name, remove: true }).catch(removed);
    await reload();
  });
  const [confirmSite, confirming] = useAction(async (to: boolean) => { await api('POST', '/api/admin/setup/site', { done: to }); await reload(); });
  const [addCollege, adding] = useAction(async () => {
    await api('POST', '/api/admin/colleges', { name: college, once });
    setCollege('');
    renew(); // the form stays for the next college, which is a new entry
    toast('College added.');
    await reload();
  });
  if (!data) return <section className="view"><div className="head"><h1><Tile />Setup</h1></div><Waiting of={q} what="the setup checklist" /></section>;
  const DO: Record<string, string> = { network: 'Add a network', device: 'Register a device', person: 'Add a person', channel: 'Add a channel' };
  const close = () => { setDoing(''); reload(); };
  const done = data.steps.filter((s) => s.done).length;
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast('Link copied.'), () => toast('Select the link and copy it.'));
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
                {s.id === 'site' ? <button className="btn sm" disabled={confirming} aria-busy={confirming} onClick={() => confirmSite(!data.siteLinked)}>{data.siteLinked ? 'Undo' : 'Mark as done'}</button>
                  : DO[s.act] ? <button className="btn sm" disabled={waits(s.act)} aria-busy={waits(s.act)} onClick={() => setDoing(s.act)}>{DO[s.act]}</button> : <span />}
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
            <div className={cx('li chn-setup', c.custom && 'custom', c.connect && 'keyed')} key={c.channel}>
              <ChannelIcon channel={c.channel} />
              <div><b>{c.label}</b><small>{c.connect?.connected ? `Live · ${c.connect.provider}` : c.ready ? c.provider : c.needs}</small></div>
              <span className={cx('state', !c.ready && 'soon')}><span className={cx('dot', c.ready ? 'mint' : 'peach')} />{c.connect?.connected ? 'Live' : c.ready ? 'Ready' : c.channel === 'video' ? 'Public server' : 'Test mode'}</span>
              {c.connect && <button className={cx('btn sm', !c.connect.connected && 'primary')} onClick={() => setKeys(c)}><KeyRound className="ic" />{c.connect.connected ? 'Keys' : 'Connect'}</button>}
              {c.custom && <button className="btn ghost sm icon" aria-label={`Remove ${c.label}`} title="Remove this channel" disabled={removingChannel} aria-busy={removingChannel} onClick={() => removeChannel(c)}><X className="ic" /></button>}
            </div>
          ))}</div>
        </div>
        <div className="card">
          <div className="card-h">Colleges <span>{data.colleges.length}</span></div>
          <div className="card-b">
            {data.colleges.length > 0 && <div className="tags">{data.colleges.map((c) => (
              <span className="tag" key={c}>{c}{data.offered.includes(c) && <button type="button" aria-label={`Remove ${c}`} title="Remove" disabled={removingCollege} aria-busy={removingCollege} onClick={() => removeCollege(c)}><X className="ic" /></button>}</span>
            ))}</div>}
            <form className="add-row" onSubmit={(e) => { e.preventDefault(); addCollege(); }}>
              <input className="input" value={college} onChange={(e) => setCollege(e.target.value)} placeholder="Add a college" aria-label="College name" minLength={2} maxLength={60} required />
              <button className="btn sm" disabled={adding} aria-busy={adding}><Plus className="ic" />Add</button>
            </form>
          </div>
        </div>
        </div>
      </div>
      {doing === 'network' && <NewNetwork onClose={() => setDoing('')} onDone={close} />}
      {doing === 'device' && <NewCode onClose={close} />}
      {doing === 'person' && (staff.data
        ? <PersonDialog data={staff.data} onClose={() => setDoing('')} onDone={(made) => { close(); if (made) setIssued(made); }} />
        : <Dialog title="Add a person" onClose={() => setDoing('')}><div className="dialog-b"><Waiting of={staff} what="the teams and roles" /></div></Dialog>)}
      {doing === 'channel' && <NewChannel onClose={() => setDoing('')} onDone={close} />}
      {keys?.connect && <ConnectDialog channel={keys} onClose={() => setKeys(null)} onDone={() => { setKeys(null); reload(); }} />}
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
  const [once] = useOnce();
  const [add, busy] = useAction(async () => {
    setError('');
    try { const r = await api('POST', '/api/admin/channels', { ...f, once }); toast(`${r.label} added. It starts in test mode.`); } catch (err) { setError(explain(err)); throw err; }
    onDone();
  }, { quiet: true });
  return (
    <Dialog title="Add a channel" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); add(); }}>
        <div className="dialog-b">
          <Field label="Channel"><input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="Instagram" minLength={2} maxLength={30} required autoFocus /></Field>
          <Field label="Provider (optional)"><input value={f.provider} onChange={(e) => setF({ ...f, provider: e.target.value })} placeholder="Meta Graph API" maxLength={60} /></Field>
          <p className="sub">Incoming messages are received at once. Replies from EduCRM need the provider's send call added by a developer.</p>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>Add channel</button></div>
      </form>
    </Dialog>
  );
}

/** Paste a provider's keys and the channel goes live. The keys are encrypted on the server and never shown again in full. */
function ConnectDialog({ channel, onClose, onDone }: { channel: Channel; onClose: () => void; onDone: () => void }) {
  const c = channel.connect!;
  const [v, setV] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  // Saving and disconnecting share one guard: while either is on its way, neither button can start the other.
  const [send, busy] = useAction(async (body: object, said: string) => {
    setError('');
    try { await api('POST', '/api/admin/channels/connect', { channel: channel.channel, ...body }); } catch (err) { setError(explain(err)); throw err; }
    toast(said);
    onDone();
  }, { quiet: true });
  const submit = (e: FormEvent) => { e.preventDefault(); send({ values: v }, `${channel.label} is connected. Messages now go through ${c.provider}.`); };
  const disconnect = () => send({ disconnect: true }, `${channel.label} is back in test mode.`);
  const copy = () => navigator.clipboard?.writeText(channel.webhook || '').then(() => toast('Address copied.'), () => toast('Select the address and copy it.'));
  return (
    <Dialog title={`${c.connected ? 'Keys for' : 'Connect'} ${channel.label}`} onClose={onClose}>
      <form onSubmit={submit} autoComplete="off">
        <div className="dialog-b">
          <p className="sub">{c.provider}. Find these in {c.where}.</p>
          {c.fields.map((f, i) => (
            <Field key={f.key} label={`${f.label}${f.optional ? ' (optional)' : ''}`}>
              <input type={f.secret ? 'password' : 'text'} autoComplete={f.secret ? 'new-password' : 'off'} spellCheck={false} value={v[f.key] ?? (f.secret ? '' : f.shown)} onChange={(e) => setV({ ...v, [f.key]: e.target.value })} placeholder={f.secret && f.set ? `Saved ${f.shown}. Leave blank to keep it.` : f.hint} required={!f.optional && !f.set} maxLength={600} autoFocus={i === 0} />
            </Field>
          ))}
          {channel.webhook && <Field label="Address to give the provider for incoming messages"><span className="copy-row"><code className="mono">{channel.webhook}</code><button type="button" className="btn sm icon" aria-label="Copy the address" title="Copy" onClick={copy}><Copy className="ic" /></button></span></Field>}
          <p className="sub">Keys are encrypted on the server and are never shown again in full.</p>
          {error && <p className="err" role="alert">{error}</p>}
        </div>
        <div className="dialog-f">
          {c.connected && c.fields.some((f) => f.set) && <button type="button" className="btn danger" style={{ marginRight: 'auto' }} disabled={busy} onClick={disconnect}>Disconnect</button>}
          <button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} aria-busy={busy}>{c.connected ? 'Save keys' : 'Connect'}</button>
        </div>
      </form>
    </Dialog>
  );
}
