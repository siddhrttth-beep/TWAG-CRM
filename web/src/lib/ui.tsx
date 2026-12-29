import { MessageCircle, ChevronDown, FileText, Globe, Mail, MapPin, MessageSquare, PenLine, Phone, Video, X } from 'lucide-react';
import { Component, createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { explain, newKey, report } from './api';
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
  const I = ICONS[channel || ''] || (channel?.startsWith('x-') ? MessageCircle : FileText);
  return <I className="ic" data-ch={channel || undefined} aria-hidden="true" />;
}

const hue = (name: string) => { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) % 997; return h % 6; };
/** Initials on one of six pastels. The colour comes from the name, so a person looks the same on every screen. */
export const Avatar = ({ name, size }: { name: string; size?: 'lg' | 'xs' }) => <span className={cx('avatar', size)} data-hue={hue(name)} aria-hidden="true">{initials(name)}</span>;

/** The icon of the section on screen, set once by the shell so every page title can show it. */
export const SectionIcon = createContext<ComponentType | null>(null);
export function Tile() { const Icon = useContext(SectionIcon); return Icon ? <span className="sec-tile" aria-hidden="true"><Icon /></span> : null; }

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

/** A small menu that opens under its button and closes on outside click or Escape. Escape closes the menu and nothing
 *  else: the menu hears the key first and keeps it, so a dialog the menu sits in stays open with what was typed in it.
 *  With `float` it is placed against the window, so a table or a scrolling card cannot clip it, and it opens upward when there is no room below. */
export function Menu({ button, children, align = 'left', up, float }: { button: (open: () => void, isOpen: boolean) => ReactNode; children: (close: () => void) => ReactNode; align?: 'left' | 'right'; up?: boolean; float?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties>();
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!open || !float || !ref.current) return setPos(undefined);
    const wrap = ref.current;
    // Measure the button itself: a trigger with negative margins (the owner cell) is wider than the wrapper around it.
    const r = (wrap.firstElementChild ?? wrap).getBoundingClientRect();
    const m = wrap.querySelector<HTMLElement>('.menu');
    const on = m?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (m && on) m.scrollTop = on.offsetTop - m.clientHeight / 2 + on.offsetHeight / 2; // a long list opens at the current choice
    const h = m?.offsetHeight || 0;
    const w = m?.offsetWidth || 184;
    const below = window.innerHeight - r.bottom - 8;
    setPos({
      position: 'fixed', right: 'auto', bottom: 'auto', minWidth: Math.max(184, Math.round(r.width)),
      top: below >= h || r.top - 8 < h ? r.bottom + 4 : r.top - h - 4,
      left: Math.max(8, Math.min(align === 'right' ? r.right - w : r.left, window.innerWidth - w - 8)),
    });
    const shut = (e: Event) => { if (!(e.target instanceof Node) || !wrap.contains(e.target)) setOpen(false); };
    window.addEventListener('scroll', shut, true);
    window.addEventListener('resize', shut);
    return () => { window.removeEventListener('scroll', shut, true); window.removeEventListener('resize', shut); };
  }, [open, float, align]);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      ref.current?.querySelector<HTMLElement>('button')?.focus(); // back on the button that opened it
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key, true); };
  }, [open]);
  return (
    <span className="menu-wrap" ref={ref}>
      {button(() => setOpen((o) => !o), open)}
      {open && <div className={cx('menu', align, up && 'up')} role="menu" style={float ? pos || { visibility: 'hidden' } : undefined}>{children(() => setOpen(false))}</div>}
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

/**
 * Runs a save, a send or any other action one at a time. A second click while the first is still on its way does
 * nothing, so nothing is recorded twice. A failure is explained in a toast unless `quiet` is set. `run` resolves to
 * true when the action went through, so a dialog closes and a form clears only then.
 */
export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<unknown>, opts: { quiet?: boolean } = {}): [run: (...args: A) => Promise<boolean>, busy: boolean] {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const latest = useRef(fn);
  latest.current = fn;
  const quiet = useRef(opts.quiet);
  quiet.current = opts.quiet;
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  const run = useCallback(async (...args: A) => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    try { await latest.current(...args); return true; }
    catch (e) { if (!quiet.current) toast(explain(e)); return false; }
    finally { running.current = false; if (shown.current) setBusy(false); }
  }, []);
  return [run, busy];
}

/**
 * For a link inside a row that opens on a click anywhere: the link makes the row reachable by keyboard and lets Ctrl or
 * Cmd open it in a new tab. A plain click is left to the row, which also remembers the list it was opened from.
 */
export function plainClick(e: ReactMouseEvent) {
  if (e.metaKey || e.ctrlKey || e.shiftKey) e.stopPropagation(); else e.preventDefault();
}

