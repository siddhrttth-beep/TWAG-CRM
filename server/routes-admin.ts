// People, setup and the public booking page.
import { audit } from './audit.ts';
import { autoAssign } from './allocate.ts';
import { connectChannel, connectionOf, CONNECT, disconnectChannel, extraChannels } from './gateway.ts';
import { collegeList, courseList, forgetCatalog, knownCollege, knownCourse, offeredColleges, setOfferedColleges } from './catalog.ts';
import { config } from './config.ts';
import { hashPassword, newId, normEmail, normPhone, token } from './crypto.ts';
import { all, get, run, setSetting, setting, tx } from './db.ts';
import { channelHealth } from './gateway.ts';
import { on } from './http.ts';
import { clientIp, officeCidrs } from './net.ts';
import { rateLimit } from './policy.ts';
import { DAY, dayStart } from './routes-core.ts';
import { STAFF } from './seed.ts';
import { dropUser, publish } from './sse.ts';
import { addInteraction, createStudent, findByContact } from './students.ts';
import { HttpError, RANK, ROLES, type Role, type User } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const ADMINS: Role[] = ['manager'];

// ── Staff ────────────────────────────────────────────────────────────────────────────────────────────────────────
// A manager manages team leads and counsellors: adds them, edits their details, changes their role, resets a
// password, switches an account off. A manager also edits their own name, team and desk. Manager accounts are created
// where the server is installed, never in the app; a manager can switch another manager's account off (someone has
// left) and nothing else, and can never change their own role or switch themselves off.
const below = (actor: User, role: string) => RANK[role as Role] !== undefined && RANK[role as Role] < RANK[actor.role];
const tempPassword = () => `Edu-${token().replace(/[^A-Za-z0-9]/g, '').slice(0, 10)}`;
const courses = (v: unknown) => JSON.stringify((Array.isArray(v) ? v : String(v || '').split(',')).map((c) => str(c, 30)).filter(Boolean).slice(0, 12));

on('GET', '/api/staff', { roles: ADMINS }, (req) => {
  const today = dayStart();
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const rows = all<any>(
    `SELECT u.id,u.name,u.email,u.role,u.team,u.desk,u.courses,u.status,u.presence,u.created_at createdAt,
            (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) open,
            (SELECT first_at FROM attendance a WHERE a.user_id=u.id AND a.day=?) inAt,
            (SELECT last_at FROM attendance a WHERE a.user_id=u.id AND a.day=?) lastAt,
            (SELECT COUNT(*) FROM attendance a WHERE a.user_id=u.id AND a.day>=?) days
       FROM users u ORDER BY CASE u.role WHEN 'manager' THEN 1 WHEN 'lead' THEN 2 ELSE 3 END, u.name`, today, today, monthStart)
    .map((r) => ({ ...r, courses: JSON.parse(r.courses || '[]'), canEdit: below(req.user, r.role) || r.id === req.user.id, canManage: below(req.user, r.role) && !locked(r), canSwitchOff: peer(req.user, r) && !locked(r) && r.status !== 'off', sample: locked(r) }));
  // Working days so far this month, Monday to Saturday. A Sunday counts only when it is today and someone is in.
  const inToday = rows.some((r) => r.inAt);
  let workdays = 0;
  for (let d = monthStart; d <= today; d += DAY) if (new Date(d + 12 * 3_600_000).getDay() !== 0 || (d === today && inToday)) workdays++;
  return {
    rows, workdays, roles: ROLES.filter((r) => below(req.user, r)).reverse(),
    teams: [...new Set(rows.map((r) => r.team).filter(Boolean))].sort(), courses: courseList(),
  };
});

on('POST', '/api/staff', { roles: ADMINS }, (req) => {
  const b = req.body;
  const name = str(b.name, 60);
  const email = normEmail(str(b.email, 120));
  const role = str(b.role, 12);
  if (name.length < 2) throw new HttpError(400, 'name_required');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'bad_email');
  if (!below(req.user, role)) throw new HttpError(403, 'rank');
  if (get('SELECT 1 FROM users WHERE email=?', email)) throw new HttpError(409, 'email_in_use');
  const id = newId('u');
  const password = tempPassword();
  run('INSERT INTO users(id,name,email,role,team,desk,courses,pass_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    id, name, email, role, str(b.team, 30) || null, str(b.desk, 30) || null, courses(b.courses), hashPassword(password), Date.now());
  audit(req.ctx, 'staff.add', { type: 'user', id, name, detail: `${role}${str(b.team, 30) ? ` · ${str(b.team, 30)} team` : ''}` });
  publish('queue', {});
  return { id, password }; // shown once; only its hash is stored
});

