// Gate, sign-in, the counsellor's day, student records and everything a counsellor does on one.
import { createPublicKey } from 'node:crypto';
import { audit, type AuditOpts } from './audit.ts';
import { assignable, autoAssign } from './allocate.ts';
import { collegeList, courseList, forgetCatalog, knownCollege, knownCourse, LOST_REASONS, PAYMENT_KINDS, PAYMENT_MODES } from './catalog.ts';
import { config } from './config.ts';
import { blind, checkPasswordAsync, decoyHash, maskPhone, newId, normEmail, redact, seal, sha256, token, unseal } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { escalationOf } from './escalate.ts';
import { endCall, extraChannels, placeCall, send, startVideo } from './gateway.ts';
import { on, type Req } from './http.ts';
import { limits } from './limits.ts';
import { forgetCidrs, networkOf } from './net.ts';
import { once } from './once.ts';
import { deny, listReviewerAddress, markPresent } from './perimeter.ts';
import {
  demoAutoResume, enrolAccepted, enrolRefused, enrolTry, guardListViews, guardStudentView, heldUntil, logSearch, openAlerts, rateLimit, revealsToday,
  signInTry, viewerKey,
} from './policy.ts';
import { unreadMessages, unreadNotices, waitingOnMe } from './routes-work.ts';
import { dropDevice, publish } from './sse.ts';
import {
  absent, addInteraction, canSee, claimCall, createStudent, emailTyped, findByContact, findStudent, mobile, moment, num, openCall, record, row, scope,
  setStage, tellStudent, timeline, typed, wholeRupees, tenDigits,
} from './students.ts';
import { CHANNELS, HttpError, STAGES, type Channel, type Ctx, type Student } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const dayStart = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const DAY = 86_400_000;

const seen = new Map<string, number>(); // newest last
const SEEN_MAX = 20_000;
/**
 * Logs a screen view once per window, so live refreshes of the same screen do not flood the log. Returns true when it
 * wrote a row. No caller asks for a window longer than the viewing window, so nothing older than that is remembered.
 */
export function auditOnce(ctx: Ctx, action: string, key: string, o: AuditOpts = {}, ms = 5 * 60_000): boolean {
  const k = `${viewerKey(ctx)}|${action}|${key}`;
  const now = Date.now();
  if ((seen.get(k) || 0) > now - ms) return false;
  const old = now - Math.max(config.viewWindowMs, 5 * 60_000);
  for (const [first, at] of seen) {
    if (at > old && seen.size < SEEN_MAX) break;
    seen.delete(first);
  }
  seen.delete(k);
  seen.set(k, now);
  audit(ctx, action, o);
  return true;
}

/** Loads a student for the signed-in user, or refuses and logs the attempt. */
export function load(req: Req): Student & { owner_name: string | null } {
  const s = findStudent(req.params.id);
  if (!s) throw new HttpError(404, 'not_found');
  if (!canSee(req.user, s)) {
    audit(req.ctx, 'student.view', { type: 'student', id: s.id, name: s.name, detail: 'Not assigned to them', blocked: true });
    throw new HttpError(403, 'forbidden');
  }
  return s;
}

// ── Gate: is this network and this device allowed? ───────────────────────────────────────────────────────────────
// This is also the one request the app makes when it starts, so the answer carries everything the first screen needs:
// the two checks, the server's clock (every signature carries a timestamp, and a browser whose clock is off measures the
// difference from here), the office time zone, and, on a registered device, whether someone is signed in and who.
import { session } from './perimeter.ts';
on('GET', '/api/gate', { gate: 'open' }, (req) => {
  const ins = req.inspection!;
  const demo = config.demo ? { code: config.demoEnrolCode, password: config.demoPassword } : undefined;
  const always = { now: Date.now(), zone: config.zone, demo };
  if (ins.network && ins.device) {
    // The same session rule as every other request, asked here so a signed-out browser never has to call /api/me to
    // find out. Only for a device that passed both checks: a session shown by any other device is a different matter.
    const user = (() => { try { return session(req.node, ins).user; } catch (e) { if (e instanceof HttpError) return null; throw e; } })();
    const deviceLabel = ins.ctx.device!.label;
    return { network: true, device: true, deviceLabel, ...always, session: !!user, me: user ? me(user, deviceLabel) : undefined };
  }
  let ref = 0;
  try { deny(ins, 'Opened the app'); } catch (e) { ref = Number((e as HttpError).extra.ref); }
  // Demo hosting starts from an empty disk after every stop, and the device list goes with it. A browser that shows an
  // id this server has never held is told so, and registers again by itself with the reviewer code it is offered
  // anyway. A device a manager revoked still has its row, so it is never called forgotten and stays out. Demo only.
  const id = ins.deviceId || '';
  const forgotten = config.demo && !!id && id.length <= 64 && !get('SELECT 1 FROM devices WHERE id=?', id) ? true : undefined;
  return { network: ins.network, device: ins.device, ip: ins.ctx.ip, ref, at: Date.now(), ...always, session: false, forgotten };
});