/**
 * What is open on a screen, one dialog at a time. `close` belongs to the dialog that was open when it was handed out:
 * a slow save that finishes after its dialog was cancelled does not close the one opened since, with what is typed in
 * it. It answers whether it closed anything.
 */
export function useOpen<T>(nothing: T): [what: T, open: (what: T) => void, close: () => boolean] {
  const [what, setWhat] = useState(nothing);
  const turn = useRef(0);
  const mine = turn.current;
  const open = (next: T) => { turn.current++; setWhat(next); };
  const close = () => { if (turn.current !== mine) return false; open(nothing); return true; };
  return [what, open, close];
}

/** The `once` key of a form: the same for every send of this form, so a repeat is ignored by the server. `renew` after a
 *  save that went through, when the form stays open for another entry. */
export function useOnce(): [key: string, renew: () => void] {
  const [key, setKey] = useState(newKey);
  return [key, useCallback(() => setKey(newKey()), [])];
}

/** Shown in place of a screen's content when it could not be loaded: what is missing, why, and a way to try again. */
export function LoadError({ error, onRetry, what }: { error: unknown; onRetry: () => void; what: string }) {
  return <div className="empty load-error" role="alert"><b>Couldn't load {what}</b>{explain(error)}<div><button className="btn sm" onClick={onRetry}>Try again</button></div></div>;
}
/** A quiet placeholder while the first answer is on its way. It holds the space; the words are for screen readers. */
export const Loading = ({ what }: { what?: string }) => <div className="loading" role="status" aria-live="polite"><span>Loading{what ? ` ${what}` : ''}</span></div>;
/** What a screen shows until its data arrives: the placeholder, or the error with a way to try again. Null once there is data. */
export function Waiting({ of, what }: { of: { data: unknown; error: unknown; reload: () => void }; what: string }) {
  if (of.data !== null && of.data !== undefined) return null;
  return of.error ? <LoadError error={of.error} onRetry={of.reload} what={what} /> : <Loading what={what} />;
}

/**
 * Catches a fault thrown while a screen is being drawn, which would otherwise take the whole page down to a blank one.
 * Around one screen it leaves the menu working, so the person can go elsewhere or reload; `whole` is the last line of
 * defence around the app. The fault is sent to the access log, without anything the screen was showing.
 */
export class Boundary extends Component<{ children: ReactNode; whole?: boolean }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    const screen = location.hash.replace(/^#\/?/, '').split(/[/?]/)[0] || 'opening';
    report(`The ${screen} screen stopped: ${error instanceof Error ? error.message : String(error)}`);
  }
  render() {
    if (!this.state.failed) return this.props.children;
    const reload = <button className={cx('btn', this.props.whole ? 'primary' : 'sm')} onClick={() => location.reload()}>Reload</button>;
    if (this.props.whole) return <section className="gate on"><div className="card"><div><h1>EduCRM hit a problem</h1><p className="sub">Reload the page to carry on. Everything already saved is safe.</p></div><div className="gate-acts">{reload}</div></div></section>;
    return <section className="view"><div className="card empty load-error" role="alert"><b>This screen hit a problem</b>The rest of EduCRM still works. Reload to open this screen again.<div>{reload}</div></div></section>;
  }
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}</label>;
}

/** A button that shows the current choice and opens a short list. It stands in for a native select, which every
 *  browser draws differently. With `field` it takes the full width and the look of a text box, for use in forms. */
export function Pick({ label, value, options, onChange, small, field, id }: { label: string; value: string; options: readonly (readonly [string, string])[]; onChange: (v: string) => void; small?: boolean; field?: boolean; id?: string }) {
  const current = options.find(([v]) => v === value)?.[1] ?? label;
  return (
    <Menu float button={(open, isOpen) => (
      <button type="button" id={id} className={cx('btn pick', small && 'sm', field && 'as-field', field && current === label && 'unset')} aria-haspopup="menu" aria-expanded={isOpen} aria-label={current === label ? label : `${label}: ${current}`} onClick={open}>
        <span>{current}</span><ChevronDown className="ic" />
      </button>
    )}>
      {(close) => options.map(([v, text]) => <button type="button" key={v} role="menuitemradio" aria-checked={v === value} onClick={() => { close(); if (v !== value) onChange(v); }}>{text}</button>)}
    </Menu>
  );
}

/** A labelled choice in a form. The label is a plain caption, not a <label>, so a click inside the open list cannot re-trigger the button. */
export function SelectField({ label, value, options, onChange, placeholder }: { label: string; value: string; options: readonly (readonly [string, string])[]; onChange: (v: string) => void; placeholder?: string }) {
  return <div className="field"><span>{label}</span><Pick field label={placeholder || label} value={value} options={options} onChange={onChange} /></div>;
}

