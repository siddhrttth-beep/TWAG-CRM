import { ChevronLeft, GraduationCap, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { Me } from '../App';
import { api, useData } from '../lib/api';
import { clock, dateShort, dayStart, ROLE, shortDate } from '../lib/fmt';
import { Avatar, cx, go, Loading, LoadError, Tile, toast, useAction, useOnce, Waiting } from '../lib/ui';

type Thread = { id: string; name: string; role: string; presence: string; status: string; unread: number; last: { body: string; at: number; mine: boolean } | null };
type Msg = { id: string; fromId: string; fromName: string; mine: boolean; body: string; at: number; student: { id: string | null; name: string } | null };
const when = (t: number) => (dayStart(t) === dayStart() ? clock(t) : dateShort(t));

/**
 * Messages between the people in the office: one thread with each colleague and one for everyone.
 * A student is shared as a link to the record; phone numbers and email addresses are taken out of the text on the server.
 */
export function Messages({ me, peer, query }: { me: Me; peer: string; query: URLSearchParams }) {
  const threads = useData<{ threads: Thread[] }>('/api/chat', ['chat']);
  const open = peer || '';
  const share = query.get('student');
  const shareName = query.get('name');
  return (
    <section className={cx('view fit messages', open && 'reading')}>
      <div className="head"><h1><Tile />Team chat</h1></div>
      <div className="chatgrid">
        <div className="card people">
          <Waiting of={threads} what="your conversations" />
          <div className="list">{(threads.data?.threads || []).map((t) => (
            <a key={t.id} className={cx('li', t.unread > 0 && 'unread')} href={`#/messages/${t.id}${share ? `?student=${share}&name=${encodeURIComponent(shareName || '')}` : ''}`} aria-current={open === t.id ? 'true' : undefined}>
              {t.id === 'office' ? <span className="avatar all" aria-hidden="true">All</span> : <Avatar name={t.name} />}
              <div><b>{t.name}</b><small>{t.last ? `${t.last.mine ? 'You: ' : ''}${t.last.body || 'Shared a student'}` : t.id === 'office' ? 'Everyone in the office' : ROLE[t.role as Me['role']] || ''}</small></div>
              <span className="meta">{t.last && <small>{when(t.last.at)}</small>}{t.unread > 0 && <span className="n new">{t.unread}</span>}</span>
            </a>
          ))}</div>
        </div>
        {open ? <Conversation key={open} me={me.id} peer={open} share={share ? { id: share, name: shareName || 'This student' } : null} />
          : <div className="card thread-card pick"><div className="empty"><b>{share ? `Choose who to share ${shareName || 'this student'} with` : 'Choose a conversation'}</b>Messages stay inside EduCRM, on office devices.</div></div>}
      </div>
    </section>
  );
}

function Conversation({ me, peer, share }: { me: string; peer: string; share: { id: string; name: string } | null }) {
  // A message in another thread changes the list on the left, not this conversation, so only the ones between these
  // two people (or to the whole office, in that thread) bring a reload.
  const ours = (d: { from?: string; to?: string }) => (peer === 'office' ? d.to === peer : (d.from === peer && d.to === me) || (d.from === me && d.to === peer));
  const q = useData<{ peer: { id: string; name: string; role: string }; rows: Msg[] }>(`/api/chat/${peer}`, ['chat'], ours);
  const { data, reload, error } = q;
  const [text, setText] = useState('');
  const [attached, setAttached] = useState(share);
  const [once, renew] = useOnce();
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [data?.rows.at(-1)?.id]);
  // One send at a time, from the key or the button. What was typed is cleared only once it has gone; after a failure it is all still there.
  const [send, sending] = useAction(async () => {
    const sent = text;
    const r = await api('POST', `/api/chat/${peer}`, { body: sent, studentId: attached?.id, once });
    if (r.masked) toast('Phone numbers and email addresses are not sent in messages. Share the student instead.');
    setText((now) => (now.startsWith(sent) ? now.slice(sent.length).trimStart() : now)); // anything typed while it was on its way stays for the next message
    setAttached(null);
    renew();
    if (share) go(`/messages/${peer}`);
    reload();
  });
  if (!data) {
    // Only "there is no such conversation" is said as that. A server or network fault says what it is and offers another try.
    const back = <div><a className="btn sm" href="#/messages">All conversations</a></div>;
    if (error?.status === 404) return <div className="card thread-card pick"><div className="empty"><b>That conversation is not available</b>The person may no longer have an account here.{back}</div></div>;
    return <div className="card thread-card pick">{error ? <LoadError error={error} onRetry={reload} what="this conversation" /> : <Loading what="the conversation" />}</div>;
  }
  const ready = !!(text.trim() || attached) && !sending;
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
        {data.rows.map((m) => { const d = shortDate(m.at); const head = d !== last; last = d; return (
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
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (ready) send(); } }} />
        <div className="bar"><span className="sp" /><button className="btn primary sm" onClick={send} disabled={!ready} aria-busy={sending}><Send className="ic" />Send</button></div>
      </div>
    </div>
  );
}
