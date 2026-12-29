// Pipeline, calendar, team view, access log, security settings, the channel gateway and the public website chat.
import { audit, verifyChain } from './audit.ts';
import { assign, assignable, assignWaiting, autoAssign, candidates, suggest } from './allocate.ts';
import { config } from './config.ts';
import { newId, redactDeep, sameSecret, sha256, token, unseal } from './crypto.ts';
import { all, get, run, setSetting, setting } from './db.ts';
import { adapterFor, channelHealth, chatHistory, chatMissed, chatReached, cred, receive } from './gateway.ts';
import { on, STREAM, type Req } from './http.ts';
import { LIMIT_BOUNDS, LIMIT_KEYS, limits, setLimit, type LimitKey } from './limits.ts';
import { clientIp, forgetCidrs, inCidr, networkOf, officeCidrs, tooWide, validCidr } from './net.ts';
import { once } from './once.ts';
import { forgetDeviceKey } from './perimeter.ts';
import { openAlerts, rateLimit, resumeUser } from './policy.ts';
import { auditOnce, DAY, dayStart, load } from './routes-core.ts';
import { STAFF } from './seed.ts';
import { dropDevice, MAX_STREAMS_PER_USER, publish, subscribeStaff, subscribeVisitor } from './sse.ts';
import { addInteraction, canSee, createStudent, findByContact, findStudent, row, scope } from './students.ts';
import { HttpError, RANK, seesAll, STAGES, type Student, type User } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
/** A number a browser sent. Anything that is not a number or a string is not a number, whatever it could be turned into. */
const num = (v: unknown) => (typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN);
const LEADS = ['lead', 'manager'] as const;
const ADMINS = ['manager'] as const;

// The public demo's three sample sign-ins are used by a roomful of visitors at once, each from their own registered
// browser. Where an allowance is counted per person, it is counted per browser for those three, in demo mode only, so
// one visitor cannot use up everyone else's. Every other account, and every account of a real office, counts per person.
const SAMPLE_LOGINS = new Set(['manager', 'lead', 'counsellor'].map((r) => `${r}@educrm.test`));
const sharedLogin = (u: User) => config.demo && SAMPLE_LOGINS.has(u.email) && STAFF.some((s) => s[0] === u.id);
const allowanceOf = (req: Req) => (sharedLogin(req.user) && req.ctx.device ? `${req.user.id}|${req.ctx.device.id}` : req.user.id);

/** Tells the screens of everyone who may open this student that a list they are on has changed. Nobody else is woken. */
const tellQueue = (...students: Student[]) => publish('queue', {}, (u) => students.some((s) => canSee(u, s)));

// ── Pipeline ─────────────────────────────────────────────────────────────────────────────────────────────────────
on('GET', '/api/pipeline', (req) => {
  const mine = req.query.get('mine') === '1';
  const sc = mine ? { sql: 's.owner_id=?', params: [req.user.id] } : scope(req.user);
  // With the whole office in view, six separate counts each read every student, so the lanes are counted in one pass.
  // A view narrowed to some owners is counted lane by lane: the index by owner keeps each lane's students together,
  // and one pass over all of them measured slower there.
  const counted = !mine && seesAll(req.user.role)
    ? new Map(all<{ stage: string; n: number }>(`SELECT s.stage, COUNT(*) n FROM students s WHERE ${sc.sql} AND s.lost_at IS NULL GROUP BY s.stage`, ...sc.params).map((r) => [r.stage, r.n]))
    : null;
  const lanes = STAGES.map((stage) => {
    const total = counted ? counted.get(stage) || 0
      : get<{ n: number }>(`SELECT COUNT(*) n FROM students s WHERE ${sc.sql} AND s.stage=? AND s.lost_at IS NULL`, ...sc.params, stage)!.n;
    // An empty lane has no cards to read.
    const rows = total ? all<Student>(
      `SELECT s.*, o.name owner_name FROM students s LEFT JOIN users o ON o.id=s.owner_id WHERE ${sc.sql} AND s.stage=? AND s.lost_at IS NULL
        ORDER BY (s.waiting_since IS NULL), (s.next_due_at IS NULL), s.next_due_at, s.last_contact_at DESC LIMIT 12`, ...sc.params, stage) : [];
    return { stage, total, rows: rows.map(row) };
  });
  auditOnce(req.ctx, 'pipeline.view', 'pipeline', { detail: `${lanes.reduce((n, l) => n + l.rows.length, 0)} cards` });
  return { lanes };
});

