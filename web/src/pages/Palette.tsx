import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Avatar, go } from '../lib/ui';

type Hit = { id: string; name: string; course: string | null; stage: string };

/** Ctrl K: jump to any student you are allowed to see, without touching the mouse. */
export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (q.trim().length < 2) { setHits(null); return; }
    const t = setTimeout(() => api('GET', `/api/students?q=${encodeURIComponent(q.trim())}`).then((r) => { setHits(r.rows.slice(0, 8)); setAt(0); }).catch(() => {}), 220);
    return () => clearTimeout(t);
  }, [q]);
  const open = (h?: Hit) => { if (!h) return; onClose(); go(`/student/${h.id}`); };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') onClose();
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(i + 1, (hits?.length || 1) - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
    if (e.key === 'Enter') open(hits?.[at]);
  };
  return (
    <div className="scrim" style={{ placeItems: 'start center' }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-label="Search students">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key} placeholder="Search students by name or full number" autoFocus /></label>
        {hits === null ? <p className="hint">Type at least two letters.</p> : hits.length === 0 ? <p className="hint">No students found.</p> : (
          <div className="results" role="listbox">{hits.map((h, i) => (
            <button key={h.id} role="option" aria-selected={i === at} onMouseEnter={() => setAt(i)} onClick={() => open(h)}><Avatar name={h.name} size="xs" />{h.name}<small>{[h.course, h.stage].filter(Boolean).join(' · ')}</small></button>
          ))}</div>
        )}
      </div>
    </div>
  );
}
