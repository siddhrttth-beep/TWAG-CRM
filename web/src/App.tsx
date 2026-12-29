import { Bell, Moon, Sun as SunIcon, Calendar as CalendarIcon, ChevronLeft, Columns3, MessagesSquare, FlaskConical, GraduationCap, LayoutDashboard, LogOut, Search, Settings, ShieldCheck, Sun, Users } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import mark from './img/mark.png';
import wordmark from './img/wordmark.png';
import { api, backoff, enrol, explain, forget, getDevice, keepAwake, lockedOut, onLockout, onWord, openStream, rereadDevice, resync, startUp, tell, useConnection, useData } from './lib/api';
import { ago, dateShort, parts, ROLE, setExtraChannels, setZone } from './lib/fmt';
import { Avatar, Boundary, cx, go, Menu, SectionIcon, toast, Toasts } from './lib/ui';
import { AccessLog } from './pages/AccessLog';
import { Calendar } from './pages/Calendar';
import { Devices } from './pages/Devices';
import { Gate, isSample, Opening, Paused, SignIn, Starting, type GateInfo } from './pages/Gate';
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
/** The answer to the one start-up request: the gate checks, the server's clock and zone, and who is signed in. */
type Start = GateInfo & { now?: number; zone?: string; session?: boolean; me?: Me; forgotten?: boolean };
type Phase = { at: 'boot' } | { at: 'down' } | { at: 'gate'; gate: Start; returning: boolean } | { at: 'signin'; gate: GateInfo; note?: string } | { at: 'paused'; sample: boolean; liftsAt?: unknown } | { at: 'app'; me: Me };
const RESTARTED = 'The demo server restarted, so sign in again. Sample data is fresh.';

