// Pipeline, calendar, team view, access log, security settings, the channel gateway and the public website chat.
import { audit, verifyChain } from './audit.ts';
import { assign, assignable, assignWaiting, suggest } from './allocate.ts';
import { config } from './config.ts';
import { newId, redactDeep, sameSecret, sha256, token, unseal } from './crypto.ts';
import { all, get, run, setSetting, setting } from './db.ts';
import { adapterFor, channelHealth, cred, receive } from './gateway.ts';
import { on, STREAM, type Req } from './http.ts';
import { LIMIT_BOUNDS, LIMIT_KEYS, limits, setLimit, type LimitKey } from './limits.ts';
import { clientIp, forgetCidrs, inCidr, networkOf, officeCidrs, tooWide, validCidr } from './net.ts';
import { forgetDeviceKey } from './perimeter.ts';
import { openAlerts, rateLimit, resumeUser } from './policy.ts';
import { auditOnce, DAY, dayStart, load } from './routes-core.ts';
import { dropDevice, publish, subscribeStaff, subscribeVisitor } from './sse.ts';
import { autoAssign } from './allocate.ts';
import { verifyWholeChain, type ChainStatus } from './audit.ts';
import { addInteraction, canSee, createStudent, findByContact, findStudent, row, scope } from './students.ts';
import { CHANNELS, HttpError, RANK, STAGES, type Channel, type Student, type User } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const LEADS = ['lead', 'manager'] as const;
const ADMINS = ['manager'] as const;

// ── Pipeline ─────────────────────────────────────────────────────────────────────────────────────────────────────
on('GET', '/api/pipeline', (req) => {
  const sc = req.query.get('mine') === '1' ? { sql: 's.owner_id=?', params: [req.user.id] } : scope(req.user);
  const lanes = STAGES.map((stage) => {
    const total = get<{ n: number }>(`SELECT COUNT(*) n FROM students s WHERE ${sc.sql} AND s.stage=? AND s.lost_at IS NULL`, ...sc.params, stage)!.n;
    const rows = all<Student>(
      `SELECT s.*, o.name owner_name FROM students s LEFT JOIN users o ON o.id=s.owner_id WHERE ${sc.sql} AND s.stage=? AND s.lost_at IS NULL
        ORDER BY (s.waiting_since IS NULL), (s.next_due_at IS NULL), s.next_due_at, s.last_contact_at DESC LIMIT 12`, ...sc.params, stage);
    return { stage, total, rows: rows.map(row) };
  });
  auditOnce(req.ctx, 'pipeline.view', 'pipeline', { detail: `${lanes.reduce((n, l) => n + l.rows.length, 0)} cards` });
  return { lanes };
});

// ── Calendar ─────────────────────────────────────────────────────────────────────────────────────────────────────
on('GET', '/api/calendar', (req) => {
  const from = Number(req.query.get('from')) || dayStart();
  const to = Math.min(Number(req.query.get('to')) || from + 7 * DAY, from + 42 * DAY);
  const rows = all<any>(
    `SELECT a.id,a.kind,a.start_at startAt,a.minutes,a.status,a.place,a.room_url roomUrl,a.student_id studentId,s.name,s.course
       FROM appointments a JOIN students s ON s.id=a.student_id
      WHERE a.owner_id=? AND a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' AND ${scope(req.user).sql} ORDER BY a.start_at`,
    req.user.id, from, to, ...scope(req.user).params); // a student who has since moved to someone else is no longer named here
  auditOnce(req.ctx, 'calendar.view', String(from), { detail: `${rows.length} sessions` });
  return { rows };
});

const KIND: Record<string, string> = { call: 'Call', video: 'Video session', visit: 'Campus visit' };
const when = (t: number) => new Date(t).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

