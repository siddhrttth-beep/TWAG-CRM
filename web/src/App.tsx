import { Bell, Moon, Sun as SunIcon, Calendar as CalendarIcon, ChevronLeft, Columns3, MessagesSquare, FlaskConical, GraduationCap, LayoutDashboard, LogOut, Search, Settings, ShieldCheck, Sun, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, getDevice, onLockout, openStream, syncClock, useData } from './lib/api';
import { ago, ROLE, setExtraChannels } from './lib/fmt';
import { Avatar, cx, go, Menu, SectionIcon, toast, Toasts } from './lib/ui';
import { AccessLog } from './pages/AccessLog';
import { Calendar } from './pages/Calendar';
import { Devices } from './pages/Devices';
import { Gate, Paused, SignIn, type GateInfo } from './pages/Gate';
import { Messages } from './pages/Messages';
import { Overview } from './pages/Overview';
import { Palette } from './pages/Palette';
import { Pipeline } from './pages/Pipeline';
import { Setup } from './pages/Setup';
import { Simulator } from './pages/Simulator';
import { Staff } from './pages/Staff';
import { Student } from './pages/Student';
import { Students } from './pages/Students';
import { Team } from './pages/Team';
import { Today } from './pages/Today';
import { WalkIns } from './pages/WalkIns';

export type Me = { id: string; name: string; email: string; role: 'counsellor' | 'lead' | 'manager'; team: string | null; desk: string | null; presence: string; device: string; demo: boolean; counts?: { today: number; alerts: number; notices?: number; messages?: number; escalations?: number }; channels?: { id: string; label: string }[] };
type Phase = { at: 'boot' } | { at: 'gate'; gate: GateInfo } | { at: 'signin'; gate: GateInfo } | { at: 'paused' } | { at: 'app'; me: Me };

// Three roles, each a superset of the one below: a counsellor's five working screens, plus Overview, Team and the
// Access log for a team lead, plus Settings for a manager. A screen with more than one page shows them as tabs, so the
// menu stays short. A counsellor lands on Today, where the work is; a team lead and a manager land on Overview.
type Role = Me['role'];
type Page = { id: string; label: string; roles?: Role[]; labels?: Partial<Record<Role, string>> };
const ALL: Role[] = ['counsellor', 'lead', 'manager'];
const NAV: { id: string; label: string; icon: typeof Sun; group: string; roles: Role[]; tabs?: Page[] }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'work', roles: ['lead', 'manager'], tabs: [{ id: 'overview', label: 'Overview' }, { id: 'reports', label: 'Reports' }] },
  { id: 'today', label: 'Today', icon: Sun, group: 'work', roles: ALL, tabs: [{ id: 'today', label: 'My day', labels: { manager: 'Office queue' } }, { id: 'walk-ins', label: 'Walk-ins' }] },
  { id: 'students', label: 'Students', icon: GraduationCap, group: 'work', roles: ALL },
  { id: 'pipeline', label: 'Pipeline', icon: Columns3, group: 'work', roles: ALL },
  { id: 'calendar', label: 'Calendar', icon: CalendarIcon, group: 'work', roles: ALL },
  { id: 'messages', label: 'Team chat', icon: MessagesSquare, group: 'work', roles: ALL },
  { id: 'team', label: 'Team', icon: Users, group: 'team', roles: ['lead', 'manager'], tabs: [{ id: 'team', label: 'Workload' }, { id: 'staff', label: 'Staff', roles: ['manager'] }] },
  { id: 'access-log', label: 'Access log', icon: ShieldCheck, group: 'team', roles: ['lead', 'manager'] },
  { id: 'devices', label: 'Settings', icon: Settings, group: 'admin', roles: ['manager'], tabs: [{ id: 'devices', label: 'Devices and limits' }, { id: 'setup', label: 'Setup' }] },
];
const pagesOf = (n: (typeof NAV)[number], role: Role) => (n.tabs || [{ id: n.id, label: n.label } as Page]).filter((t) => !t.roles || t.roles.includes(role)).map((t) => ({ id: t.id, label: t.labels?.[role] || t.label }));
const home = (role: string) => (role === 'counsellor' ? 'today' : 'overview');
/** New leads are handed to counsellors and team leads, so only they set themselves available or away. */
const takesLeads = (role: string) => role === 'counsellor' || role === 'lead';

