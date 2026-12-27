import { ArrowUpRight, Check, Copy, Plus, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, explain, useData } from '../lib/api';
import { ChannelIcon, cx, Tile, toast } from '../lib/ui';

type Step = { id: string; label: string; done: boolean; detail: string; go: string };
type Channel = { channel: string; label: string; provider: string; mode: string; today: number; ready: boolean; needs: string };
type Data = { steps: Step[]; channels: Channel[]; colleges: string[]; offered: string[]; links: { chat: string; book: string }; siteLinked: boolean };

/** What is in place and what is still to do before the office goes live. Every line is read from the system's real state. */
export function Setup() {
  const { data, reload } = useData<Data>('/api/admin/setup');
  const [college, setCollege] = useState('');
  if (!data) return <section className="view" />;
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
                  : s.go ? <a className="link" href={`#/${s.go}`}>Open<ArrowUpRight className="ic" /></a> : <span />}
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
          <div className="card-h">Channels</div>
          <div className="list">{data.channels.map((c) => (
            <div className="li chn-setup" key={c.channel}>
              <ChannelIcon channel={c.channel} />
              <div><b>{c.label}</b><small>{c.ready ? c.provider : c.needs}</small></div>
              <span className={cx('state', !c.ready && 'soon')}><span className={cx('dot', c.ready ? 'mint' : 'peach')} />{c.ready ? 'Ready' : c.channel === 'video' ? 'Public server' : 'Test mode'}</span>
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
    </section>
  );
}
