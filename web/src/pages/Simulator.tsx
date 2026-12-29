import { useState } from 'react';
import { api } from '../lib/api';
import { CHANNEL, EXTRA_CHANNELS } from '../lib/fmt';
import { ChannelIcon, Dialog, go, useAction } from '../lib/ui';

const ORDER = ['whatsapp', 'call', 'sms', 'email', 'chat', 'video', 'walkin'];
const WHAT: Record<string, string> = { whatsapp: 'Incoming message', call: 'Missed call', sms: 'Incoming text', email: 'Incoming email', chat: 'Website enquiry', video: 'Session ended', walkin: 'Front-desk visit' };

/** Demo mode only. Fires a provider-shaped webhook through the same gateway a real provider would call. */
export function Simulator({ studentId, onClose }: { studentId?: string; onClose: () => void }) {
  const [target, setTarget] = useState(studentId ? 'this' : 'new');
  const [last, setLast] = useState<{ channel: string; provider: string; payload: unknown; studentId: string; created: boolean } | null>(null);
  // Each press makes one incoming message, so a second press waits for the first to land.
  const [fire, firing] = useAction(async (channel: string) => {
    const r = await api('POST', `/api/simulate/${channel}`, target === 'this' ? { studentId } : {});
    setLast({ channel, provider: r.provider, payload: r.payload, studentId: r.result[0]?.studentId, created: r.result[0]?.created });
  });
  return (
    <Dialog title="Channel simulator" onClose={onClose} wide>
      <div className="dialog-b" style={{ paddingBottom: 20 }}>
        {studentId && <div className="seg" style={{ alignSelf: 'flex-start' }}><button aria-pressed={target === 'this'} onClick={() => setTarget('this')}>From this student</button><button aria-pressed={target === 'new'} onClick={() => setTarget('new')}>From a new number</button></div>}
        <div className="chips">{[...ORDER, ...EXTRA_CHANNELS.map((c) => c.id)].map((c) => <button key={c} className="chip" disabled={firing} aria-busy={firing} onClick={() => fire(c)} title={WHAT[c] || 'Incoming message'}><ChannelIcon channel={c} />{CHANNEL[c]}</button>)}</div>
        {last && (<>
          <p className="sub">{last.provider} · {last.created ? 'new lead created and assigned' : 'matched to an existing student'} · <a className="link" onClick={() => { onClose(); go(`/student/${last.studentId}`); }}>Open the timeline</a></p>
          <pre className="payload">{JSON.stringify(last.payload, null, 2)}</pre>
        </>)}
      </div>
    </Dialog>
  );
}
