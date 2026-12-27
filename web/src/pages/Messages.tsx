import { ChevronLeft, GraduationCap, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { clock, ROLE } from '../lib/fmt';
import { Avatar, cx, go, Tile, toast } from '../lib/ui';

type Thread = { id: string; name: string; role: string; presence: string; status: string; unread: number; last: { body: string; at: number; mine: boolean } | null };
type Msg = { id: string; fromId: string; fromName: string; mine: boolean; body: string; at: number; student: { id: string | null; name: string } | null };
const day = (t: number) => new Date(t).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const when = (t: number) => (new Date(t).toDateString() === new Date().toDateString() ? clock(t) : new Date(t).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }));

/**
 * Messages between the people in the office: one thread with each colleague and one for everyone.
 * A student is shared as a link to the record; phone numbers and email addresses are taken out of the text on the server.
 */
export function Messages({ me, peer, query }: { me: Me; peer: string; query: URLSearchParams }) {
  const { data } = useData<{ threads: Thread[] }>('/api/chat', ['chat']);
  const open = peer || '';
  const share = query.get('student');
  const shareName = query.get('name');
  return (
    <section className={cx('view fit messages', open && 'reading')}>
      <div className="head"><h1><Tile />Team chat</h1></div>
      <div className="chatgrid">
        <div className="card people">
          <div className="list">{(data?.threads || []).map((t) => (
            <a key={t.id} className={cx('li', t.unread > 0 && 'unread')} href={`#/messages/${t.id}${share ? `?student=${share}&name=${encodeURIComponent(shareName || '')}` : ''}`} aria-current={open === t.id ? 'true' : undefined}>
              {t.id === 'office' ? <span className="avatar all" aria-hidden="true">All</span> : <Avatar name={t.name} />}
              <div><b>{t.name}</b><small>{t.last ? `${t.last.mine ? 'You: ' : ''}${t.last.body || 'Shared a student'}` : t.id === 'office' ? 'Everyone in the office' : ROLE[t.role as Me['role']] || ''}</small></div>
              <span className="meta">{t.last && <small>{when(t.last.at)}</small>}{t.unread > 0 && <span className="n new">{t.unread}</span>}</span>
            </a>
          ))}</div>
        </div>
        {open ? <Conversation key={open} peer={open} share={share ? { id: share, name: shareName || 'This student' } : null} />
          : <div className="card thread-card pick"><div className="empty"><b>{share ? `Choose who to share ${shareName || 'this student'} with` : 'Choose a conversation'}</b>Messages stay inside EduCRM, on office devices.</div></div>}
      </div>
    </section>
  );
}

function Conversation({ peer, share }: { peer: string; share: { id: string; name: string } | null }) {
  const { data, reload, error } = useData<{ peer: { id: string; name: string; role: string }; rows: Msg[] }>(`/api/chat/${peer}`, ['chat']);
  const [text, setText] = useState('');
  const [attached, setAttached] = useState(share);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [data?.rows.length]);
  if (error && !data) return <div className="card thread-card pick"><div className="empty"><b>That conversation is not available</b></div></div>;
  if (!data) return <div className="card thread-card" />;
  const send = async () => {
    if (!text.trim() && !attached) return;
    try {
      const r = await api('POST', `/api/chat/${peer}`, { body: text, studentId: attached?.id });
      if (r.masked) toast('Phone numbers and email addresses are not sent in messages. Share the student instead.');
      setText(''); setAttached(null); if (share) go(`/messages/${peer}`); reload();
    } catch (e) { toast(explain(e)); }
  };
  let last = '';
  return (
    <div className="card thread-card">
      <div className="chat-h">
        <a className="btn ghost sm icon back" href="#/messages" aria-label="All conversations"><ChevronLeft className="ic" /></a>
        {peer === 'office' ? <span className="avatar all" aria-hidden="true">All</span> : <Avatar name={data.peer.name} />}
        <div><b>{data.peer.name}</b><small>{peer === 'office' ? 'Everyone in the office sees this thread' : ROLE[data.peer.role as Me['role']]}</small></div>
      </div>
      <div className="thread">
        {data.rows.length === 0 && <div className="empty">No messages yet.</div>}
        {data.rows.map((m) => { const d = day(m.at); const head = d !== last; last = d; return (
          <div key={m.id} className="msg-wrap">
            {head && <div className="daysep">{d}</div>}
            <div className={cx('msg', m.mine ? 'out' : 'in')}>
              <div className="bubble">
                {!m.mine && peer === 'office' && <b>{m.fromName}</b>}
                {m.body}
                {m.student && (m.student.id ? <a className="shared" href={`#/student/${m.student.id}`}><GraduationCap className="ic" />{m.student.name}</a> : <span className="shared off"><GraduationCap className="ic" />{m.student.name}</span>)}
              </div>
              <small className="meta">{clock(m.at)}</small>
            </div>
          </div>
        ); })}
        <div ref={end} />
      </div>
      <div className="composer">
        {attached && <div className="attach"><GraduationCap className="ic" />{attached.name}<button type="button" className="link" onClick={() => setAttached(null)}>Remove</button></div>}
        <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={`Message ${peer === 'office' ? 'everyone' : data.peer.name.split(' ')[0]}`} aria-label="Message" maxLength={1000}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="bar"><span className="sp" /><button className="btn primary sm" onClick={send} disabled={!text.trim() && !attached}><Send className="ic" />Send</button></div>
      </div>
    </div>
  );
}