// Three roles, each a superset of the one below: a counsellor's five working screens, plus Overview, Team and the
// Access log for a team lead, plus Settings for a manager. A screen with more than one page shows them as tabs, so the
// menu stays short. A counsellor lands on Today, where the work is; a team lead and a manager land on Overview.
type Role = Me['role'];
type Page = { id: string; label: string; roles?: Role[]; labels?: Partial<Record<Role, string>> };
const ALL: Role[] = ['counsellor', 'lead', 'manager'];
const NAV: { id: string; label: string; icon: typeof Sun; group: string; roles: Role[]; tabs?: Page[] }[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'work', roles: ['lead', 'manager'] },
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
  const [trying, setTrying] = useState(true);
  const shown = useRef(phase);
  shown.current = phase;
  const booting = useRef(false);
  const again = useRef(false); // something changed while a start-up was on its way: run one more when it ends
  const retry = useRef({ timer: 0, tries: 0 });
  const last = useRef<GateInfo>({ network: true, device: true });
  // After a restart on an empty disk (routine on the demo host) the server no longer knows this browser. In the demo
  // it is registered again without a word, once: `reEnrolled` stops a second try until someone has signed in, so a
  // server that keeps forgetting cannot make a loop. `restarted` carries the explanation to the sign-in card, and
  // `ended` does the same for a session that ran out under someone who was working, or a sign-in that was turned away.
  const reEnrolled = useRef(false);
  const restarted = useRef(false);
  const ended = useRef('');
  /** Someone is in the app: what was being carried to the next sign-in card is no longer wanted. */
  const arrived = () => { reEnrolled.current = restarted.current = false; ended.current = ''; };
  const paused = (me: Me, liftsAt?: unknown) => setPhase({ at: 'paused', sample: me.demo && isSample(me.email), liftsAt });

  /** Asks the server where this browser stands and shows the matching screen. Every way in and out goes through here:
   *  first load, after registering, after a lockout, after another tab changed something. */
  async function boot() {
    if (booting.current) { again.current = true; return; }
    booting.current = true;
    clearTimeout(retry.current.timer);
    setTrying(true);
    try {
      await rereadDevice();
      let start = await startUp<Start>();
      const mine = await getDevice();
      if (!start.device && start.demo && start.forgotten && mine && !reEnrolled.current) {
        reEnrolled.current = true;
        if (await enrol(start.demo.code, mine.label).then(() => true, () => false)) { restarted.current = true; tell('restarted'); start = await startUp<Start>(); }
      }
      retry.current.tries = 0;
      setZone(start.zone);
      last.current = start;
      if (!start.network || !start.device) { forget(); ended.current = ''; setPhase({ at: 'gate', gate: start, returning: !!mine && !start.forgotten }); }
      else if (start.session && start.me) {
        // Still the same person in the app (a refusal that turned out to be the clock, or another tab signed in
        // again): the screens stay, and load again in case the refusal left one of them with an error.
        const same = shown.current.at === 'app' && shown.current.me.id === start.me.id;
        if (!same) forget();
        arrived();
        setPhase({ at: 'app', me: start.me });
        if (same) resync();
      }
      else { forget(); setPhase({ at: 'signin', gate: start, note: restarted.current ? RESTARTED : ended.current || undefined }); }
    } catch {
      // No answer, or an answer that makes no sense: the server is starting, restarting or out of reach. Say so and
      // ask again, further apart each time. Someone already in the app stays there; the banner tells them.
      if (shown.current.at !== 'app') setPhase({ at: 'down' });
      retry.current.timer = window.setTimeout(boot, backoff(retry.current.tries++, 1500, 10_000));
    } finally {
      booting.current = false;
      setTrying(false);
      if (again.current) { again.current = false; boot(); }
    }
  }
  useEffect(() => {
    onLockout((e) => {
      const was = shown.current;
      // A sign-in that is turned down because the account is paused is answered on the sign-in card itself.
      if (booting.current || (e.code === 'paused' && was.at !== 'app')) return;
      forget();
      if (e.code === 'paused' && was.at === 'app') { tell('paused'); paused(was.me, e.extra.liftsAt); return; }
      if (e.code === 'signed_out' && was.at === 'app') ended.current = explain(e);
      // Turned away as a device while signing in. If the check that follows finds nothing wrong (a clock that had
      // drifted, for one), the card says to try again instead of saying nothing.
      if (e.code === 'perimeter' && was.at === 'signin') ended.current = 'That did not go through. Try again.';
      tell('out');
      boot();
    });
    // Another tab of this browser registered it, signed in, signed out or was paused: this tab follows at once.
    const offWord = onWord((word) => {
      const was = shown.current;
      if (word === 'restarted') restarted.current = true;
      if (word === 'paused' && was.at === 'app') { forget(); paused(was.me); }
      else boot();
    });
    // Coming back to this tab: the device may have been registered elsewhere meanwhile, and a start-up that is
    // waiting for the server asks again now instead of at its next turn.
    const onShow = () => { if (document.visibilityState === 'visible') rereadDevice().then((changed) => { if (changed || shown.current.at === 'down') boot(); }); };
    const onOnline = () => { if (shown.current.at === 'down') boot(); };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('online', onOnline);
    boot();
    return () => { offWord(); clearTimeout(retry.current.timer); document.removeEventListener('visibilitychange', onShow); window.removeEventListener('online', onOnline); };
  }, []);

  const signedIn = (me: Me) => {
    forget();
    tell('in');
    // Back to where the person was, so a session that ran out mid-task costs one sign-in and nothing else. After a
    // restart the records have new ids, so an address that names one student goes to the list instead.
    const at = location.hash.replace(/^#\/?/, '');
    if (!at) go(`/${home(me.role)}`);
    else if (restarted.current && at.startsWith('student/')) go('/students');
    arrived();
    setPhase({ at: 'app', me });
  };
  const signedOut = () => {
    forget();
    ended.current = '';
    tell('out');
    go('/'); // the next person at this desk starts on their own first screen, not on this one's last
    setPhase({ at: 'signin', gate: last.current });
  };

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
  if (phase.at === 'boot') screen = <Opening />;
  else if (phase.at === 'down') screen = <Starting trying={trying} onRetry={boot} />;
  else if (phase.at === 'gate') screen = <Gate gate={phase.gate} returning={phase.returning} onDone={boot} />;
  else if (phase.at === 'signin') screen = <SignIn gate={phase.gate} note={phase.note} onDone={signedIn} onPaused={() => setPhase({ at: 'paused', sample: false })} />;
  else if (phase.at === 'paused') screen = <Paused sample={phase.sample} liftsAt={phase.liftsAt} onDone={boot} />;
  else screen = <Shell key={phase.me.id} me={phase.me} onSignOut={signedOut} />;
  return <>{screen}{phase.at !== 'boot' && phase.at !== 'down' && <ConnectionBanner />}<Toasts /></>;
}

/** A slim line over the app (top of the window, bottom on a phone) while the server is not answering, or is slow to.
 *  It goes by itself. A blip that is over within a second or two never shows. */
function ConnectionBanner() {
  const state = useConnection();
  const [lasting, setLasting] = useState(false);
  useEffect(() => {
    if (state !== 'reconnecting') return setLasting(false);
    const t = setTimeout(() => setLasting(true), 1500);
    return () => clearTimeout(t);
  }, [state]);
  if (state === 'fine' || (state === 'reconnecting' && !lasting)) return null;
  const text = state === 'slow' ? 'The server is slow to answer. Still working.' : navigator.onLine === false ? 'You are offline. Changes will not be saved.' : 'Reconnecting. This may be out of date.';
  return <div className="conn" role="status"><span className="dot" />{text}</div>;
}