on('POST', '/api/gate/enrol', { gate: 'open' }, (req) => {
  const ins = req.inspection!;
  const label = str(req.body.label, 40) || 'Office device';
  if (ins.network && ins.device) return { deviceId: ins.ctx.device!.id, label: ins.ctx.device!.label }; // nothing to do, and nothing to count
  // The key is checked before anything else, so a call that cannot register a device changes nothing at all.
  const jwk = req.body.publicKey;
  let key = '';
  if (!ins.device) {
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || jwk.d) throw new HttpError(400, 'bad_key');
    key = JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y });
    try { createPublicKey({ key: JSON.parse(key), format: 'jwk' }); } catch { throw new HttpError(400, 'bad_key'); }
  }
  const entered = str(req.body.code, 40).toUpperCase();
  enrolTry(req.ctx.ip, entered); // an address that has sent too many wrong codes is refused before this one is looked at
  const code = get<any>('SELECT * FROM enrol_codes WHERE code_hash=?', sha256(entered));
  if (!code || (code.expires_at && code.expires_at < Date.now()) || code.uses_left === 0) {
    enrolRefused(req.ctx.ip);
    audit(req.ctx, 'device.enrol', { detail: 'Wrong or expired enrolment code', blocked: true, actor: 'Unregistered device' });
    throw new HttpError(403, 'bad_code');
  }
  if (!ins.network && !code.adds_network) {
    enrolRefused(req.ctx.ip);
    audit(req.ctx, 'device.enrol', { detail: 'Outside the office network', blocked: true, actor: 'Unregistered device' });
    throw new HttpError(403, 'outside_network');
  }
  enrolAccepted(req.ctx.ip);
  // One transaction: the use is spent, the network is added and the device is registered together, or none of it happens.
  return tx(() => {
    if (code.uses_left != null && !run('UPDATE enrol_codes SET uses_left=uses_left-1 WHERE code_hash=? AND uses_left>0', code.code_hash).changes) throw new HttpError(403, 'bad_code');
    if (!ins.network) {
      // On the hosted demo the address joins the short list of reviewer addresses, which empties itself; when that list
      // is full the device is registered all the same, because a registered device is let in from any address there.
      let listed = true;
      if (config.demoRoaming) listed = listReviewerAddress(req.ctx.ip, `Added with code "${code.label}"`);
      else {
        run('INSERT OR IGNORE INTO networks(cidr,label,added_by,added_at) VALUES(?,?,?,?)', networkOf(req.ctx.ip), `Added with code "${code.label}"`, code.created_by, Date.now());
        forgetCidrs();
      }
      req.ctx.office = true;
      if (listed) audit(req.ctx, 'network.add', { detail: `${req.ctx.ip} · code "${code.label}"`, actor: 'Enrolment code' });
    }
    if (ins.device) return { deviceId: ins.ctx.device!.id, label: ins.ctx.device!.label };
    const id = newId('dev');
    run('INSERT INTO devices(id,label,public_key,enrolled_by,enrolled_at,user_agent) VALUES(?,?,?,?,?,?)', id, label, key, code.created_by, Date.now(), str(req.node.headers['user-agent'], 200));
    audit({ ...req.ctx, device: { id, label } }, 'device.enrol', { type: 'device', id, name: label, detail: `Code "${code.label}"`, actor: 'Enrolment code' });
    return { deviceId: id, label };
  });
});

// ── Sign-in ──────────────────────────────────────────────────────────────────────────────────────────────────────
// What a sign-in with an unknown email is checked against. Made from random bytes, so nothing is hashed at start.
const DECOY = decoyHash();
const me = (u: any, deviceLabel: string) => ({ id: u.id, name: u.name, email: u.email, role: u.role, team: u.team, desk: u.desk, presence: u.presence, device: deviceLabel, demo: config.demo });

on('POST', '/api/auth/login', { gate: 'device' }, async (req) => {
  const email = normEmail(str(req.body.email, 120));
  const known = get<{ id: string; pass_hash: string }>('SELECT id, pass_hash FROM users WHERE email=?', email);
  const attempt = signInTry(req.ctx, email, known);
  // The hash runs off the main thread, so everyone else is still answered while it works. An unknown email costs the
  // same hash as a known one.
  let right: boolean | undefined; // stays undefined when the server was too busy to check it, which is not a failed try
  try { right = (await checkPasswordAsync(str(req.body.password, 200), known ? known.pass_hash : DECOY)) && !!known; } finally { attempt.checked(right); }
  if (!right) {
    audit(req.ctx, 'auth.signin', { detail: 'Wrong email or password', blocked: true, actor: email || 'Unknown' });
    throw new HttpError(401, 'bad_credentials');
  }
  // Read after the check, not before it: the check takes a moment and the account may have been paused meanwhile.
  const u = get<any>('SELECT * FROM users WHERE id=?', known!.id);
  if (!u) throw new HttpError(401, 'bad_credentials');
  demoAutoResume(u);
  if (u.status === 'paused') {
    audit({ ...req.ctx, user: u }, 'auth.signin', { detail: 'Account is paused', blocked: true });
    throw new HttpError(423, 'paused');
  }
  const liftsAt = heldUntil(u.id, req.ctx.device!.id);
  if (liftsAt) {
    audit({ ...req.ctx, user: u }, 'auth.signin', { detail: 'Account is paused on this device', blocked: true });
    throw new HttpError(423, 'paused', { liftsAt });
  }
  if (u.status !== 'active') {
    audit({ ...req.ctx, user: u }, 'auth.signin', { detail: 'Account is deactivated', blocked: true });
    throw new HttpError(403, 'deactivated');
  }
  attempt.signedIn();
  const t = token();
  const now = Date.now();
  run('INSERT INTO sessions(id,user_id,device_id,created_at,expires_at,last_at) VALUES(?,?,?,?,?,?)', sha256(t), u.id, req.ctx.device!.id, now, now + config.sessionMs, now);
  const secure = req.node.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  req.res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionMs / 1000}${secure}`);
  audit({ ...req.ctx, user: u }, 'auth.signin');
  markPresent(u.id, now);
  return me(u, req.ctx.device!.label);
});

on('POST', '/api/auth/logout', (req) => {
  run('DELETE FROM sessions WHERE id=?', req.sid);
  req.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  audit(req.ctx, 'auth.signout');
  dropDevice(req.ctx.device!.id); // a browser has one session at a time, so its live streams end with it
});

on('GET', '/api/me', (req) => {
  const u = req.user;
  const waiting = get<{ n: number }>('SELECT COUNT(*) n FROM students WHERE owner_id=? AND waiting_since IS NOT NULL AND lost_at IS NULL', u.id)!.n;
  const due = get<{ n: number }>("SELECT COUNT(*) n FROM students WHERE owner_id=? AND waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled' AND lost_at IS NULL", u.id, dayStart() + DAY)!.n;
  const alerts = u.role === 'counsellor' ? 0 : openAlerts(u).length;
  return {
    ...me(u, req.ctx.device!.label),
    counts: { today: waiting + due, alerts, notices: unreadNotices(u.id), messages: unreadMessages(u.id), escalations: waitingOnMe(u) },
    channels: extraChannels().map((c) => ({ id: c.id, label: c.label })),
  };
});

on('POST', '/api/me/presence', (req) => {
  const p = ['available', 'away'].includes(req.body.presence) ? req.body.presence : 'available';
  run('UPDATE users SET presence=? WHERE id=?', p, req.user.id);
  publish('queue', {});
});

// ── Today: the counsellor's queue ────────────────────────────────────────────────────────────────────────────────
// One day's bookings are a short list however large the office is, so every statement that reads them starts from
// the bookings and looks up each one's student. CROSS JOIN fixes that order: with an index on bookings by student,
// SQLite would otherwise walk every student in scope to find a handful of rows. Bookings that start at the same
// time are listed in the order they were made.
const dayBookings = 'appointments a CROSS JOIN students s ON s.id=a.student_id';

on('GET', '/api/today', (req) => {
  const id = req.user.id;
  const end = dayStart() + DAY;
  // A manager owns no students, so their day is the office's: who has waited longest and which follow-ups are overdue, with the owner named.
  const office = req.user.role === 'manager';
  const from = 'SELECT s.*, o.name owner_name FROM students s LEFT JOIN users o ON o.id=s.owner_id';
  const who = office ? '1=1' : 's.owner_id=?';
  const mine = office ? [] : [id];
  const cap = office ? 20 : 60;
  const waiting = all<Student>(`${from} WHERE ${who} AND s.waiting_since IS NOT NULL AND s.lost_at IS NULL ORDER BY s.waiting_since LIMIT ${cap}`, ...mine);
  const due = all<Student>(`${from} WHERE ${who} AND s.waiting_since IS NULL AND s.next_due_at<? AND s.stage<>'Enrolled' AND s.lost_at IS NULL ORDER BY s.next_due_at LIMIT ${cap}`, ...mine, office ? Date.now() : end);
  const fresh = office ? [] : all<Student>(`${from} WHERE s.owner_id=? AND s.stage='New' AND s.waiting_since IS NULL AND s.first_out_at IS NULL AND s.lost_at IS NULL AND (s.next_due_at IS NULL OR s.next_due_at>=?) ORDER BY s.created_at DESC LIMIT 60`, id, end);
  const schedule = all<any>(
    `SELECT a.id,a.kind,a.start_at startAt,a.minutes,a.status,a.student_id studentId,s.name,${office ? 'o.name' : 'NULL'} ownerName FROM ${dayBookings} LEFT JOIN users o ON o.id=a.owner_id
      WHERE ${office ? '1=1' : 'a.owner_id=?'} AND a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' AND ${scope(req.user).sql} ORDER BY a.start_at, a.rowid`, ...mine, dayStart(), end, ...scope(req.user).params);
  auditOnce(req.ctx, 'queue.view', 'today', { detail: `${waiting.length + due.length + fresh.length} students${office ? ', office-wide' : ''}` });
  return { office, waiting: waiting.map(row), due: due.map(row), fresh: fresh.map(row), schedule };
});

