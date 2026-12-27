import { Calendar as CalendarIcon, Columns3, FlaskConical, GraduationCap, IdCard, ListChecks, LogOut, MapPin, MonitorSmartphone, Search, ShieldCheck, Sun, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, getDevice, onLockout, openStream, syncClock, useData } from './lib/api';
import { ROLE } from './lib/fmt';
import { Avatar, cx, go, Menu, toast, Toasts } from './lib/ui';
import { AccessLog } from './pages/AccessLog';
import { Calendar } from './pages/Calendar';
import { Devices } from './pages/Devices';
import { FrontDesk } from './pages/FrontDesk';
import { Gate, Paused, SignIn, type GateInfo } from './pages/Gate';
import { Palette } from './pages/Palette';
import { Pipeline } from './pages/Pipeline';
import { Setup } from './pages/Setup';
import { Simulator } from './pages/Simulator';
import { Staff } from './pages/Staff';
import { Student } from './pages/Student';
import { Students } from './pages/Students';
import { Team } from './pages/Team';
import { Today } from './pages/Today';

export type Me = { id: string; name: string; email: string; role: 'counsellor' | 'lead' | 'manager' | 'frontdesk' | 'owner'; team: string | null; desk: string | null; presence: string; device: string; demo: boolean; counts?: { today: number; alerts: number } };
type Phase = { at: 'boot' } | { at: 'gate'; gate: GateInfo } | { at: 'signin'; gate: GateInfo } | { at: 'paused' } | { at: 'app'; me: Me };

// Each role sees only the screens its work needs. Groups keep the longer lists readable: the day's work, the team, the controls.
const NAV = [
  { id: 'today', label: 'Today', icon: Sun, group: 'work', roles: ['counsellor', 'lead', 'manager'] },
  { id: 'students', label: 'Students', icon: GraduationCap, group: 'work', roles: ['counsellor', 'lead', 'manager', 'owner'] },
  { id: 'pipeline', label: 'Pipeline', icon: Columns3, group: 'work', roles: ['counsellor', 'lead', 'manager', 'owner'] },
  { id: 'calendar', label: 'Calendar', icon: CalendarIcon, group: 'work', roles: ['counsellor', 'lead', 'manager'] },
  { id: 'front-desk', label: 'Front desk', icon: MapPin, group: 'work', roles: ['frontdesk'] },
  { id: 'team', label: 'Team', icon: Users, group: 'team', roles: ['lead', 'manager', 'owner'] },
  { id: 'staff', label: 'Staff', icon: IdCard, group: 'team', roles: ['manager', 'owner'] },
  { id: 'access-log', label: 'Access log', icon: ShieldCheck, group: 'admin', roles: ['lead', 'manager', 'owner'] },
  { id: 'devices', label: 'Devices', icon: MonitorSmartphone, group: 'admin', roles: ['manager', 'owner'] },
  { id: 'setup', label: 'Setup', icon: ListChecks, group: 'admin', roles: ['manager', 'owner'] },
];
const home = (role: string) => (role === 'frontdesk' ? 'front-desk' : role === 'manager' || role === 'owner' ? 'team' : 'today');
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
const watermark = (text: string) => {
  const safe = text.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="260"><text x="20" y="150" transform="rotate(-22 210 130)" font-family="Inter,Arial,sans-serif" font-size="13" fill="#000" fill-opacity=".04">${safe} · ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
};

function Shell({ me: first, onSignOut }: { me: Me; onSignOut: () => void }) {
  const route = useRoute();
  const { data: fresh, reload } = useData<Me>('/api/me', ['queue', 'alert']);
  const me = fresh || first;
  const [palette, setPalette] = useState(false);
  const [simulator, setSimulator] = useState(false);
  const allowed = useMemo(() => NAV.filter((n) => n.roles.includes(me.role)), [me.role]);
  const view = route.view === 'student' || allowed.some((n) => n.id === route.view) ? route.view : home(me.role);

  useEffect(() => openStream(), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && me.role !== 'frontdesk') { e.preventDefault(); setPalette(true); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [me.role]);

  const signOut = async () => { await api('POST', '/api/auth/logout').catch(() => {}); onSignOut(); };
  const setPresence = async (presence: string) => { await api('POST', '/api/me/presence', { presence }); reload(); };
  const current = view === 'student' ? 'students' : view;

  return (
    <div className="shell">
      <aside className="side">
        <a className="brand" onClick={() => go(`/${home(me.role)}`)}><img className="m" src="/mark.png" alt="" /><img className="w" src="/wordmark.png" alt="EduCRM" /></a>
        {me.role !== 'frontdesk' && <button className="find" onClick={() => setPalette(true)}><Search className="ic" /><span>Search</span><kbd>Ctrl K</kbd></button>}
        <nav className="nav" aria-label="Main">
          {allowed.map((n, i) => (
            <a key={n.id} href={`#/${n.id}`} data-nav={n.id} className={cx(i > 0 && allowed[i - 1].group !== n.group && 'gap')} aria-current={current === n.id ? 'page' : undefined} title={n.label}>
              <n.icon className="ic" /><span>{n.label}</span>
              {n.id === 'today' && !!me.counts?.today && <span className="n">{me.counts.today}</span>}
              {n.id === 'access-log' && !!me.counts?.alerts && <span className="n">{me.counts.alerts}</span>}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          {me.demo && me.role !== 'frontdesk' && <button className="device" onClick={() => setSimulator(true)} title="Channel simulator"><FlaskConical className="ic" /><span>Channel simulator</span></button>}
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
            <button onClick={signOut}><LogOut className="ic" />Sign out</button>
          </>)}</Menu>
        </div>
      </aside>
      <main className="main" key={view + route.param}>
        {(view === 'students' || view === 'student') && <div className="wm" aria-hidden="true" style={{ backgroundImage: watermark(`${me.name} · ${me.device}`) }} />}
        {view === 'today' && <Today me={me} />}
        {view === 'students' && <Students me={me} query={route.query} />}
        {view === 'student' && <Student me={me} id={route.param} />}
        {view === 'pipeline' && <Pipeline me={me} />}
        {view === 'calendar' && <Calendar me={me} />}
        {view === 'team' && <Team me={me} />}
        {view === 'access-log' && <AccessLog me={me} query={route.query} />}
        {view === 'devices' && <Devices />}
        {view === 'staff' && <Staff me={me} />}
        {view === 'setup' && <Setup />}
        {view === 'front-desk' && <FrontDesk />}
      </main>
      {palette && <Palette onClose={() => setPalette(false)} />}
      {simulator && <Simulator studentId={view === 'student' ? route.param : undefined} onClose={() => setSimulator(false)} />}
    </div>
  );
}

export { cx };