/** A faint, repeating name-and-device mark on screens that show student details, so a photo of the screen names its source. */
const watermark = (text: string, night: boolean) => {
  const safe = text.replace(/[<>&"']/g, '');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="260"><text x="20" y="150" transform="rotate(-22 210 130)" font-family="Arial,sans-serif" font-size="13" fill="${night ? '#fff' : '#000'}" fill-opacity="${night ? '.055' : '.04'}">${safe} · ${dateShort(Date.now())} ${parts(Date.now()).year}</text></svg>`;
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
  useEffect(() => keepAwake(), []);
  // The demo's sample data was replaced (it is refreshed each night): every record on screen may be gone, so start
  // again from this role's first screen with fresh data, and say why.
  useEffect(() => {
    const onReset = (e: Event) => {
      if ((e as CustomEvent).detail?.event !== 'reset') return;
      forget();
      setPalette(false);
      setSimulator(false);
      go(`/${home(me.role)}`);
      toast('The sample data was refreshed. You are back on your first screen.');
      setTimeout(resync, 60); // after the screen has changed, so the one being left does not load again
    };
    window.addEventListener('educrm', onReset);
    return () => window.removeEventListener('educrm', onReset);
  }, [me.role]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette(true); } };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [me.role]);

  // Signing out is only done when the server says so: the session lives in a cookie this page cannot clear, and on a
  // shared desk "signed out" must be true. A session that had already ended is handled like any other lockout.
  const signOut = async () => {
    try { await api('POST', '/api/auth/logout'); }
    catch (e) { if (!lockedOut(e)) toast('Could not sign out. Try again.'); return; }
    onSignOut();
  };
  const setPresence = async (presence: string) => {
    try { await api('POST', '/api/me/presence', { presence }); reload(); }
    catch (e) { toast(explain(e)); }
  };
  const current = view === 'student' ? 'students' : section?.id || view;

  return (
    <div className={cx('shell', rail && 'rail')}>
      <aside className="side">
        <button className="fold" onClick={fold} aria-label={rail ? 'Show the full menu' : 'Fold the menu to icons'} aria-expanded={!rail} title={rail ? 'Show the full menu' : 'Fold the menu to icons'}><ChevronLeft /></button>
        <a className="brand" onClick={() => go(`/${home(me.role)}`)}><img className="m" src={mark} width={61} height={38} alt="" /><img className="w" src={wordmark} width={169} height={32} alt="EduCRM" /></a>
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
        <Boundary>
        {view === 'overview' && <Overview me={me} />}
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
        </Boundary>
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
  // The count on the bell comes with the signed-in user. The list itself is fetched when it is first wanted: when the
  // bell is opened, or when a notice arrives (so it is already there when the bell is then opened), and it is kept
  // fresh from then on.
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    const onNotice = (e: Event) => { if ((e as CustomEvent).detail?.event === 'notice') setAsked(true); };
    window.addEventListener('educrm', onNotice);
    return () => window.removeEventListener('educrm', onNotice);
  }, []);
  const { data, error, reload } = useData<{ rows: Notice[]; unread: number }>(asked ? '/api/notices' : null, ['notice']);
  const read = (id?: string) => api('POST', '/api/notices/read', id ? { id } : {}).then(reload, () => {});
  const n = data?.unread ?? unread;
  return (
    <Menu float button={(open, isOpen) => (
      <button type="button" className={cx('bell', isOpen && 'on')} aria-haspopup="menu" aria-expanded={isOpen} aria-label={n ? `Notifications, ${n} new` : 'Notifications'} title="Notifications" onClick={() => { setAsked(true); open(); }}>
        <Bell className="ic" />{n > 0 && <span className="n new">{n > 9 ? '9+' : n}</span>}
      </button>
    )}>{(close) => !data ? (
      <div className="notices-wait"><div className="notices-h"><b>Notifications</b></div><p className="sub" role="status">{error ? explain(error) : 'Loading…'}</p></div>
    ) : (
      <div className="notices">
        <div className="notices-h"><b>Notifications</b>{n > 0 && <button type="button" className="link" onClick={() => read()}>Mark all as read</button>}</div>
        {!data.rows.length ? <p className="sub">Nothing yet. You will be told here when a student is assigned to you or an escalation needs you.</p> : data.rows.map((x) => (
          <button type="button" key={x.id} className={cx('notice', !x.readAt && 'new')} onClick={() => { close(); if (!x.readAt) read(x.id); if (x.link) go(x.link); }}>
            <b>{x.title}</b>{x.detail && <span>{x.detail}</span>}<small>{ago(x.at) === 'Just now' ? 'Just now' : `${ago(x.at)} ago`}</small>
          </button>
        ))}
      </div>
    )}</Menu>
  );
}

export { cx };