// In the public demo the three sign-in accounts keep their role, password and status, so one reviewer cannot lock the
// next one out. Their name, team, desk and courses can still be edited.
const SAMPLE_LOGINS = new Set(['manager', 'lead', 'counsellor'].map((r) => `${r}@educrm.test`));
const locked = (u: { id: string; email: string }) => config.demo && SAMPLE_LOGINS.has(u.email) && STAFF.some((s) => s[0] === u.id);
/** Another manager's account: it can be switched off by a fellow manager, and that is all. */
const peer = (actor: User, u: { id: string; role: string }) => u.role === 'manager' && actor.role === 'manager' && u.id !== actor.id;
const DETAILS = ['name', 'team', 'desk', 'courses'];
/** The account a request is about. `details` is true when it only touches the name, team, desk or courses. */
const target = (req: { params: Record<string, string>; user: User; body?: any }, details: boolean, peerOff = false) => {
  const u = get<User>('SELECT * FROM users WHERE id=?', req.params.id);
  if (!u) throw new HttpError(404, 'not_found');
  const onlyOff = peerOff && peer(req.user, u) && Object.keys(req.body || {}).every((k) => k === 'status') && req.body?.status === 'off';
  const self = u.id === req.user.id;
  if (self ? !details : !below(req.user, u.role) && !onlyOff) throw new HttpError(403, self ? 'own_account' : 'rank');
  if (locked(u) && !details) throw new HttpError(409, 'demo_account');
  return u;
};

on('PATCH', '/api/staff/:id', { roles: ADMINS }, (req) => {
  const b = req.body || {};
  const u = target(req, Object.keys(b).every((k) => DETAILS.includes(k) || (k === 'role' && b.role === get<User>('SELECT role FROM users WHERE id=?', req.params.id)?.role)), true);
  const changed: string[] = [];
  const set = (col: string, value: string | null, label: string) => { if (value !== ((u as any)[col] ?? null)) { run(`UPDATE users SET ${col}=? WHERE id=?`, value, u.id); changed.push(label); } };
  // Refusals come before the first write, so a request that is turned away changes nothing.
  if (typeof b.role === 'string' && b.role !== u.role && !below(req.user, b.role)) throw new HttpError(403, 'rank');
  if (typeof b.name === 'string' && str(b.name, 60).length >= 2) set('name', str(b.name, 60), 'name');
  if (typeof b.team === 'string') set('team', str(b.team, 30) || null, 'team');
  if (typeof b.desk === 'string') set('desk', str(b.desk, 30) || null, 'desk');
  if (b.courses !== undefined) set('courses', courses(b.courses), 'courses');
  if (typeof b.role === 'string' && b.role !== u.role) {
    set('role', b.role, `role ${u.role} → ${b.role}`);
    run('DELETE FROM sessions WHERE user_id=?', u.id); // the new role starts from a fresh sign-in
    dropUser(u.id);
  }
  let released = 0;
  let password: string | undefined;
  if (b.status === 'off' && u.status !== 'off') {
    // Switching an account off ends its sessions at once and hands its open students back for reassignment.
    tx(() => {
      run("UPDATE users SET status='off', presence='away' WHERE id=?", u.id);
      run('DELETE FROM sessions WHERE user_id=?', u.id);
      released = Number(run("UPDATE students SET owner_id=NULL WHERE owner_id=? AND stage<>'Enrolled' AND lost_at IS NULL", u.id).changes);
      run('UPDATE alerts SET resolved_at=?, resolved_by=? WHERE user_id=? AND resolved_at IS NULL', Date.now(), req.user.id, u.id);
    });
    dropUser(u.id);
    changed.push(`deactivated${released ? ` · ${released} open students returned for reassignment` : ''}`);
  }
  if (b.status === 'active' && u.status !== 'active') {
    // An account that comes back starts on a new temporary password: whatever it had while it was off is not trusted.
    password = tempPassword();
    run("UPDATE users SET status='active', paused_at=NULL, presence='available', pass_hash=? WHERE id=?", hashPassword(password), u.id);
    changed.push('reactivated with a new temporary password');
  }
  if (changed.length) {
    audit(req.ctx, 'staff.change', { type: 'user', id: u.id, name: str(b.name, 60) || u.name, detail: changed.join(' · ') });
    publish('queue', {});
    publish('alert', {});
  }
  return { changed, released, password };
});