on('POST', '/api/appointments', (req) => {
  req.params.id = str(req.body.studentId, 40);
  const s = load(req);
  const kind = ['call', 'video', 'visit'].includes(req.body.kind) ? req.body.kind : 'call';
  const startAt = Number(req.body.startAt);
  const minutes = [15, 30, 45, 60].includes(Number(req.body.minutes)) ? Number(req.body.minutes) : 30;
  if (!startAt || startAt < Date.now() - DAY) throw new HttpError(400, 'bad_time');
  const owner = s.owner_id || req.user.id;
  const clash = get("SELECT 1 FROM appointments WHERE owner_id=? AND status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", owner, startAt + minutes * 60_000, startAt);
  if (clash) throw new HttpError(409, 'slot_taken');
  const id = newId('apt');
  run('INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status,place) VALUES(?,?,?,?,?,?,?,?)',
    id, s.id, owner, kind, startAt, minutes, req.body.tentative ? 'tentative' : 'booked', str(req.body.place, 80) || null);
  addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[kind]} booked for ${when(startAt)}`, actorId: req.user.id });
  audit(req.ctx, 'appointment.book', { type: 'student', id: s.id, name: s.name, detail: `${KIND[kind]} · ${when(startAt)}` });
  publish('queue', {});
  return { id };
});

on('PATCH', '/api/appointments/:id', (req) => {
  const a = get<any>('SELECT * FROM appointments WHERE id=?', req.params.id);
  const s = a && findStudent(a.student_id);
  if (!a || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  const status = ['booked', 'tentative', 'done', 'cancelled'].includes(req.body.status) ? req.body.status : a.status;
  const startAt = Number(req.body.startAt) || a.start_at;
  run('UPDATE appointments SET status=?, start_at=? WHERE id=?', status, startAt, a.id);
  if (startAt !== a.start_at) addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[a.kind]} moved to ${when(startAt)}`, actorId: req.user.id });
  if (status === 'cancelled' && a.status !== 'cancelled') addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[a.kind]} cancelled`, actorId: req.user.id });
  if (status === 'cancelled' && a.status !== 'cancelled') audit(req.ctx, 'appointment.cancel', { type: 'student', id: s.id, name: s.name, detail: `${KIND[a.kind]} · ${when(a.start_at)}` });
  else if (startAt !== a.start_at || status !== a.status) {
    audit(req.ctx, 'appointment.change', { type: 'student', id: s.id, name: s.name, detail: startAt !== a.start_at ? `${KIND[a.kind]} moved to ${when(startAt)}` : `${KIND[a.kind]} marked ${status}` });
  }
  publish('queue', {});
});

// ── Team: workload, allocation, channel health ───────────────────────────────────────────────────────────────────
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

on('GET', '/api/team', { roles: [...LEADS] }, (req) => {
  const u = req.user;
  const people = all<User>(`SELECT * FROM users WHERE role IN('counsellor','lead') AND status<>'off' ${u.role === 'lead' ? 'AND team=?' : ''} ORDER BY role DESC, name`, ...(u.role === 'lead' ? [u.team || ''] : []));
  const now = Date.now();
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const replies = all<{ owner_id: string; ms: number }>('SELECT owner_id, first_out_at-created_at ms FROM students WHERE first_out_at IS NOT NULL AND created_at>?', now - 45 * DAY);
  const paid = new Map(all<{ owner_id: string; n: number }>(
    'SELECT s.owner_id, SUM(p.amount) n FROM payments p JOIN students s ON s.id=p.student_id WHERE p.voided_at IS NULL AND p.at>=? GROUP BY s.owner_id', monthStart).map((r) => [r.owner_id, r.n]));
  const counsellors = people.map((p) => {
    const c = get<any>(
      `SELECT SUM(stage<>'Enrolled' AND lost_at IS NULL) open, SUM(waiting_since IS NOT NULL AND lost_at IS NULL) waiting, MIN(CASE WHEN lost_at IS NULL THEN waiting_since END) oldest,
              SUM(waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled' AND lost_at IS NULL) overdue, SUM(enrolled_at>=?) enrolled
         FROM students WHERE owner_id=?`, dayStart(), monthStart, p.id)!;
    return {
      id: p.id, name: p.name, role: p.role, status: p.status, presence: p.presence,
      open: c.open || 0, waiting: c.waiting || 0, oldestWaitMs: c.oldest ? now - c.oldest : null, overdue: c.overdue || 0,
      firstReplyMs: median(replies.filter((r) => r.owner_id === p.id).map((r) => r.ms)), enrolled: c.enrolled || 0, fees: paid.get(p.id) || 0,
    };
  });
  const ids = new Set(people.map((p) => p.id));
  const inTeam = `owner_id IN (${[...ids].map(() => '?').join(',') || "''"})`;
  const unassigned = all<Student>('SELECT * FROM students WHERE owner_id IS NULL AND lost_at IS NULL ORDER BY created_at LIMIT 20').map((s) => {
    const to = suggest(s.course, u.role === 'lead' ? u.team : null);
    return { ...row(s), suggest: to ? { id: to.id, name: to.name, open: to.load } : null };
  });
  const waiting = all<{ owner_id: string; waiting_since: number }>('SELECT owner_id, waiting_since FROM students WHERE waiting_since IS NOT NULL AND lost_at IS NULL').filter((w) => ids.has(w.owner_id));
  // Money: what came in this month, and what is still to come from students who hold an offer.
  const due = get<{ n: number }>(
    `SELECT SUM(MAX(0, s.fee_quoted - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.student_id=s.id AND p.voided_at IS NULL), 0))) n
       FROM students s WHERE s.stage='Offer' AND s.lost_at IS NULL AND s.fee_quoted IS NOT NULL AND s.${inTeam}`, ...ids)!.n || 0;
  const lost = all<{ reason: string; n: number }>(`SELECT lost_reason reason, COUNT(*) n FROM students WHERE lost_at>=? AND ${inTeam} GROUP BY lost_reason ORDER BY n DESC`, monthStart, ...ids);
  auditOnce(req.ctx, 'team.view', 'team');
  return {
    figures: {
      waiting: waiting.length, waitingOverHour: waiting.filter((w) => now - w.waiting_since > 3_600_000).length,
      firstReplyMs: median(replies.filter((r) => ids.has(r.owner_id)).map((r) => r.ms)), firstReplyTargetMs: 15 * 60_000,
      unassigned: unassigned.length, oldestUnassignedMs: unassigned[0] ? now - unassigned[0].createdAt : null,
      enrolled: counsellors.reduce((n, c) => n + c.enrolled, 0),
      fees: counsellors.reduce((n, c) => n + c.fees, 0), feesDue: due,
      lost: lost.reduce((n, l) => n + l.n, 0), lostTop: lost[0]?.reason || null,
    },
    counsellors, unassigned, channels: channelHealth(), autoAssign: setting('auto_assign', '1') === '1', canToggleAuto: RANK[u.role] >= RANK.manager,
    alerts: openAlerts(u),
  };
});

on('POST', '/api/assign', { roles: [...LEADS] }, (req) => {
  const targets = req.body.all ? all<Student>('SELECT * FROM students WHERE owner_id IS NULL AND lost_at IS NULL ORDER BY created_at LIMIT 50') : [findStudent(str(req.body.studentId, 40))].filter(Boolean) as Student[];
  if (!targets.length) throw new HttpError(404, 'not_found');
  // A named person must be someone this lead or manager may assign to; with no name the allocator picks.
  const named = req.body.userId ? (assignable(req.user) || []).find((p) => p.id === str(req.body.userId, 40)) : null;
  if (req.body.userId && !named) throw new HttpError(400, 'bad_assignee');
  let done = 0;
  for (const s of targets) {
    if (!canSee(req.user, s)) continue;
    const to = named || suggest(s.course, req.user.role === 'lead' ? req.user.team : null);
    if (!to || to.id === s.owner_id) continue;
    assign(req.ctx, s, to, s.owner_id ? 'Reassigned' : 'Assigned');
    done++;
  }
  return { assigned: done };
});

on('POST', '/api/team/auto-assign', { roles: [...ADMINS] }, (req) => {
  setSetting('auto_assign', req.body.on ? '1' : '0');
  audit(req.ctx, 'settings.change', { detail: `Automatic assignment ${req.body.on ? 'on' : 'off'}` });
  // Switching it on also clears the queue: everyone already waiting goes to the counsellor with the fewest open students.
  return { on: !!req.body.on, assigned: req.body.on ? assignWaiting(req.ctx) : 0 };
});

on('POST', '/api/alerts/:id/resolve', { roles: [...LEADS] }, (req) => {
  const a = get<any>('SELECT * FROM alerts WHERE id=? AND resolved_at IS NULL', req.params.id);
  // A lead reviews their own team. An alert about anyone else does not exist as far as they are concerned.
  if (!a || !openAlerts(req.user).some((x) => x.id === a.id)) throw new HttpError(404, 'not_found');
  run('UPDATE alerts SET resolved_at=?, resolved_by=? WHERE id=?', Date.now(), req.user.id, a.id);
  if (req.body.resume && a.user_id) resumeUser(a.user_id);
  const who = a.user_id ? get<{ name: string }>('SELECT name FROM users WHERE id=?', a.user_id)?.name : null;
  audit(req.ctx, 'alert.resolve', { type: 'user', id: a.user_id, name: who, detail: req.body.resume ? 'Reviewed · account resumed' : 'Reviewed · account stays paused' });
  publish('alert', {});
});

// ── Access log ───────────────────────────────────────────────────────────────────────────────────────────────────
// The page shows the running check, which costs next to nothing: entries written since the last look are checked as it
// loads, and older ones stand as the background reading last found them. The Verify button (fresh) asks for more: every
// entry is read again from the first, a slice at a time, and the answer is sent when that reading ends.
const checked = (result: ChainStatus) => ({ ...result, checkedAt: Date.now() });
const chainStatus = (fresh = false) => (fresh ? verifyWholeChain().then(checked) : checked(verifyChain()));

on('GET', '/api/audit', { roles: [...LEADS] }, (req) => {
  const where = ['1=1'];
  const params: (string | number)[] = [];
  // A lead reads their own team's rows, and the rows of the people above them: managers are overseen too.
  if (req.user.role === 'lead') (where.push("(a.actor_id IS NULL OR a.role IN('manager','owner') OR a.actor_id IN (SELECT id FROM users WHERE team=?))"), params.push(req.user.team || ''));
  const q = str(req.query.get('q'), 60).replace(/[%_]/g, '');
  if (q) (where.push('(a.actor_name LIKE ? OR a.target_name LIKE ? OR a.device_label LIKE ? OR a.detail LIKE ?)'), params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`));
  if (req.query.get('result') === 'blocked') where.push("a.result='blocked'");
  const person = str(req.query.get('person'), 40);
  if (person) (where.push('a.actor_id=?'), params.push(person));
  const action = str(req.query.get('action'), 40);
  if (action) (where.push('a.action LIKE ?'), params.push(`${action.replace(/[%_]/g, '')}%`));
  const days = Math.min(90, Number(req.query.get('days')) || 1);
  (where.push('a.at>?'), params.push(days === 1 ? dayStart() : Date.now() - days * DAY));
  const page = Math.max(1, Math.min(200, Number(req.query.get('page')) || 1));
  const w = where.join(' AND ');
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM audit a WHERE ${w}`, ...params)!.n;
  const rows = all<any>(
    `SELECT a.seq,a.at,a.actor_id actorId,a.actor_name actor,a.role,a.device_label device,a.network,a.action,a.target_id targetId,a.target_name target,a.detail,a.result
       FROM audit a WHERE ${w} ORDER BY a.seq DESC LIMIT 50 OFFSET ?`, ...params, (page - 1) * 50);
  // Reading the log is itself logged, once a minute per person, so nobody studies it unseen.
  auditOnce(req.ctx, 'audit.view', 'audit', { detail: q || person || action ? 'Filtered view' : undefined }, 60_000);
  const lead = req.user.role === 'lead';
  const ids = [...new Set(rows.map((r) => r.targetId).filter(Boolean))] as string[];
  if (lead && ids.length) {
    // A lead reads what managers and their own team did, but a row about a student outside the team does not name them.
    const marks = ids.map(() => '?').join(',');
    const sc = scope(req.user);
    const students = new Set(all<{ id: string }>(`SELECT id FROM students WHERE id IN (${marks})`, ...ids).map((r) => r.id));
    const open = new Set(all<{ id: string }>(`SELECT s.id FROM students s WHERE s.id IN (${marks}) AND ${sc.sql}`, ...ids, ...sc.params).map((r) => r.id));
    for (const r of rows) if (students.has(r.targetId) && !open.has(r.targetId)) { r.targetId = null; r.target = 'A student outside your team'; }
  }
  return {
    total, page, pages: Math.max(1, Math.ceil(total / 50)), rows, chain: chainStatus(),
    people: all<any>(`SELECT id,name FROM users ${lead ? "WHERE team=? OR role='manager'" : ''} ORDER BY name`, ...(lead ? [req.user.team || ''] : [])),
    alerts: openAlerts(req.user),
  };
});
on('POST', '/api/audit/verify', { roles: [...LEADS] }, () => chainStatus(true));

/** The browser reports what it stopped (copying rows, printing). The server-side limits are the real control; this adds evidence. */
on('POST', '/api/client-event', (req) => {
  rateLimit(`ce:${req.user.id}`, 30, 60_000);
  const kinds: Record<string, string> = { copy: 'copy.blocked', print: 'print.blocked', export: 'export.blocked' };
  const action = kinds[str(req.body.type, 12)];
  if (!action) throw new HttpError(400, 'bad_event');
  audit(req.ctx, action, { detail: str(req.body.detail, 160), blocked: true });
});

const rules = () => {
  const l = limits();
  return {
    viewLimit: { counsellor: l.viewLimit, lead: l.leadViewLimit, manager: l.managerViewLimit }, viewWindowMinutes: config.viewWindowMs / 60_000,
    pageSize: l.pageSize, leadRevealPerDay: l.leadRevealPerDay, idleMinutes: l.idleMinutes,
    adjustable: LIMIT_KEYS.map((key) => ({ key, ...LIMIT_BOUNDS[key], value: l[key] })),
  };
};

// The manager sets every working limit, inside bounds that no screen can move. Every change is written to the access
// log with the old and new value, where team leads can read it.
on('POST', '/api/admin/limits', { roles: [...ADMINS] }, (req) => {
  const now = limits();
  const next: [LimitKey, number][] = [];
  for (const k of LIMIT_KEYS) {
    if (req.body[k] === undefined) continue;
    const v = Number(req.body[k]);
    const { min, max } = LIMIT_BOUNDS[k];
    if (!Number.isInteger(v) || v < min || v > max) throw new HttpError(400, 'bad_limit', { field: k, min, max });
    if (v !== now[k]) next.push([k, v]);
  }
  const changes = next.map(([k, v]) => `${LIMIT_BOUNDS[k].label}: ${now[k]} → ${v}`);
  for (const [k, v] of next) setLimit(k, v);
  if (changes.length) audit(req.ctx, 'settings.change', { detail: changes.join(' · ') });
  return { rules: rules(), changed: changes.length };
});

/** True when this network is the only one that lets the caller in, so taking it away would lock them out. */
const onlyCover = (ip: string, cidr: string) => inCidr(ip, cidr) && !officeCidrs().some((c) => c !== cidr && inCidr(ip, c));

// ── Security settings. The manager runs the office perimeter: its devices, its networks and the limits inside it. ──
on('GET', '/api/admin/security', { roles: [...ADMINS] }, (req) => ({
  devices: all<any>('SELECT id,label,status,enrolled_at enrolledAt,last_seen_at lastSeenAt,user_agent userAgent FROM devices ORDER BY enrolled_at DESC'),
  networks: [...config.officeCidrs.map((cidr) => ({ cidr, label: 'Set in configuration', fixed: true })), ...all<any>('SELECT cidr,label,added_at addedAt FROM networks ORDER BY added_at').map((n) => ({ ...n, yours: onlyCover(req.ctx.ip, n.cidr) }))],
  codes: all<any>('SELECT label,created_at createdAt,expires_at expiresAt,uses_left usesLeft,adds_network addsNetwork FROM enrol_codes ORDER BY created_at DESC'),
  rules: rules(),
  thisDevice: req.ctx.device!.id,
  thisNetwork: networkOf(req.ctx.ip),
}));

on('POST', '/api/admin/codes', { roles: [...ADMINS] }, (req) => {
  const label = str(req.body.label, 40) || 'New device';
  const code = token().replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();
  const hours = Math.max(1, Math.min(72, Number(req.body.hours) || 24));
  run('INSERT INTO enrol_codes(code_hash,label,created_by,created_at,expires_at,uses_left,adds_network) VALUES(?,?,?,?,?,?,?)',
    sha256(code), label, req.user.id, Date.now(), Date.now() + hours * 3_600_000, 1, 0); // a code made in the app never adds a network
  audit(req.ctx, 'device.code', { detail: `One-time code for "${label}", valid ${hours} h` });
  return { code, label, hours }; // shown once; only its hash is stored
});

on('POST', '/api/admin/devices/:id/revoke', { roles: [...ADMINS] }, (req) => {
  const d = get<any>('SELECT * FROM devices WHERE id=?', req.params.id);
  if (!d) throw new HttpError(404, 'not_found');
  if (d.id === req.ctx.device!.id) throw new HttpError(409, 'own_device');
  run("UPDATE devices SET status='revoked' WHERE id=?", d.id);
  run('DELETE FROM sessions WHERE device_id=?', d.id);
  forgetDeviceKey(d.id);
  dropDevice(d.id); // its open live streams end now, not at the next reconnect
  audit(req.ctx, 'device.revoke', { type: 'device', id: d.id, name: d.label });
});

// Office networks. The first ones are set where the server is installed (EDUCRM_OFFICE_CIDRS, or the first device's
// code). After that the manager adds a network when the office gets a new line or a second site, and removes one that
// is no longer used. A range wider than an office (more than a /16) is refused, and every change is in the access log.
on('POST', '/api/admin/networks', { roles: [...ADMINS] }, (req) => {
  const cidr = str(req.body.cidr, 50).replace(/\s/g, '');
  const label = str(req.body.label, 40) || 'Added by a manager';
  if (!validCidr(cidr)) throw new HttpError(400, 'bad_network');
  if (tooWide(cidr)) throw new HttpError(400, 'network_too_wide');
  if (officeCidrs().includes(cidr)) throw new HttpError(409, 'network_exists');
  rateLimit(`net:${req.user.id}`, 10, 3_600_000);
  run('INSERT INTO networks(cidr,label,added_by,added_at) VALUES(?,?,?,?)', cidr, label, req.user.id, Date.now());
  forgetCidrs();
  audit(req.ctx, 'network.add', { detail: `${cidr} · ${label}` });
});

on('POST', '/api/admin/networks/remove', { roles: [...ADMINS] }, (req) => {
  const cidr = str(req.body.cidr, 50);
  if (!get('SELECT 1 FROM networks WHERE cidr=?', cidr)) throw new HttpError(404, 'not_found');
  if (onlyCover(req.ctx.ip, cidr)) throw new HttpError(409, 'own_network'); // it would lock out the person removing it
  run('DELETE FROM networks WHERE cidr=?', cidr);
  forgetCidrs();
  audit(req.ctx, 'network.remove', { detail: cidr });
});

// ── Gateway: provider webhooks, the simulator, live updates ──────────────────────────────────────────────────────
/** Meta checks a webhook address once before it sends anything: it expects its challenge echoed if the token matches. */
on('GET', '/gateway/in/whatsapp', { gate: 'public' }, (req) => {
  const expected = cred('whatsapp', 'verify');
  const given = req.query.get('hub.verify_token') || '';
  if (!expected || req.query.get('hub.mode') !== 'subscribe' || !sameSecret(given, expected)) throw new HttpError(403, 'forbidden');
  req.res.writeHead(200, { 'Content-Type': 'text/plain' });
  req.res.end((req.query.get('hub.challenge') || '').replace(/[^\w.-]/g, '').slice(0, 200));
  return STREAM; // the reply is written above, as plain text
});
on('POST', '/gateway/in/:channel', { gate: 'gateway' }, (req) => {
  if (!adapterFor(req.params.channel)) throw new HttpError(404, 'unknown_channel');
  return { received: receive(req.params.channel, req.body).length };
});

const FIRST = ['Aarav', 'Diya', 'Kunal', 'Ishita', 'Nikhil', 'Tara', 'Yash', 'Anaya', 'Rohit', 'Mira'];
const LAST = ['Bhatia', 'Chopra', 'Dutta', 'Gokhale', 'Hegde', 'Kulkarni', 'Mathur', 'Pandey', 'Saxena', 'Trivedi'];
const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
const SAY: Record<string, string> = {
  whatsapp: 'Hi, can you share the fee structure for this year?', sms: 'Please call me back about admissions.',
  email: 'Hello, I would like to know the last date to apply and the documents needed.', chat: 'Is the hostel open to first-year students?',
};

/** Fires a provider-shaped webhook through the same code path a real provider would use. For demos and tests. */
on('POST', '/api/simulate/:channel', (req) => {
  if (!config.demo && RANK[req.user.role] < RANK.manager) throw new HttpError(403, 'forbidden');
  const channel = req.params.channel;
  const adapter = adapterFor(channel);
  if (!adapter) throw new HttpError(404, 'unknown_channel');
  let who: { phone: string; email: string; name: string; studentId?: string };
  if (req.body.studentId) {
    req.params.id = str(req.body.studentId, 40);
    const s = load(req);
    who = { studentId: s.id, name: s.name, phone: s.phone_enc ? unseal(s.phone_enc) : '', email: s.email_enc ? unseal(s.email_enc) : '' };
  } else {
    const name = `${pick(FIRST)} ${pick(LAST)}`;
    // Synthetic numbers start with 5, a prefix Indian mobiles do not use, so no real person can be reached.
    who = { name, phone: `5${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`, email: `${name.toLowerCase().replace(' ', '.')}@example.com` };
  }
  const payload = adapter.sample(who, str(req.body.text, 500) || SAY[channel] || 'Hello, I would like to know about admissions.');
  const result = receive(channel, payload);
  audit(req.ctx, 'gateway.simulate', { detail: `${adapter.label} webhook`, id: result[0]?.studentId, type: 'student' });
  return { provider: adapter.provider, payload: redactDeep(payload), result };
});

on('GET', '/api/events', (req: Req) => {
  subscribeStaff(req.res, req.user, req.ctx.device?.id ?? null);
  return STREAM;
});

/** The browser reads the server clock once so request signatures stay valid on machines whose clock is off. This is
 *  also the host's health check, so it asks the database one question: a server whose database has stopped answering
 *  fails the check and is restarted, instead of looking healthy while every screen errors. */
on('GET', '/public/time', { gate: 'public' }, () => { get('SELECT 1'); return { now: Date.now() }; });

// ── Public website chat. Visitors are outside the office, so this is the one door that faces the internet. ──────
// It can only add an enquiry and read replies to its own conversation.
on('POST', '/public/chat/start', { gate: 'public' }, (req) => {
  const ip = clientIp(req.node);
  rateLimit(`chat:${ip}`, 12, 10 * 60_000);
  const name = str(req.body.name, 60);
  const phone = str(req.body.phone, 20).replace(/\D/g, '').slice(-10);
  const text = str(req.body.text, 1000);
  if (name.length < 2 || phone.length !== 10 || !text) throw new HttpError(400, 'bad_form');
  if (!req.body.consent) throw new HttpError(400, 'consent_required');
  rateLimit('chat:all', 120, 10 * 60_000); // across every address, so a crowd of them cannot flood the enquiry list
  // Anyone can type anyone's number into a public form, so a chat never joins a record that is already on file: it
  // would let a stranger write on that student's timeline and read the counsellor's replies to them. It always opens
  // its own enquiry. When the number is known, the new enquiry says so and stays out of the look-up index, and a
  // counsellor decides whether the two are the same person.
  const known = !!findByContact(phone);
  const s = createStudent({
    name, phone, course: str(req.body.course, 40) || undefined, source: 'Web chat', unindexed: known,
    consentChannels: req.body.contactOk && !known ? ['chat', 'call', 'whatsapp', 'sms'] : ['chat'],
  });
  autoAssign(s);
  if (known) addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: 'This visitor gave a number that is already on file. Check before merging.', quiet: true });
  addInteraction({ studentId: s.id, channel: 'chat', direction: 'in', kind: 'message', body: text });
  publish('queue', {});
  const t = token();
  run('INSERT INTO chats(token_hash,student_id,created_at) VALUES(?,?,?)', sha256(t), s.id, Date.now());
  return { token: t };
});
const chatStudent = (t: unknown) => get<{ student_id: string }>('SELECT student_id FROM chats WHERE token_hash=? AND created_at>?', sha256(str(t, 80)), Date.now() - DAY)?.student_id;
on('POST', '/public/chat/send', { gate: 'public' }, (req) => {
  const id = chatStudent(req.body.token);
  if (!id) throw new HttpError(401, 'chat_ended');
  rateLimit(`chatmsg:${id}`, 30, 5 * 60_000);
  const text = str(req.body.text, 1000);
  if (!text) throw new HttpError(400, 'empty_message');
  receive('chat', { studentId: id, text });
});
on('GET', '/public/chat/stream', { gate: 'public' }, (req) => {
  const id = chatStudent(req.query.get('token'));
  if (!id) throw new HttpError(401, 'chat_ended');
  if (!subscribeVisitor(req.res, sha256(str(req.query.get('token'), 80)))) throw new HttpError(429, 'slow_down'); // three open streams per chat
  return STREAM;
});