export type Person = { id: string; name: string; presence?: string; status?: string; open?: number };
/** The list of people a student can be handed to, with how many open students each has. */
export function PeopleMenu({ people, current, onPick, button, align }: { people: Person[]; current?: string | null; onPick: (p: Person) => void; button: (open: () => void, isOpen: boolean) => ReactNode; align?: 'left' | 'right' }) {
  const stop = (e: ReactMouseEvent) => e.stopPropagation();
  // Fewest open students first, so the lightest-loaded person is the first choice; anyone away goes to the end.
  const order = [...people].sort((a, b) => Number(a.presence === 'away') - Number(b.presence === 'away') || (a.open ?? 0) - (b.open ?? 0) || a.name.localeCompare(b.name));
  const lightest = order.find((p) => p.presence !== 'away' && p.open != null && p.id !== current)?.id;
  return (
    <span className="menu-host" onClick={stop}>
      <Menu float align={align} button={button}>
        {(close) => (<>
          <span className="cap">Assign to</span>
          {order.map((p) => (
            <button type="button" key={p.id} role="menuitemradio" aria-checked={p.id === current} onClick={() => { close(); if (p.id !== current) onPick(p); }}>
              <Avatar name={p.name} size="xs" /><span>{p.name}</span><small className={cx(p.id === lightest && 'ok')}>{p.presence === 'away' ? 'Away' : p.open != null ? `${p.open} open${p.id === lightest ? ' · fewest' : ''}` : ''}</small>
            </button>
          ))}
        </>)}
      </Menu>
    </span>
  );
}

/** Who owns a student. A team lead or manager gets a menu here to hand the student to someone else. */
export function OwnerPick({ ownerId, ownerName, people, onPick }: { ownerId: string | null; ownerName: string | null; people?: Person[]; onPick: (p: Person) => void }) {
  const label = ownerName ? <><Avatar name={ownerName} size="xs" />{ownerName}</> : 'Unassigned';
  if (!people?.length) return <span className={cx('owner', !ownerName && 'none')}>{label}</span>;
  return (
    <PeopleMenu people={people} current={ownerId} onPick={onPick} button={(open, isOpen) => (
      <button type="button" className={cx('owner pickable', !ownerName && 'none')} aria-haspopup="menu" aria-expanded={isOpen} aria-label={`Owner: ${ownerName || 'Unassigned'}. Change`} onClick={open}>{label}<ChevronDown className="ic" /></button>
    )} />
  );
}

/** A list with a way out: choosing "Other" turns the list into a box for a name that is not on it. Used for courses and colleges. */
export function ChoiceField({ label, options, value, onChange, none = 'Not decided', other }: { label: string; options: string[]; value: string; onChange: (v: string) => void; none?: string; other: string }) {
  const [typing, setTyping] = useState(() => !!value && !options.includes(value) && options.length > 0);
  if (typing) {
    return (
      <div className="field"><span>{label}</span>
        <div className="with-x">
          <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={other} aria-label={`${label}, not on the list`} maxLength={60} required autoFocus />
          <button type="button" className="btn ghost sm icon" aria-label="Back to the list" title="Back to the list" onClick={() => { setTyping(false); onChange(''); }}><X className="ic" /></button>
        </div>
      </div>
    );
  }
  return (
    <SelectField label={label} value={value} placeholder={none} onChange={(v) => { if (v === '__other') { setTyping(true); onChange(''); } else onChange(v); }}
      options={[['', none], ...options.map((c) => [c, c] as const), ['__other', 'Other…']]} />
  );
}
export const CourseField = (p: { label: string; courses: string[]; value: string; onChange: (v: string) => void }) => <ChoiceField label={p.label} options={p.courses} value={p.value} onChange={p.onChange} other="Type the course name" />;
export const CollegeField = (p: { label: string; colleges: string[]; value: string; onChange: (v: string) => void }) => <ChoiceField label={p.label} options={p.colleges} value={p.value} onChange={p.onChange} other="Type the college name" />;

/** `more` says there are further rows than the count goes up to. */
export function Pages({ page, pages, total, more, noun, onPage }: { page: number; pages: number; total: number; more?: boolean; noun: string; onPage: (p: number) => void }) {
  return (
    <div className="pages">
      <span className="num">{total.toLocaleString('en-IN')}{more && '+'} {noun}</span>
      <span className="sp" />
      <span className="num">Page {page} of {pages}</span>
      <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>Previous</button>
      <button className="btn sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>Next</button>
    </div>
  );
}

export const go = (hash: string) => { location.hash = hash; };