on('POST', '/api/staff/:id/password', { roles: ADMINS }, (req) => {
  const u = target(req, false);
  const password = tempPassword();
  run('UPDATE users SET pass_hash=? WHERE id=?', hashPassword(password), u.id);
  run('DELETE FROM sessions WHERE user_id=?', u.id);
  dropUser(u.id);
  audit(req.ctx, 'staff.password', { type: 'user', id: u.id, name: u.name, detail: 'Temporary password issued; sessions ended' });
  return { password };
});

// ── Setup: what is in place and what is still to do, read from the system's real state ───────────────────────────
// What each channel still needs before it carries live traffic. Web chat and walk-ins are built in and need nothing.
const NEEDS: Record<string, string> = {
  whatsapp: 'Paste the access token and phone number ID from Meta Business.',
  sms: 'Paste the account SID, auth token and sender from the SMS provider.',
  email: 'Paste the API key and the from address from the email provider.',
  call: 'Paste the account keys and the virtual number from the telephony provider.',
  video: "Set JITSI_URL to the office's own Jitsi server. Until then links open on the public Jitsi service.",
  chat: '', walkin: '',
};
on('GET', '/api/admin/setup', { roles: ADMINS }, (req) => {
  const n = (sql: string) => get<{ n: number }>(sql)!.n;
  const networks = officeCidrs().length;
  const devices = n("SELECT COUNT(*) n FROM devices WHERE status='active'");
  const staff = n("SELECT COUNT(*) n FROM users WHERE status<>'off'");
  const origin = `${req.node.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.node.headers.host || 'localhost'}`;
  const channels = channelHealth().map((c) => ({
    ...c, ready: c.channel === 'video' ? !!process.env.JITSI_URL : c.mode === 'live' || c.channel === 'chat' || c.channel === 'walkin',
    needs: c.custom ? `${c.provider} · webhook ${origin}/gateway/in/${c.channel}` : c.channel === 'video' && !process.env.JITSI_URL ? NEEDS.video : c.mode === 'live' ? '' : NEEDS[c.channel],
    connect: c.custom ? null : connectionOf(c.channel), webhook: CONNECT[c.channel] ? `${origin}/gateway/in/${c.channel}` : '',
  }));
  return {
    steps: [
      // `act` names what the Setup screen opens in place for that line, so nothing sends the manager to another page.
      { id: 'network', label: 'Office network set', done: networks > 0, detail: networks ? `${networks} network${networks === 1 ? '' : 's'} allowed` : 'No network yet', act: 'network' },
      { id: 'devices', label: 'Office devices registered', done: devices > 1, detail: `${devices} device${devices === 1 ? '' : 's'}`, act: 'device' },
      { id: 'staff', label: 'Staff accounts created', done: staff > 1, detail: `${staff} people`, act: 'person' },
      { id: 'passwords', label: 'Sample passwords replaced', done: !config.demo, detail: config.demo ? 'Demo mode: every sample account shares one password' : 'Demo mode is off', act: '' },
      { id: 'channels', label: 'Channels connected', done: channels.every((c) => c.ready), detail: `${channels.filter((c) => c.ready).length} of ${channels.length} ready`, act: 'channel' },
      { id: 'site', label: 'Website links shared', done: setting('site_linked', '') === '1', detail: 'Web chat and booking page', act: 'site' },
    ],
    channels, colleges: collegeList(), offered: offeredColleges(), courses: courseList().length,
    links: { chat: `${origin}/chat.html`, book: `${origin}/book.html` },
    siteLinked: setting('site_linked', '') === '1', canConfirm: true,
  };
});
// Colleges the office counsels for. Any role adds one by typing it on a form; here a manager adds them ahead of time,
// or takes one of those back. A college that is already on a student's record stays in the list.
on('POST', '/api/admin/colleges', { roles: ADMINS }, (req) => {
  const name = str(req.body.name, 60).replace(/\s+/g, ' ').trim();
  if (name.length < 2) throw new HttpError(400, 'name_required');
  const now = offeredColleges();
  const same = (c: string) => c.toLowerCase() === name.toLowerCase();
  if (req.body.remove) {
    if (!now.some(same)) throw new HttpError(404, 'not_found');
    setOfferedColleges(now.filter((c) => !same(c)));
  } else {
    if (collegeList().some(same)) throw new HttpError(409, 'college_exists');
    if (now.length >= 200) throw new HttpError(400, 'bad_limit');
    setOfferedColleges([...now, name]);
  }
  audit(req.ctx, 'settings.change', { detail: `College ${req.body.remove ? 'removed from' : 'added to'} the list: ${name}` });
  return { colleges: collegeList(), offered: offeredColleges() };
});
// Connecting a built-in channel: the manager pastes the provider's keys. They are sealed before they are stored, used
// only by the server, and the reply below carries no key. The access log records that it happened, not the values.
on('POST', '/api/admin/channels/connect', { roles: ADMINS }, (req) => {
  const channel = str(req.body.channel, 20);
  const label = channelHealth().find((c) => c.channel === channel)?.label || channel;
  if (req.body.disconnect) { disconnectChannel(channel); audit(req.ctx, 'settings.change', { detail: `Channel disconnected: ${label}` }); }
  else { connectChannel(channel, req.body.values || {}); audit(req.ctx, 'settings.change', { detail: `Channel connected: ${label} (${CONNECT[channel].provider})` }); }
  publish('queue', {});
  return { channel, connect: connectionOf(channel) };
});
// A channel the office adds later, such as Instagram or Telegram. It gets its own webhook address on the gateway and
// shows up wherever channels are listed. Built-in channels cannot be removed here.
on('POST', '/api/admin/channels', { roles: ADMINS }, (req) => {
  const now = extraChannels();
  if (req.body.remove) {
    const gone = now.find((c) => c.id === str(req.body.id, 40));
    if (!gone) throw new HttpError(404, 'not_found');
    setSetting('extra_channels', JSON.stringify(now.filter((c) => c !== gone)));
    audit(req.ctx, 'settings.change', { detail: `Channel removed: ${gone.label}` });
    publish('queue', {});
    return { removed: gone.id };
  }
  const label = str(req.body.label, 30).replace(/\s+/g, ' ');
  const provider = str(req.body.provider, 60);
  const id = `x-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)}`;
  if (label.length < 2 || id.length < 4) throw new HttpError(400, 'name_required');
  if (now.length >= 8) throw new HttpError(400, 'bad_limit');
  if (now.some((c) => c.id === id) || channelHealth().some((c) => c.label.toLowerCase() === label.toLowerCase())) throw new HttpError(409, 'channel_exists');
  setSetting('extra_channels', JSON.stringify([...now, { id, label, provider }]));
  audit(req.ctx, 'settings.change', { detail: `Channel added: ${label}${provider ? ` (${provider})` : ''}` });
  publish('queue', {}); // every open screen picks up the new channel's name
  return { id, label };
});
on('POST', '/api/admin/setup/site', { roles: ADMINS }, (req) => {
  setSetting('site_linked', req.body.done ? '1' : '0');
  audit(req.ctx, 'settings.change', { detail: `Website links ${req.body.done ? 'marked as shared' : 'marked as not shared'}` });
});