// ── Calendar ─────────────────────────────────────────────────────────────────────────────────────────────────────
const YEAR = 366 * DAY;
/** A time from the address bar, kept inside `min` and `max`. Something that is not a time at all becomes `fallback`. */
const within = (v: string | null, fallback: number, min: number, max: number) => {
  const t = v === null || v.trim() === '' ? NaN : Number(v);
  return Number.isNaN(t) ? fallback : Math.min(Math.max(Math.round(t), min), max);
};

on('GET', '/api/calendar', (req) => {
  const u = req.user;
  // A screen reloading on live updates asks about once a second at most; a loop asking far faster than that is stopped.
  rateLimit(`cal:${allowanceOf(req)}`, 600, 60_000);
  // A year either side of today is as far as a calendar is turned. The bound also keeps what is logged below to a
  // fixed number of weeks, however many different dates a script asks for.
  const from = within(req.query.get('from'), dayStart(), dayStart() - YEAR, dayStart() + YEAR);
  const to = within(req.query.get('to'), from + 7 * DAY, from, from + 42 * DAY);
  // A counsellor's calendar is their own. A team lead also sees their team's sessions and a manager everyone's, and
  // each row names whose it is. `owner` narrows the answer to one of those people.
  const whose = u.role === 'counsellor' ? { sql: 'a.owner_id=?', params: [u.id] }
    : u.role === 'lead' ? { sql: '(a.owner_id=? OR a.owner_id IN (SELECT id FROM users WHERE team=?))', params: [u.id, u.team || ''] }
    : { sql: '1=1', params: [] };
  const owners = u.role === 'counsellor' ? [{ id: u.id, name: u.name }]
    : all<{ id: string; name: string }>(`SELECT id, name FROM users WHERE status<>'off' ${u.role === 'lead' ? 'AND (id=? OR team=?)' : ''} ORDER BY name`, ...(u.role === 'lead' ? [u.id, u.team || ''] : []));
  const one = str(req.query.get('owner'), 40);
  const sc = scope(u);
  const rows = all<any>(
    `SELECT a.id,a.kind,a.start_at startAt,a.minutes,a.status,a.place,a.room_url roomUrl,a.student_id studentId,s.name,s.course,a.owner_id ownerId,o.name ownerName
       FROM appointments a JOIN students s ON s.id=a.student_id LEFT JOIN users o ON o.id=a.owner_id
      WHERE ${whose.sql} ${one ? 'AND a.owner_id=?' : ''} AND a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' AND ${sc.sql} ORDER BY a.start_at`,
    ...whose.params, ...(one ? [one] : []), from, to, ...sc.params); // a student who has since moved out of view is no longer named here
  auditOnce(req.ctx, 'calendar.view', `week ${Math.floor(from / (7 * DAY))}`, { detail: `${rows.length} sessions` });
  return { rows, owners, zone: config.zone };
});

const KIND: Record<string, string> = { call: 'Call', video: 'Video session', visit: 'Campus visit' };
const when = (t: number) => new Date(t).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const MINUTES = [15, 30, 45, 60];

/**
 * When a session starts, as the browser sent it. It must be a whole number of milliseconds, not in the past (a few
 * minutes of grace for a form that was open a while) and not years away. A time outside that is a mistake, and a
 * number too large for the database to hand back would make the row unreadable for everyone. Early mornings, late
 * evenings and Sundays are the office's own business and are accepted.
 */
function startTime(v: unknown): number {
  const t = num(v);
  if (!Number.isSafeInteger(t) || t < Date.now() - 5 * 60_000 || t > Date.now() + 2 * YEAR) throw new HttpError(400, 'bad_time');
  return t;
}
/** One person cannot be in two sessions at once. `except` is the session being moved, which does not clash with itself. */
function refuseClash(owner: string, startAt: number, minutes: number, except = '') {
  if (get("SELECT 1 FROM appointments WHERE owner_id=? AND id<>? AND status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", owner, except, startAt + minutes * 60_000, startAt)) throw new HttpError(409, 'slot_taken');
}