/** A write that carries a `once` key is carried out a single time for the same person and address: a second click, or a
 *  retry after a slow answer, gets the first answer back and nothing is recorded twice. The address is compared with
 *  its escapes read (stu%5F1 is stu_1), the way the router read it to find the record; the router has already refused
 *  a path with an escape that cannot be read, so reading it here cannot fail. */
const single = <T>(req: Req, make: () => T): T => once(req.user.id, `${req.method} ${decodeURIComponent(req.path)}`, req.body.once, make);

/**
 * Timeline entries in someone's scope, for counting what happened lately. With `byTime` the entries of the period are
 * found first and each is then checked against the scope; without it the person's students are found first and their
 * entries after. A manager's scope is everyone, so no student is looked up at all.
 */
const entriesIn = (u: Req['user'], byTime: boolean) => (u.role === 'manager' ? 'interactions i' : `interactions i ${byTime ? 'CROSS JOIN' : 'JOIN'} students s ON s.id=i.student_id`);

/**
 * The overview: a few counts for the first screen, in the caller's own scope (a counsellor's students, a team lead's
 * team, the whole office for a manager). Counts only: no names, no contact details.
 */
on('GET', '/api/overview', (req) => {
  const u = req.user;
  const sc = scope(u);
  const now = Date.now();
  const today = dayStart();
  const first = today - 13 * DAY; // the chart shows the last 14 days
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const live = 's.waiting_since IS NOT NULL AND s.lost_at IS NULL';
  const due = "s.waiting_since IS NULL AND s.next_due_at<? AND s.stage<>'Enrolled' AND s.lost_at IS NULL";
  // One pass over the students in scope gives every count on the screen. The rows come back grouped by stage and by
  // the day the student was added (0 to 13 across the chart, -1 for anyone added before it) and are added up below.
  type Count = 'n' | 'active' | 'waiting' | 'dueToday' | 'overdue' | 'open' | 'enrolled' | 'new7' | 'prev7' | 'unassigned';
  type Group = { stage: string; day: number; oldest: number | null } & Record<Count, number | null>;
  const groups = all<Group>(
    `SELECT s.stage, CASE WHEN s.created_at>=? THEN CAST((s.created_at-?)/? AS INTEGER) ELSE -1 END day, COUNT(*) n,
            SUM(s.lost_at IS NULL) active, SUM(${live}) waiting, MIN(CASE WHEN ${live} THEN s.waiting_since END) oldest,
            SUM(${due}) dueToday, SUM(${due}) overdue, SUM(s.stage<>'Enrolled' AND s.lost_at IS NULL) open,
            SUM(s.enrolled_at>=?) enrolled, SUM(s.created_at>=?) new7, SUM(s.created_at>=? AND s.created_at<?) prev7,
            SUM(s.owner_id IS NULL AND s.lost_at IS NULL) unassigned
       FROM students s WHERE ${sc.sql} GROUP BY 1, 2`,
    first, first, DAY, today + DAY, today, monthStart, now - 7 * DAY, now - 14 * DAY, now - 7 * DAY, ...sc.params);
  const sum = (k: Count, only?: (g: Group) => boolean) => groups.reduce((n, g) => (!only || only(g) ? n + (g[k] || 0) : n), 0);
  const oldest = groups.reduce<number | null>((t, g) => (g.oldest !== null && (t === null || g.oldest < t) ? g.oldest : t), null);
  const sessions = all<{ startAt: number }>(
    `SELECT a.start_at startAt FROM ${dayBookings} WHERE ${sc.sql} AND ${u.role === 'counsellor' ? 'a.owner_id=? AND' : ''} a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' ORDER BY a.start_at, a.rowid`,
    ...sc.params, ...(u.role === 'counsellor' ? [u.id] : []), today, today + DAY);
  const byChannel = new Map(all<{ channel: string; n: number }>(
    // A team is most of the office, so a week of entries is the shorter list to start from; a counsellor's own students are few.
    `SELECT i.channel, COUNT(*) n FROM ${entriesIn(u, u.role === 'lead')} WHERE i.at>=? AND i.direction<>'internal' AND i.kind<>'system' AND ${sc.sql} GROUP BY i.channel`, now - 7 * DAY, ...sc.params).map((r) => [r.channel, r.n]));
  const out: Record<string, unknown> = {
    role: u.role,
    zone: config.zone, // the days below are office days; the chart labels them in office time
    waiting: sum('waiting'), oldestWaitMs: oldest ? now - oldest : null,
    dueToday: sum('dueToday'), overdue: sum('overdue'),
    sessionsToday: sessions.length, nextSessionAt: sessions.find((s) => s.startAt >= now)?.startAt || null,
    open: sum('open'), enrolled: sum('enrolled'),
    new7: sum('new7'), prev7: sum('prev7'),
    stages: STAGES.map((stage) => ({ stage, n: sum('active', (g) => g.stage === stage) })),
    days: Array.from({ length: 14 }, (_, i) => ({ day: first + i * DAY, n: sum('n', (g) => g.day === i) })),
    channels: [...CHANNELS, ...extraChannels().map((c) => c.id)].map((channel) => ({ channel, n: byChannel.get(channel) || 0 })),
  };
  if (u.role !== 'counsellor') {
    const team = u.role === 'lead' ? [u.team || ''] : [];
    // Two standing reports: where the last 30 days' leads came from and how many of them enrolled, and why students were lost.
    out.sources = all<{ source: string; n: number; enrolled: number }>(
      `SELECT COALESCE(NULLIF(s.source,''),'Not recorded') source, COUNT(*) n, COALESCE(SUM(s.stage='Enrolled'),0) enrolled FROM students s WHERE ${sc.sql} AND s.created_at>=? GROUP BY 1 ORDER BY n DESC, source LIMIT 6`, ...sc.params, now - 30 * DAY);
    out.lost = all<{ reason: string; n: number }>(
      `SELECT COALESCE(NULLIF(s.lost_reason,''),'No reason given') reason, COUNT(*) n FROM students s WHERE ${sc.sql} AND s.lost_at>=? GROUP BY 1 ORDER BY n DESC, reason LIMIT 6`, ...sc.params, now - 30 * DAY);
    out.unassigned = sum('unassigned');
    if (u.role === 'manager') out.summaryDownload = !!limits().summaryDownload;
    out.fees = get<{ n: number | null }>(`SELECT SUM(p.amount) n FROM payments p JOIN students s ON s.id=p.student_id WHERE ${sc.sql} AND p.voided_at IS NULL AND p.at>=?`, ...sc.params, monthStart)!.n || 0;
    out.people = all<{ id: string; name: string; open: number; waiting: number }>(
      `SELECT p.id, p.name, COALESCE(SUM(s.stage<>'Enrolled' AND s.lost_at IS NULL), 0) open, COALESCE(SUM(s.waiting_since IS NOT NULL AND s.lost_at IS NULL), 0) waiting
         FROM users p LEFT JOIN students s ON s.owner_id=p.id WHERE p.role IN('counsellor','lead') AND p.status<>'off' ${team.length ? 'AND p.team=?' : ''} GROUP BY p.id ORDER BY open DESC, p.name LIMIT 8`, ...team);
    // What the access log shows for today, in the same scope the caller reads that log in.
    const who = u.role === 'lead' ? "AND (a.actor_id IS NULL OR a.role='manager' OR a.actor_id IN (SELECT id FROM users WHERE team=?))" : '';
    const logged = get<{ blocked: number | null; reveals: number | null }>(
      `SELECT SUM(a.result='blocked') blocked, SUM(a.action='contact.reveal' AND a.result='allowed') reveals FROM audit a WHERE a.at>=? ${who}`, today, ...team)!;
    out.security = {
      blocked: logged.blocked || 0, reveals: logged.reveals || 0, paused: openAlerts(u).length,
      devices: u.role === 'manager' ? get<{ n: number }>("SELECT COUNT(*) n FROM devices WHERE status='active'")!.n : null,
    };
  }
  return out;
});