// ── Public booking page. Like the web chat, it faces the internet and can only add: it never reads a record. ─────
const SLOT = 30 * 60_000;
const KINDS = ['call', 'video', 'visit'];
const LABEL: Record<string, string> = { call: 'Call', video: 'Video session', visit: 'Campus visit' };
const counsellors = () => all<{ id: string; name: string; courses: string }>("SELECT id,name,courses FROM users WHERE role IN('counsellor','lead') AND status='active' ORDER BY role, name");
const busy = (from: number, to: number) => all<{ owner_id: string; start_at: number; minutes: number }>(
  "SELECT owner_id,start_at,minutes FROM appointments WHERE status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", to, from);
const freeAt = (userId: string, t: number, taken: ReturnType<typeof busy>) => !taken.some((a) => a.owner_id === userId && a.start_at < t + SLOT && a.start_at + a.minutes * 60_000 > t);

/** Open half-hour slots for the next six working days. Times only: no counsellor, no other visitor. */
function openSlots() {
  const people = counsellors();
  const start = dayStart();
  const taken = busy(start, start + 9 * DAY);
  const days: { day: number; slots: number[] }[] = [];
  for (let d = start; days.length < 6 && d < start + 9 * DAY; d += DAY) {
    if (new Date(d + 12 * 3_600_000).getDay() === 0) continue; // Sunday
    const slots: number[] = [];
    for (let t = d + 10 * 3_600_000; t < d + 17 * 3_600_000; t += SLOT) {
      if (t < Date.now() + 2 * 3_600_000) continue; // at least two hours' notice
      if (people.some((p) => freeAt(p.id, t, taken))) slots.push(t);
    }
    if (slots.length) days.push({ day: d, slots });
  }
  return days;
}