function useRoute() {
  const read = () => { const [path, query = ''] = location.hash.replace(/^#\/?/, '').split('?'); const [view = '', param = ''] = path.split('/'); return { view, param, query: new URLSearchParams(query) }; };
  const [route, setRoute] = useState(read);
  useEffect(() => { const on = () => setRoute(read()); window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  return route;
}

export function App() {
  const [phase, setPhase] = useState<Phase>({ at: 'boot' });
  const booting = useRef(false);

  async function boot() {
    if (booting.current) return;
    booting.current = true;
    try {
      await syncClock();
      await getDevice();
      const gate = await api<GateInfo>('GET', '/api/gate');
      if (!gate.network || !gate.device) return setPhase({ at: 'gate', gate });
      try { setPhase({ at: 'app', me: await api<Me>('GET', '/api/me') }); }
      catch (e) { if (e instanceof ApiError && e.code === 'signed_out') setPhase({ at: 'signin', gate }); else if (!(e instanceof ApiError)) throw e; }
    } catch { setPhase({ at: 'gate', gate: { network: false, device: false, offline: true } }); }
    finally { booting.current = false; }
  }
  useEffect(() => {
    onLockout((e) => { if (booting.current) return; if (e.code === 'paused') setPhase({ at: 'paused' }); else boot(); });
    boot();
  }, []);

  // Deterrents in the browser. The limits that matter are enforced on the server; these add evidence to the log.
  useEffect(() => {
    if (phase.at !== 'app') return;
    const onCopy = (e: ClipboardEvent) => {
      const text = String(document.getSelection() || '');
      if (text.length < 160 && text.split('\n').length < 4) return;
      e.preventDefault();
      toast('Copying lists is turned off. This was logged.');
      api('POST', '/api/client-event', { type: 'copy', detail: `${text.split('\n').length} lines from the ${location.hash.replace(/^#\/?/, '').split('/')[0] || 'app'} screen` }).catch(() => {});
    };
    const onPrint = () => { api('POST', '/api/client-event', { type: 'print', detail: 'Tried to print or save the page' }).catch(() => {}); };
    document.addEventListener('copy', onCopy);
    window.addEventListener('beforeprint', onPrint);
    return () => { document.removeEventListener('copy', onCopy); window.removeEventListener('beforeprint', onPrint); };
  }, [phase.at]);

  let screen;
  if (phase.at === 'boot') screen = null;
  else if (phase.at === 'gate') screen = <Gate gate={phase.gate} onDone={boot} />;
  else if (phase.at === 'signin') screen = <SignIn gate={phase.gate} onDone={(me) => { go(`/${home(me.role)}`); setPhase({ at: 'app', me }); }} />;
  else if (phase.at === 'paused') screen = <Paused onDone={boot} />;
  else screen = <Shell me={phase.me} onSignOut={boot} />;
  return <>{screen}<Toasts /></>;
}

/** A faint, repeating name-and-device mark on screens that show student details, so a photo of the screen names its source. */
const watermark = (text: string, night: boolean) => {
  const safe = text.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="260"><text x="20" y="150" transform="rotate(-22 210 130)" font-family="Inter,Arial,sans-serif" font-size="13" fill="${night ? '#fff' : '#000'}" fill-opacity="${night ? '.055' : '.04'}">${safe} · ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

function Shell({ me: first, onSignOut }: { me: Me; onSignOut: () => void }) {
  const route = useRoute();
  const { data: fresh, reload } = useData<Me>('/api/me', ['queue', 'alert', 'notice', 'chat']);
  const me = fresh || first;
  setExtraChannels(me.channels); // channels the manager added, so their names and icons show everywhere
  const [palette, setPalette] = useState(false);
  const [simulator, setSimulator] = useState(false);
  const [night, setNight] = useState(() => document.documentElement.dataset.mode === 'night');
  const flip = () => { const on = !night; setNight(on); setTheme(on); };
  const [rail, setRail] = useState(() => { try { return localStorage.getItem('educrm.menu') === 'icons'; } catch { return false; } }); // a display preference, nothing about students
  const fold = () => setRail((was) => { try { localStorage.setItem('educrm.menu', was ? 'full' : 'icons'); } catch { /* private window: the choice lasts for this visit */ } return !was; });
  const allowed = useMemo(() => NAV.filter((n) => n.roles.includes(me.role)), [me.role]);
  const sectionOf = (v: string) => allowed.find((n) => pagesOf(n, me.role).some((p) => p.id === v));
  const view = route.view === 'student' || sectionOf(route.view) ? route.view : home(me.role);
  const section = sectionOf(view); // found from the page actually shown, so an empty or unknown address still gets its tabs
  const tabs = section ? pagesOf(section, me.role) : [];

  useEffect(() => openStream(), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(true); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [me.role]);

  const signOut = async () => { await api('POST', '/api/auth/logout').catch(() => {}); onSignOut(); };
  const setPresence = async (presence: string) => { await api('POST', '/api/me/presence', { presence }); reload(); };
  const current = view === 'student' ? 'students' : section?.id || view;

  return (
    <div className={cx('shell', rail && 'rail')}>
      <aside className="side">
        <button className="fold" onClick={fold} aria-label={rail ? 'Show the full menu' : 'Fold the menu to icons'} aria-expanded={!rail} title={rail ? 'Show the full menu' : 'Fold the menu to icons'}><ChevronLeft /></button>
        <a className="brand" onClick={() => go(`/${home(me.role)}`)}><img className="m" src="/mark.png" alt="" /><img className="w" src="/wordmark.png" alt="EduCRM" /></a>
        <div className="find-row">
          <button className="find" onClick={() => setPalette(true)}><Search className="ic" /><span>Search</span><kbd>Ctrl K</kbd></button>
          <Notices unread={me.counts?.notices || 0} />
        </div>
        <nav className="nav" aria-label="Main">
          {allowed.map((n, i) => (
            <a key={n.id} href={`#/${n.id}`} data-nav={n.id} className={cx(i > 0 && allowed[i - 1].group !== n.group && 'gap')} aria-current={current === n.id ? 'page' : undefined} title={n.label}>
              <n.icon className="ic" /><span>{n.label}</span>
              {n.id === 'today' && !!me.counts?.today && <span className="n">{me.counts.today}</span>}
              {n.id === 'access-log' && !!me.counts?.alerts && <span className="n">{me.counts.alerts}</span>}
              {n.id === 'messages' && !!me.counts?.messages && <span className="n new">{me.counts.messages}</span>}
              {n.id === 'team' && !!me.counts?.escalations && <span className="n new" title="Escalations waiting for you">{me.counts.escalations}</span>}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className="device" title="This device is registered and on the office network"><span className="dot mint" /><span>Office device · {me.device}</span></div>
          <Menu up button={(open) => (
            <button className="me" onClick={open} aria-label="Account">
              <Avatar name={me.name} /><div><b>{me.name}</b><span>{ROLE[me.role]}{takesLeads(me.role) && me.presence === 'away' ? ' · Away' : ''}</span></div>
            </button>
          )}>{(close) => (<>
            {takesLeads(me.role) && <>
              <span className="cap">New leads</span>
              <button role="menuitemradio" aria-checked={me.presence !== 'away'} onClick={() => { setPresence('available'); close(); }}><span className="dot mint" />Available</button>
              <button role="menuitemradio" aria-checked={me.presence === 'away'} onClick={() => { setPresence('away'); close(); }}><span className="dot" />Away</button>
              <hr />
            </>}
            <button onClick={() => { flip(); close(); }}>{night ? <SunIcon className="ic" /> : <Moon className="ic" />}{night ? 'Day mode' : 'Night mode'}</button>
            {me.demo && <button onClick={() => { setSimulator(true); close(); }} title="Demo only: plays an incoming message on any channel, since no live provider keys are connected"><FlaskConical className="ic" />Simulate an incoming message</button>}
            <hr />
            <button onClick={signOut}><LogOut className="ic" />Sign out</button>
          </>)}</Menu>
        </div>
      </aside>
      <main className={cx('main', tabs.length > 1 && 'tabbed')} key={view + route.param} data-section={current}>
        <SectionIcon.Provider value={section?.icon || (view === 'student' ? GraduationCap : null)}>
        {tabs.length > 1 && <nav className="tabs" aria-label={section!.label}>{tabs.map((t) => <a key={t.id} href={`#/${t.id}`} aria-current={view === t.id ? 'page' : undefined}>{t.label}</a>)}</nav>}
        {(view === 'students' || view === 'student') && <div className="wm" aria-hidden="true" style={{ backgroundImage: watermark(`${me.name} · ${me.device}`, night) }} />}
        {(view === 'overview' || view === 'reports') && <Overview me={me} reports={view === 'reports'} />}
        {view === 'today' && <Today me={me} />}
        {view === 'students' && <Students me={me} query={route.query} />}
        {view === 'student' && <Student me={me} id={route.param} />}
        {view === 'pipeline' && <Pipeline me={me} />}
        {view === 'calendar' && <Calendar me={me} />}
        {view === 'messages' && <Messages me={me} peer={route.param} query={route.query} />}
        {view === 'team' && <Team me={me} />}
        {view === 'access-log' && <AccessLog me={me} query={route.query} />}
        {view === 'devices' && <Devices />}
        {view === 'staff' && <Staff me={me} />}
        {view === 'setup' && <Setup />}
        {view === 'walk-ins' && <WalkIns me={me} />}
        </SectionIcon.Provider>
      </main>
      {palette && <Palette onClose={() => setPalette(false)} />}
      {simulator && <Simulator studentId={view === 'student' ? route.param : undefined} onClose={() => setSimulator(false)} />}
    </div>
  );
}

/** Every visit starts in day mode. Night mode is on only once someone switches it on, and lasts for that browser tab. */
function setTheme(dark: boolean) {
  if (dark) document.documentElement.dataset.mode = 'night'; else delete document.documentElement.dataset.mode;
  try { if (dark) sessionStorage.setItem('educrm.theme', 'dark'); else sessionStorage.removeItem('educrm.theme'); } catch { /* storage may be off; the choice then lasts until the page is reloaded */ }
}
try { localStorage.removeItem('educrm.theme'); } catch { /* an older build kept the choice for good; it no longer does */ }
try { if (sessionStorage.getItem('educrm.theme') === 'dark') document.documentElement.dataset.mode = 'night'; } catch { /* stays in day mode */ }

type Notice = { id: string; kind: string; title: string; detail: string; link: string; at: number; readAt: number | null };
/** What now needs this person: a student handed to them, an escalation waiting on them, a decision that came back. Opens from the bell beside Search. */
function Notices({ unread }: { unread: number }) {
  const { data, reload } = useData<{ rows: Notice[]; unread: number }>('/api/notices', ['notice']);
  const read = (id?: string) => api('POST', '/api/notices/read', id ? { id } : {}).then(reload, () => {});
  const n = data?.unread ?? unread;
  return (
    <Menu float button={(open, isOpen) => (
      <button type="button" className={cx('bell', isOpen && 'on')} aria-haspopup="menu" aria-expanded={isOpen} aria-label={n ? `Notifications, ${n} new` : 'Notifications'} title="Notifications" onClick={open}>
        <Bell className="ic" />{n > 0 && <span className="n new">{n > 9 ? '9+' : n}</span>}
      </button>
    )}>{(close) => (
      <div className="notices">
        <div className="notices-h"><b>Notifications</b>{n > 0 && <button type="button" className="link" onClick={() => read()}>Mark all as read</button>}</div>
        {!data?.rows.length ? <p className="sub">Nothing yet. You will be told here when a student is assigned to you or an escalation needs you.</p> : data.rows.map((x) => (
          <button type="button" key={x.id} className={cx('notice', !x.readAt && 'new')} onClick={() => { close(); if (!x.readAt) read(x.id); if (x.link) go(x.link); }}>
            <b>{x.title}</b>{x.detail && <span>{x.detail}</span>}<small>{ago(x.at) === 'Just now' ? 'Just now' : `${ago(x.at)} ago`}</small>
          </button>
        ))}
      </div>
    )}</Menu>
  );
}

export { cx };