// ── Students ─────────────────────────────────────────────────────────────────────────────────────────────────────
on('GET', '/api/students', (req) => {
  const u = req.user;
  const q = str(req.query.get('q'), 60);
  const filter = req.query.get('filter') || 'all';
  const stage = str(req.query.get('stage'), 20);
  const course = str(req.query.get('course'), 40);
  const college = str(req.query.get('college'), 60);
  const page = Math.max(1, Math.min(400, Math.floor(Number(req.query.get('page'))) || 1)); // a whole page: "1.5" would ask the database for half a row
  const sc = scope(u);
  const where = [sc.sql];
  const params: (string | number)[] = [...sc.params];
  if (q) {
    // A full number finds its student through the keyed index. Partial numbers cannot be searched, by design.
    // It is found however it was typed: with +91, 0091 or a leading 0, with spaces, dashes or brackets.
    const digits = /^[\d\s()+.-]+$/.test(q) ? tenDigits(q) : '';
    if (digits.length === 10) (where.push('s.phone_idx=?'), params.push(blind(digits)));
    else (where.push('s.name LIKE ?'), params.push(`%${q.replace(/[%_]/g, '')}%`));
  }
  if (filter === 'mine') (where.push('s.owner_id=?'), params.push(u.id));
  if (filter === 'unassigned') where.push('s.owner_id IS NULL');
  if (stage === 'Lost') where.push('s.lost_at IS NOT NULL');
  else if (STAGES.includes(stage)) (where.push('s.stage=? AND s.lost_at IS NULL'), params.push(stage));
  if (course) (where.push('s.course=?'), params.push(course));
  // "College" finds a student either by the college they asked about or the one their counsellor advised.
  if (college) (where.push('(s.college=? OR s.college_advised=?)'), params.push(college, college));
  const w = where.join(' AND ');

  guardListViews(req.ctx);
  const size = limits().pageSize;
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM students s WHERE ${w}`, ...params)!.n;
  const rows = all<Student>(
    `SELECT s.*, o.name owner_name FROM students s LEFT JOIN users o ON o.id=s.owner_id WHERE ${w}
      ORDER BY COALESCE(s.last_contact_at, s.created_at) DESC LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size);
  const what = [filter !== 'all' && filter, stage, course, college].filter(Boolean).join(', ');
  // The log records that a search was made, never the number or address that was typed into it.
  // A page or a term is logged, and counted, once per viewing window: a screen that reloads itself is not paging.
  if (q) logSearch(req.sid, q, what, page, (action) => auditOnce(req.ctx, action, `${q}|${what}|${page}`, { detail: `"${redact(q)}" · ${total} results` }, config.viewWindowMs));
  else auditOnce(req.ctx, 'students.list', `${what}|${page}`, { detail: `Page ${page}${what ? ` · ${what}` : ''} · ${rows.length} rows` }, config.viewWindowMs);
  return { total, page, pages: Math.max(1, Math.ceil(total / size)), rows: rows.map(row), courses: courseList(), colleges: collegeList(), assignees: assignable(u) };
});

// ── Walk-ins ─────────────────────────────────────────────────────────────────────────────────────────────────────
// Whoever meets a visitor registers the visit. The list is today only and follows the same scope as every other
// screen: a counsellor's own students, a team lead's team, a manager's office. No number is ever shown back.
const myVisit = (id: string, userId: string) => get<any>(
  `SELECT i.id, i.at, i.body, i.student_id FROM interactions i WHERE i.id=? AND i.channel='walkin' AND i.kind='visit' AND i.actor_id=? AND i.at>=?`, id, userId, dayStart());
