import { useState } from 'react';
import type { Me } from '../App';
import { api, explain, useData } from '../lib/api';
import { ago } from '../lib/fmt';
import { ChannelIcon, cx, Stage, Tile, toast } from '../lib/ui';
import { nextLabel } from './Students';
import { openFrom } from './Today';

type Card = { id: string; name: string; course: string | null; college?: string | null; stage: string; ownerId: string | null; lastChannel: string | null; lastContactAt: number | null; createdAt: number; waitingSince: number | null; nextDueAt: number | null };
type Data = { lanes: { stage: string; total: number; rows: Card[] }[] };

export function Pipeline({ me }: { me: Me }) {
  const works = me.role === 'counsellor' || me.role === 'lead'; // managers and the owner have no students of their own
  const [mine, setMine] = useState(works);
  const { data, reload } = useData<Data>(`/api/pipeline${mine ? '?mine=1' : ''}`, ['queue']);
  const [over, setOver] = useState('');
  const total = data?.lanes.reduce((n, l) => n + l.total, 0);
  const ids = data?.lanes.flatMap((l) => l.rows.map((r) => r.id)) || [];

  const drop = async (stage: string, e: React.DragEvent) => {
    e.preventDefault();
    setOver('');
    const [id, from] = e.dataTransfer.getData('text/plain').split('|');
    if (!id || from === stage) return;
    try { await api('PATCH', `/api/students/${id}`, { stage }); reload(); }
    catch (err) { toast(explain(err)); }
  };

  return (
    <section className="view fit">
      <div className="head">
        <h1><Tile />Pipeline {total != null && <span className="num">{total}</span>}</h1>
        {me.role === 'lead' && <div className="seg"><button aria-pressed={!mine} onClick={() => setMine(false)}>Team</button><button aria-pressed={mine} onClick={() => setMine(true)}>Mine</button></div>}
      </div>
      <div className="board">
        {data?.lanes.map((lane) => (
          <div key={lane.stage} className={cx('lane', over === lane.stage && 'over')}
            onDragOver={(e) => { e.preventDefault(); setOver(lane.stage); }} onDragLeave={() => setOver('')} onDrop={(e) => drop(lane.stage, e)}>
            <div className="lane-h"><Stage stage={lane.stage} /><span className="num">{lane.total}</span></div>
            {lane.rows.map((c) => { const n = nextLabel(c); return (
              <a key={c.id} className="card deal" draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', `${c.id}|${c.stage}`)} onClick={() => openFrom(ids, c.id, 'students')}>
                <div className="top"><b>{c.name}</b><span title="Last contact"><ChannelIcon channel={c.lastChannel || 'form'} />{ago(c.lastContactAt || c.createdAt)}</span></div>
                <small>{[c.course || 'Course not set', c.college].filter(Boolean).join(' · ')}</small><em className={cx(n.tone)}>{n.text}</em>
              </a>
            ); })}
            {lane.total > lane.rows.length && <a className="link more" href={`#/students?stage=${lane.stage}`}>{lane.total - lane.rows.length} more</a>}
          </div>
        ))}
      </div>
    </section>
  );
}
