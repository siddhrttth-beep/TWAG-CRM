import { FileText, Globe, Mail, MapPin, MessageSquare, PenLine, Phone, Video, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { initials } from './fmt';

export const cx = (...xs: (string | false | null | undefined)[]) => xs.filter(Boolean).join(' ');

// WhatsApp glyph from Simple Icons (CC0).
const WA = 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z';
const ICONS: Record<string, typeof Phone> = { call: Phone, sms: MessageSquare, email: Mail, chat: Globe, video: Video, walkin: MapPin, visit: MapPin, note: PenLine, form: FileText };

/** A pipeline stage in its own colour: a dot alone, or a tinted pill with the name. */
export function Stage({ stage, dot }: { stage: string; dot?: boolean }) {
  return dot ? <i className="sdot" data-stage={stage} title={stage} /> : <span className="pill" data-stage={stage}><i className="sdot" />{stage}</span>;
}

/** Each channel has one icon and one colour, the same wherever it appears. */
export function ChannelIcon({ channel }: { channel?: string | null }) {
  if (channel === 'whatsapp') return <svg className="ic" data-ch="whatsapp" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={WA} /></svg>;
  const I = ICONS[channel || ''] || FileText;
  return <I className="ic" data-ch={channel || undefined} aria-hidden="true" />;
}

export const Avatar = ({ name, size }: { name: string; size?: 'lg' | 'xs' }) => <span className={cx('avatar', size)} aria-hidden="true">{initials(name)}</span>;

export function Dialog({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('[autofocus], input, textarea, select, button.primary');
    first?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); before?.focus?.(); };
  }, []);
  return (
    <div className="scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={cx('dialog', wide && 'wide')} role="dialog" aria-modal="true" aria-label={title} ref={ref}>
        <div className="dialog-h"><h2>{title}</h2><button className="btn ghost sm icon" onClick={onClose} aria-label="Close"><X className="ic" /></button></div>
        {children}
        {footer && <div className="dialog-f">{footer}</div>}
      </div>
    </div>
  );
}

/** A small menu that opens under its button and closes on outside click or Escape. */
export function Menu({ button, children, align = 'left', up }: { button: (open: () => void, isOpen: boolean) => ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; up?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key); };
  }, [open]);
  return (
    <span className="menu-wrap" ref={ref}>
      {button(() => setOpen((o) => !o), open)}
      {open && <div className={cx('menu', align, up && 'up')} role="menu">{children(() => setOpen(false))}</div>}
    </span>
  );
}

type Toast = { id: number; text: string };
let push: (text: string) => void = () => {};
export const toast = (text: string) => push(text);
export function Toasts() {
  const [items, setItems] = useState<Toast[]>([]);
  useEffect(() => {
    push = (text) => {
      const id = Date.now() + Math.random();
      setItems((xs) => [...xs.slice(-2), { id, text }]);
      setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), 4200);
    };
  }, []);
  return <div className="toasts" role="status" aria-live="polite">{items.map((t) => <div className="toast" key={t.id}>{t.text}</div>)}</div>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

export function Pages({ page, pages, total, noun, onPage }: { page: number; pages: number; total: number; noun: string; onPage: (p: number) => void }) {
  return (
    <div className="pages">
      <span className="num">{total.toLocaleString('en-IN')} {noun}</span>
      <span className="sp" />
      <span className="num">Page {page} of {pages}</span>
      <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <button className="btn sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}

export const go = (hash: string) => { location.hash = hash; };