/** A walk-in's details can be corrected only while the record is still today's own walk-in entry. */
const freshWalkin = (s: Student) => s.source === 'Walk-in' && s.created_at >= dayStart();

on('GET', '/api/walkins/today', (req) => {
  const start = dayStart();
  const sc = scope(req.user);
  const rows = all<any>(
    `SELECT i.id, i.at, i.body reason, i.actor_id actorId, s.id studentId, s.name, s.course, s.college, o.name ownerName, (${sc.sql}) mine,
            (s.source='Walk-in' AND s.created_at>=?) fresh
       FROM interactions i JOIN students s ON s.id=i.student_id LEFT JOIN users o ON o.id=s.owner_id
      WHERE i.channel='walkin' AND i.kind='visit' AND i.at>=? AND (i.actor_id=? OR ${sc.sql}) ORDER BY i.at DESC, i.rowid DESC LIMIT 50`,
    ...sc.params, start, start, req.user.id, ...sc.params)
    // A visit added to a record this person cannot open is listed without the name or the course on that record.
    .map((r) => (r.mine
      ? { id: r.id, at: r.at, reason: redact(r.reason || ''), studentId: r.studentId, name: r.name, course: r.course, college: r.college, ownerName: r.ownerName, editable: r.actorId === req.user.id, fresh: !!r.fresh }
      : { id: r.id, at: r.at, reason: redact(r.reason || ''), studentId: null, name: null, course: null, college: null, ownerName: null, editable: false, fresh: false }));
  const expected = all<any>(
    `SELECT a.id, a.start_at at, a.minutes, s.id studentId, s.name, s.course, o.name ownerName,
            EXISTS(SELECT 1 FROM interactions i WHERE i.student_id=s.id AND i.channel='walkin' AND i.at>=?) arrived
       FROM ${dayBookings} LEFT JOIN users o ON o.id=a.owner_id
      WHERE a.kind='visit' AND a.status IN('booked','tentative','done') AND a.start_at>=? AND a.start_at<? AND ${sc.sql} ORDER BY a.start_at, a.rowid LIMIT 40`, start, start, start + DAY, ...sc.params)
    .map((r) => ({ ...r, arrived: !!r.arrived }));
  // A week's walk-ins are a handful of rows, so they are found by time for everyone.
  const week = get<{ n: number }>(`SELECT COUNT(*) n FROM ${entriesIn(req.user, true)} WHERE i.channel='walkin' AND i.kind='visit' AND i.at>=? AND ${sc.sql}`, start - 6 * DAY, ...sc.params)!.n;
  auditOnce(req.ctx, 'walkin.view', 'today', { detail: `${rows.length} walk-ins, ${expected.length} booked visits today` });
  return { rows, expected, week, courses: courseList(), colleges: collegeList() };
});

/** A booked visitor is marked as arrived in one click: the visit lands on the timeline and the counsellor is told. */
on('POST', '/api/walkins/arrive/:id', (req) => {
  const start = dayStart();
  const a = get<any>("SELECT a.*, s.name FROM appointments a JOIN students s ON s.id=a.student_id WHERE a.id=? AND a.kind='visit' AND a.start_at>=? AND a.start_at<?", req.params.id, start, start + DAY);
  const s = a && findStudent(a.student_id);
  if (!a || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  return single(req, () => {
    // Already here, by a second click or a colleague at the other desk: nothing is added, and the answer says so.
    // The test is the one the list uses to show "Arrived".
    if (get("SELECT 1 FROM interactions WHERE student_id=? AND channel='walkin' AND at>=? LIMIT 1", s.id, start)) return { ok: true, arrived: true, already: true };
    tx(() => {
      addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: 'Arrived for the booked campus visit', status: 'completed', actorId: req.user.id, quiet: true });
      audit(req.ctx, 'walkin.arrive', { type: 'student', id: s.id, name: a.name, detail: 'Booked campus visit' });
    });
    tellStudent(s.id);
    publish('queue', {});
    return { ok: true, arrived: true, already: false };
  });
});

