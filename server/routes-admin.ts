// People, setup and the public booking page.
import { audit } from './audit.ts';
import { autoAssign } from './allocate.ts';
import { connectChannel, connectionOf, CONNECT, disconnectChannel, extraChannels } from './gateway.ts';
import { collegeList, courseList, forgetCatalog, knownCollege, knownCourse, offeredColleges, setOfferedColleges } from './catalog.ts';
import { config } from './config.ts';
import { blind, hashPasswordAsync, newId, normEmail, normPhone, sha256, token } from './crypto.ts';
import { all, get, run, setSetting, setting, tx } from './db.ts';
import { channelHealth } from './gateway.ts';
import { on } from './http.ts';
import { clientIp, clientKey, officeCidrs } from './net.ts';
import { once } from './once.ts';
import { rateLimit, resumeUser } from './policy.ts';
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
const courses = (v: unknown) => JSON.stringify((Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map((c) => str(c, 30)).filter(Boolean).slice(0, 12));

on('GET', '/api/staff', { roles: ADMINS }, (req) => {
  const today = dayStart();
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const rows = all<any>(
    `SELECT u.id,u.name,u.email,u.role,u.team,u.desk,u.courses,u.status,u.presence,u.created_at createdAt,
            CASE WHEN u.status='paused' THEN u.paused_at END pausedAt,
            (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) open,
            (SELECT first_at FROM attendance a WHERE a.user_id=u.id AND a.day=?) inAt,
            (SELECT last_at FROM attendance a WHERE a.user_id=u.id AND a.day=?) lastAt,
            (SELECT COUNT(*) FROM attendance a WHERE a.user_id=u.id AND a.day>=?) days
       FROM users u ORDER BY CASE u.role WHEN 'manager' THEN 1 WHEN 'lead' THEN 2 ELSE 3 END, u.name`, today, today, monthStart)
    // A paused account cannot be working, whatever it last set, so it is never listed as available. `canResume` says
    // this reader may let it back in with POST /api/staff/:id/resume.
    .map((r) => ({ ...r, presence: r.status === 'active' ? r.presence : 'away', courses: JSON.parse(r.courses || '[]'), canEdit: below(req.user, r.role) || r.id === req.user.id, canManage: below(req.user, r.role) && !locked(r), canSwitchOff: peer(req.user, r) && !locked(r) && r.status !== 'off', canResume: mayResume(req.user, r), sample: locked(r) }));
  // Working days so far this month, Monday to Saturday. A Sunday counts only when it is today and someone is in.
  const inToday = rows.some((r) => r.inAt);
  let workdays = 0;
  for (let d = monthStart; d <= today; d += DAY) if (new Date(d + 12 * 3_600_000).getDay() !== 0 || (d === today && inToday)) workdays++;
  return {
    rows, workdays, roles: ROLES.filter((r) => below(req.user, r)).reverse(),
    teams: [...new Set(rows.map((r) => r.team).filter(Boolean))].sort(), courses: courseList(),
  };
});

// A write that carries a `once` key is carried out a single time (see once.ts). Throughout this file the key is joined
// with what the write is about, so a browser that reuses one key for two different things still gets both done.
// A password is hashed off the main thread, so nobody else waits for it, and before the transaction opens. What was
// checked before the hash is looked at again after it, because other requests are served in between.
on('POST', '/api/staff', { roles: ADMINS }, (req) => once(req.user.id, `POST /api/staff ${normEmail(str(req.body.email, 120))}`, req.body.once, async () => {
  const b = req.body;
  const name = str(b.name, 60);
  const email = normEmail(str(b.email, 120));
  const role = str(b.role, 12);
  if (name.length < 2) throw new HttpError(400, 'name_required');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'bad_email');
  if (!below(req.user, role)) throw new HttpError(403, 'rank');
  const free = () => { if (get('SELECT 1 FROM users WHERE email=?', email)) throw new HttpError(409, 'email_in_use'); };
  free();
  const id = newId('u');
  const password = tempPassword();
  const hash = await hashPasswordAsync(password);
  free();
  tx(() => {
    run('INSERT INTO users(id,name,email,role,team,desk,courses,pass_hash,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      id, name, email, role, str(b.team, 30) || null, str(b.desk, 30) || null, courses(b.courses), hash, Date.now());
    audit(req.ctx, 'staff.add', { type: 'user', id, name, detail: `${role}${str(b.team, 30) ? ` · ${str(b.team, 30)} team` : ''}` });
  });
  publish('queue', {});
  return { id, password }; // shown once; only its hash is stored
}));

// In the public demo the three sign-in accounts keep their role, password and status, so one reviewer cannot lock the
// next one out. Their name, team, desk and courses can still be edited.
const SAMPLE_LOGINS = new Set(['manager', 'lead', 'counsellor'].map((r) => `${r}@educrm.test`));
const locked = (u: { id: string; email: string }) => config.demo && SAMPLE_LOGINS.has(u.email) && STAFF.some((s) => s[0] === u.id);
/** Another manager's account: it can be switched off by a fellow manager, and that is all. */
const peer = (actor: User, u: { id: string; role: string }) => u.role === 'manager' && actor.role === 'manager' && u.id !== actor.id;
/** Who may let a paused account back in: a manager, or a team lead for a counsellor or lead of their own team. Never the account itself. */
const mayResume = (actor: User, u: { id: string; role: string; team: string | null; status: string }) => u.status === 'paused' && u.id !== actor.id
  && (actor.role === 'manager' || (actor.role === 'lead' && !!actor.team && u.team === actor.team && RANK[u.role as Role] <= RANK.lead));
const DETAILS = ['name', 'team', 'desk', 'courses'];
/** The account a request is about. `details` is true when it only touches the name, team, desk or courses. */
const target = (req: { params: Record<string, string>; user: User; body?: any }, details: boolean, peerOff = false) => {
  const u = get<User>('SELECT * FROM users WHERE id=?', req.params.id);
  if (!u) throw new HttpError(404, 'not_found');
  const onlyOff = peerOff && peer(req.user, u) && Object.keys(req.body || {}).every((k) => k === 'status' || k === 'once') && req.body?.status === 'off';
  const self = u.id === req.user.id;
  if (self ? !details : !below(req.user, u.role) && !onlyOff) throw new HttpError(403, self ? 'own_account' : 'rank');
  if (locked(u) && !details) throw new HttpError(409, 'demo_account');
  return u;
};

// Each of these is one commit: either every part of the change and its log row are stored, or none is.
on('PATCH', '/api/staff/:id', { roles: ADMINS }, (req) => once(req.user.id, `PATCH /api/staff/${req.params.id} ${sha256(JSON.stringify(req.body))}`, req.body.once, async () => {
  const b = req.body || {};
  const asked = () => target(req, Object.keys(b).every((k) => k === 'once' || DETAILS.includes(k) || (k === 'role' && b.role === get<User>('SELECT role FROM users WHERE id=?', req.params.id)?.role)), true);
  let u = asked();
  const fresh = b.status === 'active' && u.status !== 'active' ? tempPassword() : '';
  const hash = fresh && (await hashPasswordAsync(fresh));
  if (fresh) u = asked();
  const changed: string[] = [];
  const set = (col: string, value: string | null, label: string) => { if (value !== ((u as any)[col] ?? null)) { run(`UPDATE users SET ${col}=? WHERE id=?`, value, u.id); changed.push(label); } };
  // Refusals come before the first write, so a request that is turned away changes nothing.
  if (typeof b.role === 'string' && b.role !== u.role && !below(req.user, b.role)) throw new HttpError(403, 'rank');
  let released = 0;
  let password: string | undefined;
  let signedOut = false;
  tx(() => {
    if (typeof b.name === 'string' && str(b.name, 60).length >= 2) set('name', str(b.name, 60), 'name');
    if (typeof b.team === 'string') set('team', str(b.team, 30) || null, 'team');
    if (typeof b.desk === 'string') set('desk', str(b.desk, 30) || null, 'desk');
    if (Array.isArray(b.courses) || typeof b.courses === 'string') set('courses', courses(b.courses), 'courses');
    if (typeof b.role === 'string' && b.role !== u.role) {
      set('role', b.role, `role ${u.role} → ${b.role}`);
      run('DELETE FROM sessions WHERE user_id=?', u.id); // the new role starts from a fresh sign-in
      signedOut = true;
    }
    if (b.status === 'off' && u.status !== 'off') {
      // Switching an account off ends its sessions at once and hands its open students back for reassignment.
      run("UPDATE users SET status='off', presence='away' WHERE id=?", u.id);
      run('DELETE FROM sessions WHERE user_id=?', u.id);
      released = Number(run("UPDATE students SET owner_id=NULL WHERE owner_id=? AND stage<>'Enrolled' AND lost_at IS NULL", u.id).changes);
      run('UPDATE alerts SET resolved_at=?, resolved_by=? WHERE user_id=? AND resolved_at IS NULL', Date.now(), req.user.id, u.id);
      signedOut = true;
      changed.push(`deactivated${released ? ` · ${released} open students returned for reassignment` : ''}`);
    }
    if (fresh && u.status !== 'active') {
      // An account that comes back starts on a new temporary password: whatever it had while it was off is not trusted.
      password = fresh;
      run("UPDATE users SET status='active', paused_at=NULL, presence='available', pass_hash=? WHERE id=?", hash, u.id);
      changed.push('reactivated with a new temporary password');
    }
    if (changed.length) audit(req.ctx, 'staff.change', { type: 'user', id: u.id, name: str(b.name, 60) || u.name, detail: changed.join(' · ') });
  });
  if (signedOut) dropUser(u.id);
  if (changed.length) {
    publish('queue', {});
    publish('alert', {});
  }
  return { changed, released, password };
}));

on('POST', '/api/staff/:id/password', { roles: ADMINS }, (req) => once(req.user.id, `POST /api/staff/${req.params.id}/password`, req.body.once, async () => {
  target(req, false);
  const password = tempPassword();
  const hash = await hashPasswordAsync(password);
  const u = target(req, false);
  tx(() => {
    run('UPDATE users SET pass_hash=? WHERE id=?', hash, u.id);
    run('DELETE FROM sessions WHERE user_id=?', u.id);
    audit(req.ctx, 'staff.password', { type: 'user', id: u.id, name: u.name, detail: 'Temporary password issued; sessions ended' });
  });
  dropUser(u.id);
  return { password };
}));

// A paused account is let back in as it was: same password, same students. Pausing is the system's doing (too many
// records opened in a short time), so the way back is a decision by the person's team lead or a manager, and it is
// logged. Asking again for an account that is not paused changes nothing and says how the account stands.
on('POST', '/api/staff/:id/resume', { roles: ['lead', 'manager'] }, (req) => {
  const u = get<User>('SELECT * FROM users WHERE id=?', req.params.id);
  // A team lead acts on their own team. An account outside it does not exist as far as they are concerned.
  if (!u || (req.user.role === 'lead' && (!req.user.team || u.team !== req.user.team))) throw new HttpError(404, 'not_found');
  if (u.status !== 'paused') return { ok: true, status: u.status, resumed: false };
  if (!mayResume(req.user, u)) throw new HttpError(403, 'rank');
  tx(() => {
    resumeUser(u.id);
    run('UPDATE alerts SET resolved_at=?, resolved_by=? WHERE user_id=? AND resolved_at IS NULL', Date.now(), req.user.id, u.id);
    audit(req.ctx, 'staff.change', { type: 'user', id: u.id, name: u.name, detail: 'Account resumed after a pause · password unchanged' });
  });
  publish('queue', {});
  publish('alert', {});
  return { ok: true, status: 'active', resumed: true };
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
  // Taking away one that is already gone, as a second click does, leaves the list as it is and is not an error.
  if (req.body.remove && !now.some(same)) return { colleges: collegeList(), offered: now };
  return once(req.user.id, `POST /api/admin/colleges ${req.body.remove ? 'remove' : 'add'} ${name.toLowerCase()}`, req.body.once, () => {
    if (!req.body.remove && collegeList().some(same)) throw new HttpError(409, 'college_exists');
    if (!req.body.remove && now.length >= 200) throw new HttpError(400, 'bad_limit');
    tx(() => {
      setOfferedColleges(req.body.remove ? now.filter((c) => !same(c)) : [...now, name]);
      audit(req.ctx, 'settings.change', { detail: `College ${req.body.remove ? 'removed from' : 'added to'} the list: ${name}` });
    });
    return { colleges: collegeList(), offered: offeredColleges() };
  });
});
// Connecting a built-in channel: the manager pastes the provider's keys. They are sealed before they are stored, used
// only by the server, and the reply below carries no key. The access log records that it happened, not the values.
on('POST', '/api/admin/channels/connect', { roles: ADMINS }, (req) => {
  const channel = str(req.body.channel, 20);
  // Only a channel that has keys to paste. The name is looked up as the map's own entry, so a word such as "constructor" is refused like any other unknown name.
  if (!Object.hasOwn(CONNECT, channel)) throw new HttpError(400, 'cannot_connect_channel');
  const label = channelHealth().find((c) => c.channel === channel)?.label || channel;
  tx(() => {
    if (req.body.disconnect) { disconnectChannel(channel); audit(req.ctx, 'settings.change', { detail: `Channel disconnected: ${label}` }); }
    else { connectChannel(channel, req.body.values || {}); audit(req.ctx, 'settings.change', { detail: `Channel connected: ${label} (${CONNECT[channel].provider})` }); }
  });
  publish('queue', {});
  return { channel, connect: connectionOf(channel) };
});
// A channel the office adds later, such as Instagram or Telegram. It gets its own webhook address on the gateway and
// shows up wherever channels are listed. Built-in channels cannot be removed here.
on('POST', '/api/admin/channels', { roles: ADMINS }, (req) => {
  const now = extraChannels();
  if (req.body.remove) {
    const id = str(req.body.id, 40);
    const gone = now.find((c) => c.id === id);
    // Already removed, as on a second click: the answer is the same and nothing is written.
    if (!gone) return { removed: id };
    tx(() => {
      setSetting('extra_channels', JSON.stringify(now.filter((c) => c !== gone)));
      audit(req.ctx, 'settings.change', { detail: `Channel removed: ${gone.label}` });
    });
    publish('queue', {});
    return { removed: gone.id };
  }
  const label = str(req.body.label, 30).replace(/\s+/g, ' ');
  const provider = str(req.body.provider, 60);
  const id = `x-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24)}`;
  if (label.length < 2 || id.length < 4) throw new HttpError(400, 'name_required');
  if (now.length >= 8) throw new HttpError(400, 'bad_limit');
  return once(req.user.id, `POST /api/admin/channels ${id}`, req.body.once, () => {
    if (now.some((c) => c.id === id) || channelHealth().some((c) => c.label.toLowerCase() === label.toLowerCase())) throw new HttpError(409, 'channel_exists');
    tx(() => {
      setSetting('extra_channels', JSON.stringify([...now, { id, label, provider }]));
      audit(req.ctx, 'settings.change', { detail: `Channel added: ${label}${provider ? ` (${provider})` : ''}` });
    });
    publish('queue', {}); // every open screen picks up the new channel's name
    return { id, label };
  });
});
on('POST', '/api/admin/setup/site', { roles: ADMINS }, (req) => {
  tx(() => {
    setSetting('site_linked', req.body.done ? '1' : '0');
    audit(req.ctx, 'settings.change', { detail: `Website links ${req.body.done ? 'marked as shared' : 'marked as not shared'}` });
  });
});

// ── Public booking page. Like the web chat, it faces the internet and can only add: it never reads a record. ─────
const SLOT = 30 * 60_000;
const NOTICE = 2 * 3_600_000; // a session is offered only if it is at least two hours away
const OPENS = 10; // sessions run from 10:00 to 17:00 by the office's own clock,
const CLOSES = 17; // Monday to Saturday
const KINDS = ['call', 'video', 'visit'];
const LABEL: Record<string, string> = { call: 'Call', video: 'Video session', visit: 'Campus visit' };
const counsellors = () => all<{ id: string; name: string; courses: string }>("SELECT id,name,courses FROM users WHERE role IN('counsellor','lead') AND status='active' ORDER BY role, name");
const busy = (from: number, to: number) => all<{ owner_id: string; start_at: number; minutes: number }>(
  "SELECT owner_id,start_at,minutes FROM appointments WHERE status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", to, from);
const freeAt = (userId: string, t: number, taken: ReturnType<typeof busy>) => !taken.some((a) => a.owner_id === userId && a.start_at < t + SLOT && a.start_at + a.minutes * 60_000 > t);

// The office's calendar and clock decide which days and hours are offered, wherever the server runs and wherever the
// visitor is. Both are read through the office's time zone by name, never through this machine's or the browser's.
const officeClock = new Intl.DateTimeFormat('en-US', { timeZone: config.zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
/** What the office's clock and calendar show at an instant, written as if that reading were UTC. */
function officeReading(t: number) {
  const p: Record<string, number> = {};
  for (const part of officeClock.formatToParts(t)) p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}
/** The instant at which the office's clock shows this date and hour. The second round settles it on a day the clocks change. */
function officeTime(year: number, month: number, day: number, hour = 0) {
  const shown = Date.UTC(year, month - 1, day, hour);
  let t = shown;
  for (let i = 0; i < 2; i++) t -= officeReading(t) - shown;
  return t;
}

/** Every half-hour the office keeps on its coming working days, taken or not. `day` is the instant that day starts at the office. */
function officeHours(now: number) {
  const today = new Date(officeReading(now)); // read with the UTC getters below: the office's date
  const days: { day: number; slots: number[] }[] = [];
  for (let i = 0; i < 9; i++) {
    // The calendar date i days on. Date.UTC carries a day number past the end of a month into the next one.
    const date = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    if (date.getUTCDay() === 0) continue; // Sunday
    const [y, m, d] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    const slots: number[] = [];
    for (let t = officeTime(y, m, d, OPENS), closes = officeTime(y, m, d, CLOSES); t < closes; t += SLOT) slots.push(t);
    days.push({ day: officeTime(y, m, d), slots });
  }
  return days;
}
/** The slots still open on the next six working days that have any. Times only: no counsellor, no other visitor. */
function openSlots(now = Date.now(), kept = officeHours(now)) {
  const people = counsellors();
  const taken = busy(now, now + 10 * DAY);
  // Left out: a time already gone or too soon to promise, and one at which nobody is free.
  return kept.map(({ day, slots }) => ({ day, slots: slots.filter((t) => t >= now + NOTICE && people.some((p) => freeAt(p.id, t, taken))) }))
    .filter((d) => d.slots.length).slice(0, 6);
}

// `zone` names the office's time zone, so the page can show every day and time as the office reads them.
// The public demo is shown to a roomful of people on one address, so there, and only there, an address may do more.
on('GET', '/public/book/options', { gate: 'public' }, (req) => {
  rateLimit(`bookopt:${clientKey(clientIp(req.node))}`, config.demo ? 600 : 60, 10 * 60_000);
  return { courses: courseList(), colleges: collegeList(), days: openSlots(), zone: config.zone };
});

/** A whole number sent as a number or as digits. Anything else, an object or a word, is not a number. */
const whole = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,16}$/.test(v) ? Number(v) : NaN);

on('POST', '/public/book', { gate: 'public' }, (req) => {
  const b = req.body;
  const name = str(b.name, 60);
  const given = str(b.phone, 20);
  const phone = normPhone(given);
  const kind = KINDS.includes(b.kind) ? b.kind : 'call';
  const startAt = whole(b.startAt);
  if (name.length < 2 || !given) throw new HttpError(400, 'bad_form');
  if (phone.length !== 10) throw new HttpError(400, 'bad_phone');
  if (!b.consent) throw new HttpError(400, 'consent_required');
  if (!Number.isSafeInteger(startAt)) throw new HttpError(400, 'bad_time');
  // Counted once the form is in order, so a mistyped number does not use up a booking.
  rateLimit(`book:${clientKey(clientIp(req.node))}`, config.demo ? 60 : 6, 10 * 60_000);
  return once(clientIp(req.node), `POST /public/book ${blind(phone)} ${startAt}`, b.once, () => tx(() => {
    let s = findByContact(phone);
    const now = Date.now();
    const kept = officeHours(now);
    // The same person asking for the same time again (a second click, a second tab, a retry after a lost answer) has
    // that session already. They get it back as it stands; nothing is added to the record and no one else is booked.
    // Only a time this page hands out is looked up, one of the office's half-hours that is still ahead. For any other
    // time (one gone by, or a quarter past, where only staff book) the answer is the same whether or not that number
    // has a session then, so the page cannot be used to ask about someone's sessions.
    const offered = startAt > now && kept.some((d) => d.slots.includes(startAt));
    const had = s && offered && get<{ kind: string }>("SELECT kind FROM appointments WHERE student_id=? AND start_at=? AND status<>'cancelled' ORDER BY rowid LIMIT 1", s.id, startAt);
    if (had) return { ok: true, kind: had.kind, startAt };
    if (!openSlots(now, kept).some((d) => d.slots.includes(startAt))) throw new HttpError(409, 'slot_taken');
    const course = knownCourse(str(b.course, 40)) || undefined;
    const when = new Date(startAt).toLocaleString('en-IN', { timeZone: config.zone, weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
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
  }));
});