on('GET', '/public/book/options', { gate: 'public' }, (req) => {
  rateLimit(`bookopt:${clientIp(req.node)}`, 60, 10 * 60_000);
  return { courses: courseList(), colleges: collegeList(), days: openSlots() };
});

on('POST', '/public/book', { gate: 'public' }, (req) => {
  rateLimit(`book:${clientIp(req.node)}`, 6, 10 * 60_000);
  const b = req.body;
  const name = str(b.name, 60);
  const phone = normPhone(str(b.phone, 20));
  const kind = KINDS.includes(b.kind) ? b.kind : 'call';
  const startAt = Number(b.startAt);
  if (name.length < 2 || phone.length !== 10) throw new HttpError(400, 'bad_form');
  if (!b.consent) throw new HttpError(400, 'consent_required');
  if (!openSlots().some((d) => d.slots.includes(startAt))) throw new HttpError(409, 'slot_taken');
  const course = knownCourse(str(b.course, 40)) || undefined;
  const when = new Date(startAt).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  return tx(() => {
    let s = findByContact(phone);
    const created = !s;
    if (!s) {
      s = createStudent({ name, phone, email: str(b.email, 120) || undefined, course, college: knownCollege(str(b.college, 60)) || undefined, source: 'Booking page', consentChannels: ['call', 'whatsapp', 'sms', ...(kind === 'video' ? ['video'] : [])] });
      forgetCatalog();
    }
    // The student's own counsellor if they have one and are free; otherwise the first free counsellor who handles the course.
    const taken = busy(startAt, startAt + SLOT);
    const people = counsellors();
    const free = people.filter((p) => freeAt(p.id, startAt, taken));
    const to = free.find((p) => p.id === s!.owner_id) || free.find((p) => !!course && (JSON.parse(p.courses || '[]') as string[]).some((c) => course.startsWith(c))) || free[0];
    if (!to) throw new HttpError(409, 'slot_taken');
    if (!s.owner_id) {
      run('UPDATE students SET owner_id=? WHERE id=?', to.id, s.id);
      addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Auto-assigned to ${to.name}`, quiet: true });
    }
    run('INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status,place) VALUES(?,?,?,?,?,?,?,?)',
      newId('apt'), s.id, to.id, kind, startAt, 30, 'booked', kind === 'visit' ? 'Admissions block, reception' : null);
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${LABEL[kind]} booked for ${when} on the booking page` });
    if (created) run('UPDATE students SET next_step=?, next_due_at=? WHERE id=?', `${LABEL[kind]} booked on the website`, startAt, s.id);
    audit({ ip: clientIp(req.node), office: false, device: null, user: null }, 'booking.create', { type: 'student', id: s.id, name: s.name, detail: `${LABEL[kind]} · ${when}`, actor: 'Booking page' });
    publish('queue', {});
    return { ok: true, kind, startAt };
  });
});