/** Correcting a walk-in entered today. A new number can be typed over the old one; the old one is never shown back. */
on('PATCH', '/api/walkins/visits/:id', (req) => {
  const v = myVisit(req.params.id, req.user.id);
  const s = v && findStudent(v.student_id);
  if (!v || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  const b = req.body;
  // Everything is read and checked before anything is written: a correction that is refused changes nothing.
  const purpose = redact(typed(b.purpose, 500, 'purpose'));
  const sent = (k: string) => typeof b[k] === 'number' || (typeof b[k] === 'string' && b[k].trim() !== '');
  const fresh = freshWalkin(s);
  if (!fresh && ['name', 'course', 'college', 'phone'].some(sent)) throw new HttpError(409, 'not_yours_to_edit');
  const set: Record<string, string | null> = {}; // column → new value
  const changed: string[] = [];
  if (purpose && purpose !== v.body) changed.push('reason');
  const name = typed(b.name, 80, 'name');
  if (fresh) {
    if (/\p{Nd}{4,}/u.test(name.replace(/[^\p{L}\p{Nd}]/gu, ''))) throw new HttpError(400, 'name_required'); // a number is not a name
    if (name.length >= 2 && name !== s.name) (set.name = name, changed.push('name'));
    const course = typeof b.course === 'string' ? knownCourse(typed(b.course, 60, 'course')) : (s.course || '');
    if (course !== (s.course || '')) (set.course = course || null, changed.push('course'));
    const college = typeof b.college === 'string' ? knownCollege(typed(b.college, 60, 'college')) : (s.college || '');
    if (college !== (s.college || '')) (set.college = college || null, changed.push('college'));
    if (sent('phone')) rateLimit(`create:${viewerKey(req.ctx)}`, 30, 10 * 60_000); // the same ceiling as new entries, so a correction cannot be used to test numbers
    const phone = mobile(b.phone);
    if (phone) {
      const other = get<{ id: string }>('SELECT id FROM students WHERE phone_idx=?', blind(phone));
      if (other && other.id !== s.id) throw new HttpError(409, 'phone_on_file');
      if (!other) (set.phone_enc = seal(phone), set.phone_idx = blind(phone), set.phone_mask = maskPhone(phone), changed.push('mobile number'));
    }
  }
  if (changed.length) {
    tx(() => {
      if (changed.includes('reason')) run('UPDATE interactions SET body=? WHERE id=?', purpose, v.id);
      for (const [col, value] of Object.entries(set)) run(`UPDATE students SET ${col}=? WHERE id=?`, value, s.id);
      audit(req.ctx, 'walkin.edit', { type: 'student', id: s.id, name: set.name || s.name, detail: `Corrected the ${changed.join(', ')}` });
    });
    forgetCatalog();
    tellStudent(s.id);
    publish('queue', {});
  }
  return { changed };
});

on('GET', '/api/students/:id', (req) => {
  const s = load(req);
  guardStudentView(req.ctx, s);
  // "Show earlier" on a record that is already open: the page of the timeline before the entry it names, and nothing else.
  const before = str(req.query.get('before'), 40);
  if (before) { const older = timeline(s.id, before); return { timeline: older.rows, earlier: older.earlier }; }
  const page = timeline(s.id);
  // Bounded above as well: a booking stored with an impossible time must not be the reason a record cannot be opened.
  const upcoming = all<any>("SELECT id,kind,start_at startAt,minutes,status,place FROM appointments WHERE student_id=? AND start_at>? AND start_at<? AND status<>'cancelled' ORDER BY start_at, rowid LIMIT 5", s.id, Date.now() - 3_600_000, Date.now() + 5 * 366 * DAY);
  const viewers = get<{ n: number }>("SELECT COUNT(DISTINCT actor_id) n FROM audit WHERE target_id=? AND action='student.view' AND result='allowed' AND at>?", s.id, Date.now() - 7 * DAY)!.n;
  const chatLive = !!get("SELECT 1 FROM interactions WHERE student_id=? AND channel='chat' AND at>? LIMIT 1", s.id, Date.now() - 30 * 60_000);
  const payments = all<any>('SELECT p.id,p.amount,p.kind,p.mode,p.note,p.at,p.voided_at voidedAt,u.name byName FROM payments p LEFT JOIN users u ON u.id=p.by_id WHERE p.student_id=? ORDER BY p.at DESC', s.id);
  const received = payments.filter((p) => !p.voidedAt).reduce((n, p) => n + p.amount, 0);
  return {
    student: record(s), timeline: page.rows, earlier: page.earlier, upcoming, viewers, chatLive, assignees: assignable(req.user),
    // The call this screen placed to this student, if it is still in progress, so the call bar comes back after a reload.
    call: openCall(s.id, req.user.id, req.ctx.device!.id) || null,
    zone: config.zone, // "Today, 5 PM" and the other next-step choices are office times
    fees: { quoted: s.fee_quoted, received, payments, kinds: PAYMENT_KINDS, modes: PAYMENT_MODES, canVoid: req.user.role === 'manager' },
    courses: courseList(), colleges: collegeList(), lostReasons: LOST_REASONS, escalation: escalationOf(req.user, s),
    reveal: { seconds: limits().revealSeconds, ...(req.user.role === 'manager' ? { can: true, left: null } : req.user.role === 'lead' ? { can: true, left: Math.max(0, limits().leadRevealPerDay - revealsToday(req.user.id)) } : { can: false, left: 0 }) },
  };
});

/** The channels a student agreed to, from a form: known channels only, each once. */
const consentFor = (v: unknown, fallback: string[]): string[] => [...new Set((Array.isArray(v) ? v : fallback).filter((c) => CHANNELS.includes(c)))];

on('POST', '/api/students', (req) => {
  const b = req.body;
  const name = typed(b.name, 80, 'name');
  if (name.length < 2) throw new HttpError(400, 'name_required');
  if (!b.consent) throw new HttpError(400, 'consent_required');
  // A number or an address that was typed but is not one is refused here. Left alone, the student would be saved
  // without it and nobody would know until they tried to ring.
  const phone = mobile(b.phone) || undefined;
  const email = emailTyped(b.email) || undefined;
  const walkin = b.source === 'Walk-in';
  const details = {
    course: knownCourse(typed(b.course, 60, 'course')) || undefined, college: knownCollege(typed(b.college, 60, 'college')) || undefined,
    intake: typed(b.intake, 60, 'intake') || undefined, city: typed(b.city, 60, 'city') || undefined, source: typed(b.source, 40, 'source') || 'Added by staff',
  };
  const purpose = redact(typed(b.purpose, 500, 'purpose')) || 'Visited the campus';
  const channels = consentFor(b.channels, ['call', 'whatsapp', 'sms', 'email']);
  return single(req, () => {
    rateLimit(`create:${viewerKey(req.ctx)}`, 30, 10 * 60_000);
    const match = findByContact(phone, email);
    const visit = (studentId: string, body: string) => addInteraction({ studentId, channel: 'walkin', direction: 'in', kind: 'visit', body, status: 'completed', actorId: req.user.id, quiet: true });
    if (match && !canSee(req.user, match)) {
      // The number or address belongs to a record this person cannot open. They are told it is on file and nothing more:
      // no id, no name. A walk-in is the one case where something is added: the visitor is standing there, so the visit
      // goes on their timeline and their own counsellor is told.
      tx(() => {
        audit(req.ctx, 'student.match', { type: 'student', id: match.id, name: match.name, detail: `${walkin ? 'Walk-in added to' : 'New entry matched'} a record they cannot open` });
        // Fixed wording: someone who cannot open the record cannot put their own text on it.
        if (walkin) visit(match.id, `Walked in. Met by ${req.user.name}.`);
      });
      if (walkin) (tellStudent(match.id), publish('queue', {}));
      return { ok: true, existing: true };
    }
    // The record, its log entry, its owner and the visit are written together: a new student is never left half made.
    const s = tx(() => {
      const made = match || createStudent({
        name, phone, email, ...details, consentChannels: walkin ? [...new Set([...channels, 'walkin'])] : channels,
        ownerId: req.user.role === 'counsellor' ? req.user.id : null,
      });
      if (!match) {
        audit(req.ctx, 'student.create', { type: 'student', id: made.id, name: made.name, detail: made.source });
        if (!made.owner_id) autoAssign(made);
      }
      if (walkin) visit(made.id, purpose);
      return made;
    });
    if (!match) forgetCatalog();
    if (walkin) tellStudent(s.id);
    publish('queue', {});
    return { id: s.id, existing: !!match, assigned: !!findStudent(s.id)?.owner_id };
  });
});

on('PATCH', '/api/students/:id', (req) => {
  const s = load(req);
  const b = req.body;
  const now = Date.now();
  const target = { type: 'student', id: s.id, name: s.name };
  // Everything is read and checked first. Nothing is written until the whole request is known to be good, so a save
  // that is refused leaves the record exactly as it was and the person can correct the one field and send it again.
  const stage = typeof b.stage === 'string' && STAGES.includes(b.stage) && b.stage !== s.stage ? (b.stage as string) : null;
  const set: Record<string, string | number | null> = {}; // column → new value
  const edited: string[] = []; // what changed, by name; the log does not copy the values
  const done = !!b.done && !!s.next_step;
  if (done) (set.next_step = null, set.next_due_at = null, edited.push('next step done'));
  // A time that was sent must be a real one. One that was not sent means tomorrow for a new step, and no change otherwise.
  const dueAt = absent(b.nextDueAt) ? null : moment(b.nextDueAt, 'nextDueAt', now);
  if (typeof b.nextStep === 'string') {
    const step = typed(b.nextStep, 160, 'nextStep') || null;
    set.next_step = step;
    set.next_due_at = step ? dueAt ?? now + DAY : null;
    edited.push('next step');
  } else if (dueAt !== null && s.next_step && !done) {
    set.next_due_at = dueAt;
    edited.push('due date');
  }
  const fields: Record<string, string> = { course: 'course', intake: 'intake', city: 'city', language: 'language', bestTime: 'best_time', marks: 'marks', college: 'college', collegeAdvised: 'college_advised' };
  const tidy: Record<string, (v: string) => string> = { course: knownCourse, college: knownCollege, collegeAdvised: knownCollege };
  const named: Record<string, string> = { bestTime: 'best time to call', collegeAdvised: 'college advised' };
  for (const [k, col] of Object.entries(fields)) {
    if (typeof b[k] !== 'string') continue;
    const was: string | null = (s as any)[col] ?? null;
    if (b[k].trim() === (was ?? '')) continue; // the form sends every field back; what is already on the record is never refused
    const value = (tidy[k] ? tidy[k](typed(b[k], 60, k)) : typed(b[k], 60, k)) || null;
    if (value === was) continue;
    set[col] = value;
    edited.push(named[k] || k);
  }
  const advised = set.college_advised;
  if (b.feeQuoted !== undefined) {
    const quoted = b.feeQuoted === null || b.feeQuoted === '' ? null : wholeRupees(b.feeQuoted, 0);
    if (quoted !== s.fee_quoted) (set.fee_quoted = quoted, edited.push('fee quoted'));
  }
  // Closing a student as lost keeps the stage they reached, so the office can see where and why admissions fall away.
  const lost = b.lost && !s.lost_at ? { reason: LOST_REASONS.includes(b.lost.reason) ? (b.lost.reason as string) : 'Other', note: typed(b.lost.note, 200, 'note') } : null;
  const reopen = !!b.reopen && !!s.lost_at;
  const line = (body: string) => addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body, actorId: req.user.id, quiet: true });
  return single(req, () => {
    // One save is one transaction: the fields, the timeline lines and the access-log rows all happen, or none of them do.
    tx(() => {
      if (stage) {
        setStage(s.id, stage);
        audit(req.ctx, 'student.stage', { ...target, detail: `${s.stage} → ${stage}` });
      }
      if (done) line(`Done: ${s.next_step}`);
      for (const [col, value] of Object.entries(set)) run(`UPDATE students SET ${col}=? WHERE id=?`, value, s.id);
      if (advised) line(`Advised ${advised}`);
      if (edited.length) audit(req.ctx, 'student.edit', { ...target, detail: `Changed: ${edited.join(', ')}` });
      if (lost) {
        run('UPDATE students SET lost_at=?, lost_reason=?, next_step=NULL, next_due_at=NULL, waiting_since=NULL, waiting_channel=NULL, waiting_text=NULL WHERE id=?', now, lost.reason, s.id);
        run("UPDATE appointments SET status='cancelled' WHERE student_id=? AND start_at>? AND status IN('booked','tentative')", s.id, now);
        line(`Closed as lost: ${lost.reason}${lost.note ? ` · ${lost.note}` : ''}`);
        audit(req.ctx, 'student.lost', { ...target, detail: `${lost.reason} · was at ${s.stage}` });
      }
      if (reopen) {
        run('UPDATE students SET lost_at=NULL, lost_reason=NULL WHERE id=?', s.id);
        line('Reopened');
        audit(req.ctx, 'student.reopen', target);
      }
    });
    forgetCatalog();
    tellStudent(s.id);
    publish('queue', {});
  });
});

