import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { explain } from '../lib/api';
import { Avatar, go, Stage } from '../lib/ui';
import { type Hit, useStudentSearch } from './Students';

/** Ctrl K: jump to any student you are allowed to see, without touching the mouse. */
export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const search = useStudentSearch(q);
  const hits = search.rows.slice(0, 8);
  const ready = search.state === 'ready';
  useEffect(() => { setAt(0); }, [search.rows]);
  const open = (h?: Hit) => { if (!h) return; onClose(); go(`/student/${h.id}`); };
  const key = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(i + 1, Math.max(hits.length, 1) - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
    // Enter opens a name only once the list is the answer to what is typed, never a hit left from a shorter search.
    if (e.key === 'Enter' && ready) open(hits[at]);
  };
  return (
    <div className="scrim" style={{ placeItems: 'start center' }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } /* this search only, not the dialog it was opened over */ }}>
      <div className="palette" role="dialog" aria-label="Search students">
        <label className="search"><Search className="ic" /><input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={key} placeholder="Search students by name or full number" maxLength={60} autoFocus /></label>
        {search.state === 'short' ? <p className="hint">Type at least two letters.</p>
          : search.state === 'failed' ? <p className="hint failed" role="alert">Couldn't search. {explain(search.error)} <button type="button" className="link" onClick={search.retry}>Try again</button></p>
          : hits.length === 0 ? <p className="hint" role="status">{ready ? 'No students found.' : 'Searching…'}</p> : (
            <div className="results" role="listbox" aria-busy={!ready}>{hits.map((h, i) => (
              <button key={h.id} role="option" aria-selected={i === at} onMouseEnter={() => setAt(i)} onClick={() => open(h)}><Avatar name={h.name} size="xs" /><span className="nm">{h.name}</span><small>{h.course}</small><Stage stage={h.stage} /></button>
            ))}</div>
          )}
      </div>
    </div>
  );
}