on('POST', '/api/appointments', (req) => {
  req.params.id = str(req.body.studentId, 40);
  const s = load(req);
  // A second click on Book, or the same form sent again after a slow answer, gets the first booking back.
  return once(req.user.id, 'POST /api/appointments', req.body.once, () => {
    const kind = ['call', 'video', 'visit'].includes(req.body.kind) ? req.body.kind : 'call';
    const startAt = startTime(req.body.startAt);
    const minutes = MINUTES.includes(num(req.body.minutes)) ? num(req.body.minutes) : 30;
    const owner = s.owner_id || req.user.id;
    refuseClash(owner, startAt, minutes);
    const id = newId('apt');
    run('INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status,place) VALUES(?,?,?,?,?,?,?,?)',
      id, s.id, owner, kind, startAt, minutes, req.body.tentative ? 'tentative' : 'booked', str(req.body.place, 80) || null);
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[kind]} booked for ${when(startAt)}`, actorId: req.user.id });
    audit(req.ctx, 'appointment.book', { type: 'student', id: s.id, name: s.name, detail: `${KIND[kind]} · ${when(startAt)}` });
    tellQueue(s);
    return { id };
  });
});

on('PATCH', '/api/appointments/:id', (req) => {
  const a = get<any>('SELECT * FROM appointments WHERE id=?', req.params.id);
  const s = a && findStudent(a.student_id);
  if (!a || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  const status = ['booked', 'tentative', 'done', 'cancelled'].includes(req.body.status) ? req.body.status : a.status;
  // A session keeps its time unless a different one is sent. A new time is held to the same rules as a new booking;
  // the time it already has is not checked again, so a session that has started can still be marked done.
  const given = req.body.startAt ?? a.start_at;
  const moved = num(given) !== a.start_at;
  const startAt = moved ? startTime(given) : a.start_at;
  // Moving a session, or bringing a cancelled one back, puts it in a slot it did not hold before.
  if (status !== 'cancelled' && (moved || a.status === 'cancelled')) refuseClash(a.owner_id, startAt, a.minutes, a.id);
  run('UPDATE appointments SET status=?, start_at=? WHERE id=?', status, startAt, a.id);
  if (moved) addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[a.kind]} moved to ${when(startAt)}`, actorId: req.user.id });
  if (status === 'cancelled' && a.status !== 'cancelled') addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${KIND[a.kind]} cancelled`, actorId: req.user.id });
  if (status === 'cancelled' && a.status !== 'cancelled') audit(req.ctx, 'appointment.cancel', { type: 'student', id: s.id, name: s.name, detail: `${KIND[a.kind]} · ${when(a.start_at)}` });
  else if (moved || status !== a.status) {
    audit(req.ctx, 'appointment.change', { type: 'student', id: s.id, name: s.name, detail: moved ? `${KIND[a.kind]} moved to ${when(startAt)}` : `${KIND[a.kind]} marked ${status}` });
  }
  tellQueue(s);
});

// ── Team: workload, allocation, channel health ───────────────────────────────────────────────────────────────────
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] : null);

on('GET', '/api/team', { roles: [...LEADS] }, (req) => {
  const u = req.user;
  const people = all<User>(`SELECT * FROM users WHERE role IN('counsellor','lead') AND status<>'off' ${u.role === 'lead' ? 'AND team=?' : ''} ORDER BY role DESC, name`, ...(u.role === 'lead' ? [u.team || ''] : []));
  const now = Date.now();
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const ids = new Set(people.map((p) => p.id));
  const inTeam = `owner_id IN (${[...ids].map(() => '?').join(',') || "''"})`;
  const replies = new Map<string, number[]>();
  for (const r of all<{ owner_id: string; ms: number }>('SELECT owner_id, first_out_at-created_at ms FROM students WHERE first_out_at IS NOT NULL AND created_at>?', now - 45 * DAY)) {
    if (!ids.has(r.owner_id)) continue;
    const mine = replies.get(r.owner_id);
    if (mine) mine.push(r.ms); else replies.set(r.owner_id, [r.ms]);
  }
  const paid = new Map(all<{ owner_id: string; n: number }>(
    'SELECT s.owner_id, SUM(p.amount) n FROM payments p JOIN students s ON s.id=p.student_id WHERE p.voided_at IS NULL AND p.at>=? GROUP BY s.owner_id', monthStart).map((r) => [r.owner_id, r.n]));
  // Everyone's workload in one pass over the team's students, instead of one statement per person.
  const loads = new Map(all<any>(
    `SELECT owner_id, SUM(stage<>'Enrolled' AND lost_at IS NULL) open, SUM(waiting_since IS NOT NULL AND lost_at IS NULL) waiting, MIN(CASE WHEN lost_at IS NULL THEN waiting_since END) oldest,
            SUM(waiting_since IS NOT NULL AND lost_at IS NULL AND waiting_since<?) late,
            SUM(waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled' AND lost_at IS NULL) overdue, SUM(enrolled_at>=?) enrolled
       FROM students WHERE ${inTeam} GROUP BY owner_id`, now - 3_600_000, dayStart(), monthStart, ...ids).map((c) => [c.owner_id as string, c]));
  const counsellors = people.map((p) => {
    const c = loads.get(p.id) || {};
    return {
      id: p.id, name: p.name, role: p.role, status: p.status, presence: p.presence,
      open: c.open || 0, waiting: c.waiting || 0, oldestWaitMs: c.oldest ? now - c.oldest : null, overdue: c.overdue || 0,
      firstReplyMs: median(replies.get(p.id) || []), enrolled: c.enrolled || 0, fees: paid.get(p.id) || 0,
    };
  });
  // Looking at the page assigns nobody, so one reading of who is on shift serves every suggestion on it.
  const pool = candidates(u.role === 'lead' ? u.team : null);
  const unassigned = all<Student>('SELECT * FROM students WHERE owner_id IS NULL AND lost_at IS NULL ORDER BY created_at LIMIT 20').map((s) => {
    const to = suggest(s.course, u.role === 'lead' ? u.team : null, pool);
    return { ...row(s), suggest: to ? { id: to.id, name: to.name, open: to.load } : null };
  });
  // Money: what came in this month, and what is still to come from students who hold an offer.
  const due = get<{ n: number }>(
    `SELECT SUM(MAX(0, s.fee_quoted - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.student_id=s.id AND p.voided_at IS NULL), 0))) n
       FROM students s WHERE s.stage='Offer' AND s.lost_at IS NULL AND s.fee_quoted IS NOT NULL AND s.${inTeam}`, ...ids)!.n || 0;
  const lost = all<{ reason: string; n: number }>(`SELECT lost_reason reason, COUNT(*) n FROM students WHERE lost_at>=? AND ${inTeam} GROUP BY lost_reason ORDER BY n DESC`, monthStart, ...ids);
  auditOnce(req.ctx, 'team.view', 'team');
  return {
    figures: {
      waiting: counsellors.reduce((n, c) => n + c.waiting, 0), waitingOverHour: [...loads.values()].reduce((n, c) => n + (c.late || 0), 0),
      firstReplyMs: median([...replies.values()].flat()), firstReplyTargetMs: 15 * 60_000,
      unassigned: unassigned.length, oldestUnassignedMs: unassigned[0] ? now - unassigned[0].createdAt : null,
      enrolled: counsellors.reduce((n, c) => n + c.enrolled, 0),
      fees: counsellors.reduce((n, c) => n + c.fees, 0), feesDue: due,
      lost: lost.reduce((n, l) => n + l.n, 0), lostTop: lost[0]?.reason || null,
    },
    counsellors, unassigned, channels: channelHealth(), autoAssign: setting('auto_assign', '1') === '1', canToggleAuto: RANK[u.role] >= RANK.manager,
    alerts: openAlerts(u),
  };
});

// A second click on Assign gets the first answer back: the students it would name already have their owner.
on('POST', '/api/assign', { roles: [...LEADS] }, (req) => once(req.user.id, 'POST /api/assign', req.body.once, () => {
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
    // Everyone who may open the record now hears that it changed. So does the previous owner, by name: the record has
    // left their reach, so no event about it would find them, and a screen of theirs that still shows it must reload.
    const now = { ...s, owner_id: to.id };
    const concerned = (x: User) => x.id === s.owner_id || canSee(x, now);
    publish('interaction', { studentId: s.id }, concerned);
    publish('queue', {}, concerned);
  }
  return { assigned: done };
}));

on('POST', '/api/team/auto-assign', { roles: [...ADMINS] }, (req) => {
  setSetting('auto_assign', req.body.on ? '1' : '0');
  audit(req.ctx, 'settings.change', { detail: `Automatic assignment ${req.body.on ? 'on' : 'off'}` });
  // Switching it on also clears the queue: everyone already waiting goes to the counsellor with the fewest open students.
  return { on: !!req.body.on, assigned: req.body.on ? assignWaiting(req.ctx) : 0 };
});

on('POST', '/api/alerts/:id/resolve', { roles: [...LEADS] }, (req) => {
  const a = get<any>('SELECT * FROM alerts WHERE id=?', req.params.id);
  // A lead reviews their own team. An alert about anyone else does not exist as far as they are concerned; the rule is
  // the one openAlerts applies, asked here of an alert that may already be closed.
  const theirs = a && (req.user.role !== 'lead' || !a.user_id || !!get('SELECT 1 FROM users WHERE id=? AND team=?', a.user_id, req.user.team || ''));
  if (!a || !theirs) throw new HttpError(404, 'not_found');
  const about = a.user_id ? get<{ name: string; status: string }>('SELECT name, status FROM users WHERE id=?', a.user_id) : undefined;
  // A second click, or a colleague who got there first: it is already reviewed. That is answered calmly with how
  // things stand and nothing is done again. In particular nobody is resumed: the account may have been paused again
  // for a new reason since, and that pause has its own alert.
  if (a.resolved_at) return { ok: true, already: true, account: about?.status ?? null };
  run('UPDATE alerts SET resolved_at=?, resolved_by=? WHERE id=?', Date.now(), req.user.id, a.id);
  const resume = !!req.body.resume && !!a.user_id;
  if (resume) resumeUser(a.user_id);
  audit(req.ctx, 'alert.resolve', { type: 'user', id: a.user_id, name: about?.name ?? null, detail: resume ? 'Reviewed · account resumed' : 'Reviewed · account stays paused' });
  publish('alert', {}, (u) => u.role !== 'counsellor'); // alerts are a team lead's and a manager's business
  return { ok: true, already: false, account: resume ? 'active' : about?.status ?? null };
});

// ── Access log ───────────────────────────────────────────────────────────────────────────────────────────────────
let chain: { at: number; result: ReturnType<typeof verifyChain> } | null = null;
const chainStatus = (fresh = false) => {
  if (fresh || !chain || Date.now() - chain.at > 60_000) chain = { at: Date.now(), result: verifyChain() };
  return { ...chain.result, checkedAt: chain.at };
};

const LOG_PAGE = 50;
const LOG_PAGES = 200;
const LOG_COLUMNS = 'a.seq,a.at,a.actor_id actorId,a.actor_name actor,a.role,a.device_label device,a.network,a.action,a.target_id targetId,a.target_name target,a.detail,a.result';
// The log only grows: the database refuses to change or delete an entry, and entry numbers are never reused. So the
// first entry of "the last N days" never moves backwards. It is remembered for each N, and every read of the log
// starts there instead of at the first entry ever written. A year-old log then costs today's view only today's rows.
const periodStart = new Map<number, number>();
function firstEntrySince(days: number, cutoff: number): number {
  const from = periodStart.get(days) || 0;
  const first = get<{ seq: number }>('SELECT seq FROM audit WHERE seq>=? AND at>? ORDER BY seq LIMIT 1', from, cutoff)?.seq;
  if (first) periodStart.set(days, first);
  return first ?? from;
}

on('GET', '/api/audit', { roles: [...LEADS] }, (req) => {
  const days = Math.max(1, Math.min(90, Math.floor(num(req.query.get('days'))) || 1));
  const cutoff = days === 1 ? dayStart() : Date.now() - days * DAY;
  const where = ['a.seq>=?', 'a.at>?'];
  const params: (string | number)[] = [firstEntrySince(days, cutoff), cutoff];
  // A lead reads their own team's rows, and the rows of the people above them: managers are overseen too.
  if (req.user.role === 'lead') (where.push("(a.actor_id IS NULL OR a.role IN('manager','owner') OR a.actor_id IN (SELECT id FROM users WHERE team=?))"), params.push(req.user.team || ''));
  const q = str(req.query.get('q'), 60).replace(/[%_]/g, '');
  if (q) (where.push('(a.actor_name LIKE ? OR a.target_name LIKE ? OR a.device_label LIKE ? OR a.detail LIKE ?)'), params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`));
  if (req.query.get('result') === 'blocked') where.push("a.result='blocked'");
  const person = str(req.query.get('person'), 40);
  if (person) (where.push('a.actor_id=?'), params.push(person));
  const action = str(req.query.get('action'), 40);
  if (action) (where.push('a.action LIKE ?'), params.push(`${action.replace(/[%_]/g, '')}%`));
  const page = Math.max(1, Math.min(LOG_PAGES, Math.floor(num(req.query.get('page'))) || 1));
  const w = where.join(' AND ');
  const skipped = (page - 1) * LOG_PAGE;
  const rows = all<any>(`SELECT ${LOG_COLUMNS} FROM audit a WHERE ${w} ORDER BY a.seq DESC LIMIT ? OFFSET ?`, ...params, LOG_PAGE, skipped);
  // A page that is not full is the end of the list, so how many entries there are is known without reading the period
  // a second time: a search for a name that is seldom there reads it once. A full page needs a count, and the count
  // stops at as many as the pages can show, so one letter typed into a long log is not counted to the last entry.
  const last = rows.length < LOG_PAGE && (rows.length > 0 || page === 1);
  const found = last ? skipped + rows.length : get<{ n: number }>(`SELECT COUNT(*) n FROM (SELECT 1 FROM audit a WHERE ${w} LIMIT ?)`, ...params, LOG_PAGE * LOG_PAGES + 1)!.n;
  const more = found > LOG_PAGE * LOG_PAGES;
  const total = Math.min(found, LOG_PAGE * LOG_PAGES);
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
    total, more, page, pages: Math.max(1, Math.min(LOG_PAGES, Math.ceil(total / LOG_PAGE))), rows, chain: chainStatus(),
    people: all<any>(`SELECT id,name FROM users ${lead ? "WHERE team=? OR role='manager'" : ''} ORDER BY name`, ...(lead ? [req.user.team || ''] : [])),
    alerts: openAlerts(req.user),
  };
});
// The button is pressed now and then. A loop pressing it would have the log read over and over, so it is counted.
on('POST', '/api/audit/verify', { roles: [...LEADS] }, (req) => {
  rateLimit(`verify:${allowanceOf(req)}`, 6, 60_000);
  return chainStatus(true);
});