// ── What a counsellor does on a record. Every action names the student, never a phone number or an address. ──────
// Sending, calling and starting a video session are carried out by the gateway, which checks consent and logs a refusal.
on('POST', '/api/students/:id/send', (req) => {
  const s = load(req);
  const body = typed(req.body.body, 4000, 'body');
  const subject = typed(req.body.subject, 160, 'subject') || undefined;
  return single(req, () => send(req.ctx, s, str(req.body.channel, 12) as Channel, body, subject));
});

on('POST', '/api/students/:id/note', (req) => {
  const s = load(req);
  const body = typed(req.body.body, 2000, 'body');
  if (!body) throw new HttpError(400, 'empty_message');
  return single(req, () => {
    const id = tx(() => {
      const id = addInteraction({ studentId: s.id, channel: 'note', direction: 'internal', kind: 'note', body, actorId: req.user.id, quiet: true });
      audit(req.ctx, 'note.add', { type: 'student', id: s.id, name: s.name });
      return id;
    });
    tellStudent(s.id);
    return { id };
  });
});

on('POST', '/api/students/:id/call', (req) => {
  const s = load(req);
  const screen = req.ctx.device!.id;
  // One call at a time for a screen and a student: pressing Call again while it is in progress is that same call,
  // with a `once` key or without. The key is not remembered here, since it could only hand back a call that has ended.
  // The same person on another device is another screen: on the public demo that is another visitor, with their own call.
  if (!openCall(s.id, req.user.id, screen)) claimCall(placeCall(req.ctx, s).id, screen);
  return openCall(s.id, req.user.id, screen);
});
on('POST', '/api/calls/:id/end', (req) => {
  const notes = typed(req.body.notes, 2000, 'notes'); // refused before the call is closed, so the notes can be shortened and sent again
  const seconds = num(req.body.seconds);
  return single(req, () => endCall(req.ctx, req.params.id, Number.isFinite(seconds) ? seconds : 0, notes));
});
on('POST', '/api/students/:id/video', (req) => {
  const s = load(req);
  return single(req, () => startVideo(req.ctx, s));
});