/** The browser reports what it stopped (copying rows, printing). The server-side limits are the real control; this adds evidence. */
on('POST', '/api/client-event', (req) => {
  rateLimit(`ce:${req.user.id}`, 30, 60_000);
  const kinds: Record<string, string> = { copy: 'copy.blocked', print: 'print.blocked', export: 'export.blocked' };
  const type = str(req.body.type, 12);
  if (!Object.hasOwn(kinds, type)) throw new HttpError(400, 'bad_event'); // `constructor` is a word every object knows, and not an event
  const action = kinds[type];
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
    const v = num(req.body[k]);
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

// A second click on Create shows the code just made instead of making a second one that nobody was shown.
on('POST', '/api/admin/codes', { roles: [...ADMINS] }, (req) => once(req.user.id, 'POST /api/admin/codes', req.body.once, () => {
  const label = str(req.body.label, 40) || 'New device';
  const code = token().replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();
  const hours = Math.max(1, Math.min(72, Math.round(num(req.body.hours)) || 24));
  run('INSERT INTO enrol_codes(code_hash,label,created_by,created_at,expires_at,uses_left,adds_network) VALUES(?,?,?,?,?,?,?)',
    sha256(code), label, req.user.id, Date.now(), Date.now() + hours * 3_600_000, 1, 0); // a code made in the app never adds a network
  audit(req.ctx, 'device.code', { detail: `One-time code for "${label}", valid ${hours} h` });
  return { code, label, hours }; // shown once; only its hash is stored
}));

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
// A second click on Add is answered as the first was, not with "that network is already listed".
on('POST', '/api/admin/networks', { roles: [...ADMINS] }, (req) => once(req.user.id, 'POST /api/admin/networks', req.body.once, () => {
  const cidr = str(req.body.cidr, 50).replace(/\s/g, '');
  const label = str(req.body.label, 40) || 'Added by a manager';
  if (!validCidr(cidr)) throw new HttpError(400, 'bad_network');
  if (tooWide(cidr)) throw new HttpError(400, 'network_too_wide');
  if (officeCidrs().includes(cidr)) throw new HttpError(409, 'network_exists');
  rateLimit(`net:${req.user.id}`, 10, 3_600_000);
  run('INSERT INTO networks(cidr,label,added_by,added_at) VALUES(?,?,?,?)', cidr, label, req.user.id, Date.now());
  forgetCidrs();
  audit(req.ctx, 'network.add', { detail: `${cidr} · ${label}` });
}));

on('POST', '/api/admin/networks/remove', { roles: [...ADMINS] }, (req) => {
  const cidr = str(req.body.cidr, 50);
  // A second click on Remove, or a colleague who removed it first: it is gone, which is what was asked for. Nothing
  // is written and nothing is logged a second time.
  if (!get('SELECT 1 FROM networks WHERE cidr=?', cidr)) {
    if (!validCidr(cidr) || officeCidrs().includes(cidr)) throw new HttpError(404, 'not_found'); // not a network, or one set in configuration that this screen cannot remove
    return { ok: true, already: true };
  }
  if (onlyCover(req.ctx.ip, cidr)) throw new HttpError(409, 'own_network'); // it would lock out the person removing it
  run('DELETE FROM networks WHERE cidr=?', cidr);
  forgetCidrs();
  audit(req.ctx, 'network.remove', { detail: cidr });
  return { ok: true, already: false };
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
  // Every test message makes a student, timeline lines and a log entry. Someone trying the channels sends a handful;
  // a loop sending thousands would fill every queue and slow every list for the whole office. So it is counted per
  // person (per browser on the demo's shared sign-ins): a burst, and a share of ten minutes that no single person can
  // go past. The ceiling for everybody sits far above a roomful of people trying it, and counts only made-up leads.
  rateLimit(`sim:${allowanceOf(req)}`, 30, 60_000);
  rateLimit(`sim10:${allowanceOf(req)}`, 60, 10 * 60_000);
  if (!req.body.studentId) rateLimit('sim:all', 1500, 10 * 60_000);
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
  // A second click on Send test gets the first answer back and no second made-up lead.
  return once(req.user.id, `POST /api/simulate/${channel}`, req.body.once, () => {
    const payload = adapter.sample(who, str(req.body.text, 500) || SAY[channel] || 'Hello, I would like to know about admissions.');
    const result = receive(channel, payload);
    audit(req.ctx, 'gateway.simulate', { detail: `${adapter.label} webhook`, id: result[0]?.studentId, type: 'student' });
    return { provider: adapter.provider, payload: redactDeep(payload), result };
  });
});

on('GET', '/api/events', (req: Req) => {
  // One tab holds one stream. A browser or a person already holding as many as allowed is asked to wait: the page
  // keeps retrying by itself and gets its stream when another tab closes. A sample sign-in is a roomful of people, so
  // it has no limit per person, or one visitor could take the live updates of everyone else on it.
  const perUser = sharedLogin(req.user) ? Infinity : MAX_STREAMS_PER_USER;
  if (!subscribeStaff(req.res, req.user, req.ctx.device?.id ?? null, req.sid, perUser)) throw new HttpError(429, 'slow_down');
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
  const name = str(req.body.name, 60);
  const given = str(req.body.phone, 20).replace(/\D/g, '');
  const phone = given.slice(-10);
  const text = str(req.body.text, 1000);
  if (name.length < 2 || !given || !text) throw new HttpError(400, 'bad_form');
  if (phone.length !== 10) throw new HttpError(400, 'bad_phone'); // a number was typed, and it is not ten digits: say which field
  if (!req.body.consent) throw new HttpError(400, 'consent_required');
  // One address may start a dozen chats in ten minutes. The public demo is shown to a roomful of people who all come
  // from one address, so there, and only there, the allowance is wider; the ceiling across all addresses is the same.
  // Counted once the form is in order, so a mistyped number does not use up a start.
  rateLimit(`chat:${ip}`, config.demo ? 60 : 12, 10 * 60_000);
  // A second click on Start, or the form sent again after a slow answer, gets the first chat back and opens nothing
  // new. The repeat must come from the same address with the same form as well as the same key, because what is
  // handed back is the token to that conversation.
  return once(`${ip} ${sha256(`${name}\n${phone}\n${text}`)}`, 'POST /public/chat/start', req.body.once, () => {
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
    tellQueue(findStudent(s.id)!); // as it is now, with the counsellor it was just given
    const t = token();
    run('INSERT INTO chats(token_hash,student_id,created_at) VALUES(?,?,?)', sha256(t), s.id, Date.now());
    return { token: t };
  });
});
/** Which enquiry a chat token belongs to. A token is good for a day; it is the only thing that opens the conversation. */
const chatStudent = (t: unknown) => get<{ student_id: string }>('SELECT student_id FROM chats WHERE token_hash=? AND created_at>?', sha256(str(t, 80)), Date.now() - DAY)?.student_id;
on('POST', '/public/chat/send', { gate: 'public' }, (req) => {
  const id = chatStudent(req.body.token);
  if (!id) throw new HttpError(401, 'chat_ended');
  rateLimit(`chatmsg:${id}`, 30, 5 * 60_000);
  const text = str(req.body.text, 1000);
  if (!text) throw new HttpError(400, 'empty_message');
  // A message sent again because the first answer was slow or lost is written to the conversation once.
  once(id, 'POST /public/chat/send', req.body.once, () => { receive('chat', { studentId: id, text }); });
});
/** What the visitor's page reads when it opens or comes back: its own conversation and nothing else on the record. */
on('GET', '/public/chat/history', { gate: 'public' }, (req) => {
  const id = chatStudent(req.query.get('token'));
  if (!id) throw new HttpError(401, 'chat_ended');
  rateLimit(`chatread:${id}`, 60, 5 * 60_000);
  if (req.method === 'HEAD') return {}; // the answer to a probe has no body, so nothing in it has reached anyone
  const { rows, replies } = chatHistory(id);
  chatReached(id, replies); // these are in this answer, so they no longer wait for the visitor
  return { rows };
});
on('GET', '/public/chat/stream', { gate: 'public' }, (req) => {
  const id = chatStudent(req.query.get('token'));
  if (!id) throw new HttpError(401, 'chat_ended');
  // A browser that reconnects by itself says which reply it saw last. Replies written after that, and replies still
  // waiting because no page was open, are sent first, so a dropped connection or a closed page loses nothing.
  const last = req.node.headers['last-event-id'];
  const seen = typeof last === 'string' && /^\d{1,15}$/.test(last) ? Number(last) : null;
  if (req.method === 'HEAD') return {}; // a probe reads no body: it takes no place and is handed no reply
  const missed = chatMissed(id, seen);
  const written = subscribeVisitor(req.res, sha256(str(req.query.get('token'), 80)), missed);
  if (written === null) throw new HttpError(429, 'slow_down'); // three open streams per chat
  chatReached(id, missed.slice(0, written).map((m) => m.id));
  return STREAM;
});