on('POST', '/api/students/:id/visit', (req) => {
  const s = load(req);
  const purpose = redact(typed(req.body.purpose, 500, 'purpose')) || 'Visited the campus';
  const length = num(req.body.minutes);
  const minutes = Number.isFinite(length) ? Math.max(0, Math.min(24 * 60, Math.round(length))) : 0; // 0: length not recorded
  return single(req, () => {
    const id = tx(() => {
      const id = addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: purpose, status: 'completed', actorId: req.user.id, meta: { minutes }, quiet: true });
      audit(req.ctx, 'visit.log', { type: 'student', id: s.id, name: s.name });
      return id;
    });
    tellStudent(s.id);
    return { id };
  });
});

/**
 * Seeing a full number or address. A counsellor never can. A team lead can, for a student in their team, up to the daily
 * limit the manager sets. A manager can whenever it is needed. Every reveal needs a stated reason, is written to the
 * access log with that reason, and counts as opening the record, so revealing one record after another pauses the account.
 * A reveal is never treated as a repeat of an earlier one: each look is its own entry in the log.
 */
on('POST', '/api/students/:id/reveal', (req) => {
  const s = load(req);
  const field = req.body.field === 'email' ? 'email' : 'phone';
  const target = { type: 'student', id: s.id, name: s.name };
  const role = req.user.role;
  if (role !== 'manager' && role !== 'lead') {
    audit(req.ctx, 'contact.reveal', { ...target, detail: `Tried to reveal the ${field}`, blocked: true });
    throw new HttpError(403, 'forbidden');
  }
  const reason = typed(req.body.reason, 200, 'reason'); // read after the refusal above, so that attempt is always logged
  if (reason.length < 8) throw new HttpError(400, 'reason_required');
  const perDay = limits().leadRevealPerDay;
  const used = role === 'lead' ? revealsToday(req.user.id) : 0;
  if (role === 'lead' && used >= perDay) {
    audit(req.ctx, 'contact.reveal', { ...target, detail: `Daily limit of ${perDay} reached`, blocked: true });
    throw new HttpError(429, 'reveal_limit');
  }
  const enc = field === 'email' ? s.email_enc : s.phone_enc;
  if (!enc) throw new HttpError(409, 'no_address');
  guardStudentView(req.ctx, s);
  audit(req.ctx, 'contact.reveal', { ...target, detail: `Revealed ${field} · Reason: ${reason}` });
  return { value: unseal(enc), hideAfterMs: limits().revealSeconds * 1000, left: role === 'lead' ? perDay - used - 1 : null };
});

on('POST', '/api/students/:id/consent', (req) => {
  const s = load(req);
  const channels = consentFor(req.body.channels, []);
  tx(() => {
    run('UPDATE students SET consent_channels=?, consent_at=? WHERE id=?', JSON.stringify(channels), Date.now(), s.id);
    audit(req.ctx, 'consent.update', { type: 'student', id: s.id, name: s.name, detail: channels.join(', ') || 'Withdrawn for every channel' });
  });
  tellStudent(s.id);
});

/** Erasure on request (DPDP Act): contact details and message text are removed; the access log keeps that it happened. */
on('POST', '/api/students/:id/erase', { roles: ['manager'] }, (req) => {
  const s = load(req);
  const reason = typed(req.body.reason, 200, 'reason') || 'Erasure request';
  // All of it or none of it: an erasure that stopped half way would leave details behind while looking finished.
  tx(() => {
    run(`UPDATE students SET name='Erased on request', phone_enc=NULL, phone_idx=NULL, phone_mask=NULL, email_enc=NULL, email_idx=NULL, email_mask=NULL,
          city=NULL, marks=NULL, consent_channels='[]', next_step=NULL, next_due_at=NULL, waiting_since=NULL, waiting_text=NULL WHERE id=?`, s.id);
    // The copies of sent messages kept for the provider go too, before the timeline rows they hang from are emptied.
    run("UPDATE outbox SET payload='{}' WHERE interaction_id IN (SELECT id FROM interactions WHERE student_id=?)", s.id);
    run("UPDATE interactions SET body='', meta='{}' WHERE student_id=?", s.id);
    run('DELETE FROM chats WHERE student_id=?', s.id);
    run('UPDATE payments SET note=NULL WHERE student_id=?', s.id);
    run("UPDATE appointments SET status='cancelled' WHERE student_id=? AND start_at>?", s.id, Date.now());
    audit(req.ctx, 'student.erase', { type: 'student', id: s.id, name: 'Erased on request', detail: reason });
  });
  tellStudent(s.id);
});

// ── Fees ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// A payment is recorded against the student by whoever took it. It cannot be edited or deleted; a manager
// can void a wrong entry, and both the entry and the void stay in the access log. Two payments of the same amount
// are two payments (a second instalment is often the same sum); only the same `once` key marks a repeat.
on('POST', '/api/students/:id/payments', (req) => {
  const s = load(req);
  const amount = wholeRupees(req.body.amount, 1);
  const kind = PAYMENT_KINDS.includes(req.body.kind) ? req.body.kind : PAYMENT_KINDS[0];
  const mode = PAYMENT_MODES.includes(req.body.mode) ? req.body.mode : PAYMENT_MODES[0];
  const note = typed(req.body.note, 80, 'note') || null;
  return single(req, () => {
    const id = newId('pay');
    const rupees = `₹${amount.toLocaleString('en-IN')}`;
    tx(() => {
      run('INSERT INTO payments(id,student_id,amount,kind,mode,note,at,by_id) VALUES(?,?,?,?,?,?,?,?)', id, s.id, amount, kind, mode, note, Date.now(), req.user.id);
      addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${kind} received: ${rupees} by ${mode}`, actorId: req.user.id, quiet: true });
      audit(req.ctx, 'payment.record', { type: 'student', id: s.id, name: s.name, detail: `${kind} · ${rupees} · ${mode}` });
    });
    tellStudent(s.id);
    return { id };
  });
});

on('POST', '/api/payments/:id/void', { roles: ['manager'] }, (req) => {
  const reason = typed(req.body.reason, 120, 'reason');
  return single(req, () => {
    const p = get<any>('SELECT * FROM payments WHERE id=? AND voided_at IS NULL', req.params.id);
    const s = p && findStudent(p.student_id);
    if (!p || !s) throw new HttpError(404, 'not_found');
    if (reason.length < 4) throw new HttpError(400, 'reason_required');
    const rupees = `₹${Number(p.amount).toLocaleString('en-IN')}`;
    tx(() => {
      run('UPDATE payments SET voided_at=?, voided_by=? WHERE id=?', Date.now(), req.user.id, p.id);
      addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Payment of ${rupees} voided: ${reason}`, actorId: req.user.id, quiet: true });
      audit(req.ctx, 'payment.void', { type: 'student', id: s.id, name: s.name, detail: `${p.kind} · ${rupees} · ${reason}` });
    });
    tellStudent(s.id);
  });
});
