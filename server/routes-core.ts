// Gate, sign-in, the counsellor's day, student records and everything a counsellor does on one.
import { createPublicKey } from 'node:crypto';
import { audit, type AuditOpts } from './audit.ts';
import { assignable, autoAssign } from './allocate.ts';
import { collegeList, courseList, forgetCatalog, knownCollege, knownCourse, LOST_REASONS, PAYMENT_KINDS, PAYMENT_MODES } from './catalog.ts';
import { config } from './config.ts';
import { blind, checkPassword, hashPassword, maskPhone, newId, normEmail, normPhone, redact, seal, sha256, token, unseal } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { endCall, placeCall, send, startVideo } from './gateway.ts';
import { on, type Req } from './http.ts';
import { limits } from './limits.ts';
import { forgetCidrs, networkOf } from './net.ts';
import { deny, markPresent } from './perimeter.ts';
import { demoAutoResume, guardStudentView, loginAllowed, loginFailed, loginOk, openAlerts, pauseUser, rateLimit, revealsToday } from './policy.ts';
import { publish } from './sse.ts';
import { tellStudent, addInteraction, canSee, createStudent, findByContact, findStudent, record, row, scope, setStage, timeline } from './students.ts';
import { CHANNELS, HttpError, RANK, STAGES, type Channel, type Ctx, type Student } from './types.ts';

import { escalationOf } from './escalate.ts';
import { extraChannels } from './gateway.ts';
import { unreadMessages, unreadNotices, waitingOnMe } from './routes-work.ts';
import { checkPasswordAsync, decoyHash } from './crypto.ts';
import { listReviewerAddress } from './perimeter.ts';
import { enrolAccepted, enrolRefused, enrolTry, guardListViews, heldUntil, logSearch, signInTry, viewerKey } from './policy.ts';
import { dropDevice } from './sse.ts';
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
on('GET', '/api/gate', { gate: 'open' }, (req) => {
  const ins = req.inspection!;
  const demo = config.demo ? { code: config.demoEnrolCode, password: config.demoPassword } : undefined;
  if (ins.network && ins.device) return { network: true, device: true, deviceLabel: ins.ctx.device!.label, demo };
  let ref = 0;
  try { deny(ins, 'Opened the app'); } catch (e) { ref = Number((e as HttpError).extra.ref); }
  return { network: ins.network, device: ins.device, ip: ins.ctx.ip, ref, at: Date.now(), demo };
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
    `SELECT a.id,a.kind,a.start_at startAt,a.minutes,a.status,a.student_id studentId,s.name,${office ? 'o.name' : 'NULL'} ownerName FROM appointments a JOIN students s ON s.id=a.student_id LEFT JOIN users o ON o.id=a.owner_id
      WHERE ${office ? '1=1' : 'a.owner_id=?'} AND a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' AND ${scope(req.user).sql} ORDER BY a.start_at`, ...mine, dayStart(), end, ...scope(req.user).params);
  auditOnce(req.ctx, 'queue.view', 'today', { detail: `${waiting.length + due.length + fresh.length} students${office ? ', office-wide' : ''}` });
  return { office, waiting: waiting.map(row), due: due.map(row), fresh: fresh.map(row), schedule };
});

/**
 * The overview: a few counts for the first screen, in the caller's own scope (a counsellor's students, a team lead's
 * team, the whole office for a manager). Counts only: no names, no contact details.
 */
on('GET', '/api/overview', (req) => {
  const u = req.user;
  const sc = scope(u);
  const now = Date.now();
  const today = dayStart();
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const one = <T = { n: number }>(select: string, where: string, ...p: (string | number)[]) => get<T>(`SELECT ${select} FROM students s WHERE ${sc.sql} AND ${where}`, ...sc.params, ...p)!;
  const count = (where: string, ...p: (string | number)[]) => one('COUNT(*) n', where, ...p).n;
  const wait = one<{ n: number; oldest: number | null }>('COUNT(*) n, MIN(s.waiting_since) oldest', 's.waiting_since IS NOT NULL AND s.lost_at IS NULL');
  const due = "s.waiting_since IS NULL AND s.next_due_at<? AND s.stage<>'Enrolled' AND s.lost_at IS NULL";
  const sessions = all<{ startAt: number }>(
    `SELECT a.start_at startAt FROM appointments a JOIN students s ON s.id=a.student_id WHERE ${sc.sql} AND ${u.role === 'counsellor' ? 'a.owner_id=? AND' : ''} a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' ORDER BY a.start_at`,
    ...sc.params, ...(u.role === 'counsellor' ? [u.id] : []), today, today + DAY);
  const created = all<{ at: number }>(`SELECT s.created_at at FROM students s WHERE ${sc.sql} AND s.created_at>=?`, ...sc.params, today - 13 * DAY);
  const days = Array.from({ length: 14 }, (_, i) => { const day = today - (13 - i) * DAY; return { day, n: created.filter((c) => c.at >= day && c.at < day + DAY).length }; });
  const byStage = new Map(all<{ stage: string; n: number }>(`SELECT s.stage, COUNT(*) n FROM students s WHERE ${sc.sql} AND s.lost_at IS NULL GROUP BY s.stage`, ...sc.params).map((r) => [r.stage, r.n]));
  const byChannel = new Map(all<{ channel: string; n: number }>(
    `SELECT i.channel, COUNT(*) n FROM interactions i JOIN students s ON s.id=i.student_id WHERE ${sc.sql} AND i.at>=? AND i.direction<>'internal' AND i.kind<>'system' GROUP BY i.channel`, ...sc.params, now - 7 * DAY).map((r) => [r.channel, r.n]));
  const out: Record<string, unknown> = {
    role: u.role,
    waiting: wait.n, oldestWaitMs: wait.oldest ? now - wait.oldest : null,
    dueToday: count(due, today + DAY), overdue: count(due, today),
    sessionsToday: sessions.length, nextSessionAt: sessions.find((s) => s.startAt >= now)?.startAt || null,
    open: count("s.stage<>'Enrolled' AND s.lost_at IS NULL"), enrolled: count('s.enrolled_at>=?', monthStart),
    new7: count('s.created_at>=?', now - 7 * DAY), prev7: count('s.created_at>=? AND s.created_at<?', now - 14 * DAY, now - 7 * DAY),
    stages: STAGES.map((stage) => ({ stage, n: byStage.get(stage) || 0 })),
    days,
    channels: [...CHANNELS, ...extraChannels().map((c) => c.id)].map((channel) => ({ channel, n: byChannel.get(channel) || 0 })),
  };
  if (u.role !== 'counsellor') {
    const team = u.role === 'lead' ? [u.team || ''] : [];
    // Two standing reports: where the last 30 days' leads came from and how many of them enrolled, and why students were lost.
    out.sources = all<{ source: string; n: number; enrolled: number }>(
      `SELECT COALESCE(NULLIF(s.source,''),'Not recorded') source, COUNT(*) n, COALESCE(SUM(s.stage='Enrolled'),0) enrolled FROM students s WHERE ${sc.sql} AND s.created_at>=? GROUP BY 1 ORDER BY n DESC, source LIMIT 6`, ...sc.params, now - 30 * DAY);
    out.lost = all<{ reason: string; n: number }>(
      `SELECT COALESCE(NULLIF(s.lost_reason,''),'No reason given') reason, COUNT(*) n FROM students s WHERE ${sc.sql} AND s.lost_at>=? GROUP BY 1 ORDER BY n DESC, reason LIMIT 6`, ...sc.params, now - 30 * DAY);
    out.unassigned = count('s.owner_id IS NULL AND s.lost_at IS NULL');
    if (u.role === 'manager') out.summaryDownload = !!limits().summaryDownload;
    out.fees = get<{ n: number | null }>(`SELECT SUM(p.amount) n FROM payments p JOIN students s ON s.id=p.student_id WHERE ${sc.sql} AND p.voided_at IS NULL AND p.at>=?`, ...sc.params, monthStart)!.n || 0;
    out.people = all<{ id: string; name: string; open: number; waiting: number }>(
      `SELECT p.id, p.name, COALESCE(SUM(s.stage<>'Enrolled' AND s.lost_at IS NULL), 0) open, COALESCE(SUM(s.waiting_since IS NOT NULL AND s.lost_at IS NULL), 0) waiting
         FROM users p LEFT JOIN students s ON s.owner_id=p.id WHERE p.role IN('counsellor','lead') AND p.status<>'off' ${team.length ? 'AND p.team=?' : ''} GROUP BY p.id ORDER BY open DESC, p.name LIMIT 8`, ...team);
    // What the access log shows for today, in the same scope the caller reads that log in.
    const who = u.role === 'lead' ? "AND (a.actor_id IS NULL OR a.role='manager' OR a.actor_id IN (SELECT id FROM users WHERE team=?))" : '';
    const logged = (where: string) => get<{ n: number }>(`SELECT COUNT(*) n FROM audit a WHERE a.at>=? AND ${where} ${who}`, today, ...team)!.n;
    out.security = {
      blocked: logged("a.result='blocked'"), reveals: logged("a.action='contact.reveal' AND a.result='allowed'"), paused: openAlerts(u).length,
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
  const page = Math.max(1, Math.min(400, Number(req.query.get('page')) || 1));
  const sc = scope(u);
  const where = [sc.sql];
  const params: (string | number)[] = [...sc.params];
  if (q) {
    // A full number finds its student through the keyed index. Partial numbers cannot be searched, by design.
    const digits = q.replace(/\D/g, '');
    if (digits.length === 10 && digits.length === q.replace(/[\s+-]/g, '').length) (where.push('s.phone_idx=?'), params.push(blind(digits)));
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
       FROM appointments a JOIN students s ON s.id=a.student_id LEFT JOIN users o ON o.id=a.owner_id
      WHERE a.kind='visit' AND a.status IN('booked','tentative','done') AND a.start_at>=? AND a.start_at<? AND ${sc.sql} ORDER BY a.start_at LIMIT 40`, start, start, start + DAY, ...sc.params)
    .map((r) => ({ ...r, arrived: !!r.arrived }));
  const week = get<{ n: number }>(`SELECT COUNT(*) n FROM interactions i JOIN students s ON s.id=i.student_id WHERE i.channel='walkin' AND i.kind='visit' AND i.at>=? AND ${sc.sql}`, start - 6 * DAY, ...sc.params)!.n;
  auditOnce(req.ctx, 'walkin.view', 'today', { detail: `${rows.length} walk-ins, ${expected.length} booked visits today` });
  return { rows, expected, week, courses: courseList(), colleges: collegeList() };
});

/** A booked visitor is marked as arrived in one click: the visit lands on the timeline and the counsellor is told. */
on('POST', '/api/walkins/arrive/:id', (req) => {
  const a = get<any>("SELECT a.*, s.name FROM appointments a JOIN students s ON s.id=a.student_id WHERE a.id=? AND a.kind='visit' AND a.start_at>=? AND a.start_at<?", req.params.id, dayStart(), dayStart() + DAY);
  const s = a && findStudent(a.student_id);
  if (!a || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  addInteraction({ studentId: a.student_id, channel: 'walkin', direction: 'in', kind: 'visit', body: 'Arrived for the booked campus visit', status: 'completed', actorId: req.user.id });
  audit(req.ctx, 'walkin.arrive', { type: 'student', id: a.student_id, name: a.name, detail: 'Booked campus visit' });
  publish('queue', {});
});

/** Correcting a walk-in entered today. A new number can be typed over the old one; the old one is never shown back. */
on('PATCH', '/api/walkins/visits/:id', (req) => {
  const v = myVisit(req.params.id, req.user.id);
  const s = v && findStudent(v.student_id);
  if (!v || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  const b = req.body;
  const changed: string[] = [];
  const purpose = redact(str(b.purpose, 500));
  if (typeof b.purpose === 'string' && purpose && purpose !== v.body) {
    run('UPDATE interactions SET body=? WHERE id=?', purpose, v.id);
    changed.push('reason');
  }
  const details = ['name', 'course', 'college', 'phone'].some((k) => typeof b[k] === 'string' && b[k].trim());
  if (details && !freshWalkin(s)) throw new HttpError(409, 'not_yours_to_edit');
  if (freshWalkin(s)) {
    const name = str(b.name, 80);
    if (/\p{Nd}{4,}/u.test(name.replace(/[^\p{L}\p{Nd}]/gu, ''))) throw new HttpError(400, 'name_required'); // a number is not a name
    if (name.length >= 2 && name !== s.name) (run('UPDATE students SET name=? WHERE id=?', name, s.id), changed.push('name'));
    if (typeof b.course === 'string' && knownCourse(str(b.course, 40)) !== (s.course || '')) (run('UPDATE students SET course=? WHERE id=?', knownCourse(str(b.course, 40)) || null, s.id), changed.push('course'));
    if (typeof b.college === 'string' && knownCollege(str(b.college, 60)) !== (s.college || '')) (run('UPDATE students SET college=? WHERE id=?', knownCollege(str(b.college, 60)) || null, s.id), changed.push('college'));
    const phone = normPhone(str(b.phone, 20));
    if (str(b.phone, 20)) {
      rateLimit(`create:${req.user.id}`, 30, 10 * 60_000); // the same ceiling as new entries, so a correction cannot be used to test numbers
      if (phone.length !== 10) throw new HttpError(400, 'bad_phone');
      const other = get<{ id: string }>('SELECT id FROM students WHERE phone_idx=?', blind(phone));
      if (other && other.id !== s.id) throw new HttpError(409, 'phone_on_file');
      if (!other) (run('UPDATE students SET phone_enc=?, phone_idx=?, phone_mask=? WHERE id=?', seal(phone), blind(phone), maskPhone(phone), s.id), changed.push('mobile number'));
    }
  }
  if (changed.length) {
    forgetCatalog();
    audit(req.ctx, 'walkin.edit', { type: 'student', id: s.id, name: str(b.name, 80) || s.name, detail: `Corrected the ${changed.join(', ')}` });
    tellStudent(s.id);
    publish('queue', {});
  }
  return { changed };
});

on('GET', '/api/students/:id', (req) => {
  const s = load(req);
  guardStudentView(req.ctx, s);
  const upcoming = all<any>("SELECT id,kind,start_at startAt,minutes,status,place FROM appointments WHERE student_id=? AND start_at>? AND status<>'cancelled' ORDER BY start_at LIMIT 5", s.id, Date.now() - 3_600_000);
  const viewers = get<{ n: number }>("SELECT COUNT(DISTINCT actor_id) n FROM audit WHERE target_id=? AND action='student.view' AND result='allowed' AND at>?", s.id, Date.now() - 7 * DAY)!.n;
  const chatLive = !!get("SELECT 1 FROM interactions WHERE student_id=? AND channel='chat' AND at>? LIMIT 1", s.id, Date.now() - 30 * 60_000);
  const payments = all<any>('SELECT p.id,p.amount,p.kind,p.mode,p.note,p.at,p.voided_at voidedAt,u.name byName FROM payments p LEFT JOIN users u ON u.id=p.by_id WHERE p.student_id=? ORDER BY p.at DESC', s.id);
  const received = payments.filter((p) => !p.voidedAt).reduce((n, p) => n + p.amount, 0);
  return {
    student: record(s), timeline: timeline(s.id), upcoming, viewers, chatLive, assignees: assignable(req.user),
    fees: { quoted: s.fee_quoted, received, payments, kinds: PAYMENT_KINDS, modes: PAYMENT_MODES, canVoid: req.user.role === 'manager' },
    courses: courseList(), colleges: collegeList(), lostReasons: LOST_REASONS, escalation: escalationOf(req.user, s),
    reveal: { seconds: limits().revealSeconds, ...(req.user.role === 'manager' ? { can: true, left: null } : req.user.role === 'lead' ? { can: true, left: Math.max(0, limits().leadRevealPerDay - revealsToday(req.user.id)) } : { can: false, left: 0 }) },
  };
});

on('POST', '/api/students', (req) => {
  const b = req.body;
  const name = str(b.name, 80);
  if (name.length < 2) throw new HttpError(400, 'name_required');
  if (!b.consent) throw new HttpError(400, 'consent_required');
  rateLimit(`create:${req.user.id}`, 30, 10 * 60_000);
  const walkin = b.source === 'Walk-in';
  let s = findByContact(str(b.phone, 20), str(b.email, 120));
  const existing = !!s;
  if (s && !canSee(req.user, s)) {
    // The number or address belongs to a record this person cannot open. They are told it is on file and nothing more:
    // no id, no name. A walk-in is the one case where something is added: the visitor is standing there, so the visit
    // goes on their timeline and their own counsellor is told.
    audit(req.ctx, 'student.match', { type: 'student', id: s.id, name: s.name, detail: `${walkin ? 'Walk-in added to' : 'New entry matched'} a record they cannot open` });
    if (walkin) {
      // Fixed wording: someone who cannot open the record cannot put their own text on it.
      addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: `Walked in. Met by ${req.user.name}.`, status: 'completed', actorId: req.user.id, quiet: true });
      tellStudent(s.id);
      publish('queue', {});
    }
    return { ok: true, existing: true };
  }
  if (!s) {
    const consentChannels = (Array.isArray(b.channels) ? b.channels : ['call', 'whatsapp', 'sms', 'email']).filter((c: string) => CHANNELS.includes(c as Channel));
    s = createStudent({
      name, phone: str(b.phone, 20), email: str(b.email, 120), course: knownCourse(str(b.course, 40)) || undefined, college: knownCollege(str(b.college, 60)) || undefined, intake: str(b.intake, 30) || undefined,
      city: str(b.city, 40) || undefined, source: str(b.source, 40) || 'Added by staff', consentChannels: walkin ? [...new Set([...consentChannels, 'walkin'])] : consentChannels,
      ownerId: req.user.role === 'counsellor' ? req.user.id : null,
    });
    audit(req.ctx, 'student.create', { type: 'student', id: s.id, name: s.name, detail: s.source });
    if (!s.owner_id) autoAssign(s);
    forgetCatalog();
  }
  if (walkin) addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: redact(str(b.purpose, 500)) || 'Visited the campus', status: 'completed', actorId: req.user.id });
  publish('queue', {});
  return { id: s.id, existing };
});

on('PATCH', '/api/students/:id', (req) => {
  const s = load(req);
  const b = req.body;
  if (typeof b.stage === 'string' && STAGES.includes(b.stage) && b.stage !== s.stage) {
    setStage(s.id, b.stage);
    audit(req.ctx, 'student.stage', { type: 'student', id: s.id, name: s.name, detail: `${s.stage} → ${b.stage}` });
  }
  const edited: string[] = []; // what changed, by name; the log does not copy the values
  if (b.done && s.next_step) {
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Done: ${s.next_step}`, actorId: req.user.id, quiet: true });
    run('UPDATE students SET next_step=NULL, next_due_at=NULL WHERE id=?', s.id);
    edited.push('next step done');
  }
  if (typeof b.nextStep === 'string') {
    const due = Number(b.nextDueAt) || Date.now() + DAY;
    run('UPDATE students SET next_step=?, next_due_at=? WHERE id=?', str(b.nextStep, 160) || null, str(b.nextStep, 160) ? due : null, s.id);
    edited.push('next step');
  } else if (b.nextDueAt && s.next_step) {
    run('UPDATE students SET next_due_at=? WHERE id=?', Number(b.nextDueAt), s.id);
    edited.push('due date');
  }
  const fields: Record<string, string> = { course: 'course', intake: 'intake', city: 'city', language: 'language', bestTime: 'best_time', marks: 'marks', college: 'college', collegeAdvised: 'college_advised' };
  const tidy: Record<string, (v: string) => string> = { course: knownCourse, college: knownCollege, collegeAdvised: knownCollege };
  const named: Record<string, string> = { bestTime: 'best time to call', collegeAdvised: 'college advised' };
  for (const [k, col] of Object.entries(fields)) {
    if (typeof b[k] !== 'string') continue;
    const value = (tidy[k] ? tidy[k](str(b[k], 60)) : str(b[k], 60)) || null;
    if (value === ((s as any)[col] ?? null)) continue;
    run(`UPDATE students SET ${col}=? WHERE id=?`, value, s.id);
    edited.push(named[k] || k);
  }
  if (typeof b.collegeAdvised === 'string' && knownCollege(str(b.collegeAdvised, 60)) && knownCollege(str(b.collegeAdvised, 60)) !== s.college_advised) {
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Advised ${knownCollege(str(b.collegeAdvised, 60))}`, actorId: req.user.id, quiet: true });
  }
  if (b.feeQuoted !== undefined) {
    const fee = Math.round(Number(b.feeQuoted));
    if (b.feeQuoted !== null && b.feeQuoted !== '' && !(fee >= 0 && fee <= 50_000_000)) throw new HttpError(400, 'bad_amount');
    const quoted = b.feeQuoted === null || b.feeQuoted === '' ? null : fee;
    if (quoted !== s.fee_quoted) (run('UPDATE students SET fee_quoted=? WHERE id=?', quoted, s.id), edited.push('fee quoted'));
  }
  if (edited.length) audit(req.ctx, 'student.edit', { type: 'student', id: s.id, name: s.name, detail: `Changed: ${edited.join(', ')}` });
  // Closing a student as lost keeps the stage they reached, so the office can see where and why admissions fall away.
  if (b.lost && !s.lost_at) {
    const reason = LOST_REASONS.includes(b.lost.reason) ? b.lost.reason : 'Other';
    const note = str(b.lost.note, 200);
    run('UPDATE students SET lost_at=?, lost_reason=?, next_step=NULL, next_due_at=NULL, waiting_since=NULL, waiting_channel=NULL, waiting_text=NULL WHERE id=?', Date.now(), reason, s.id);
    run("UPDATE appointments SET status='cancelled' WHERE student_id=? AND start_at>? AND status IN('booked','tentative')", s.id, Date.now());
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Closed as lost: ${reason}${note ? ` · ${note}` : ''}`, actorId: req.user.id, quiet: true });
    audit(req.ctx, 'student.lost', { type: 'student', id: s.id, name: s.name, detail: `${reason} · was at ${s.stage}` });
  }
  if (b.reopen && s.lost_at) {
    run('UPDATE students SET lost_at=NULL, lost_reason=NULL WHERE id=?', s.id);
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: 'Reopened', actorId: req.user.id, quiet: true });
    audit(req.ctx, 'student.reopen', { type: 'student', id: s.id, name: s.name });
  }
  forgetCatalog();
  tellStudent(s.id);
  publish('queue', {});
});

// ── What a counsellor does on a record. Every action names the student, never a phone number or an address. ──────
on('POST', '/api/students/:id/send', (req) => send(req.ctx, load(req), str(req.body.channel, 12) as Channel, String(req.body.body || ''), str(req.body.subject, 160) || undefined));

on('POST', '/api/students/:id/note', (req) => {
  const s = load(req);
  const body = str(req.body.body, 2000);
  if (!body) throw new HttpError(400, 'empty_message');
  const id = addInteraction({ studentId: s.id, channel: 'note', direction: 'internal', kind: 'note', body, actorId: req.user.id });
  audit(req.ctx, 'note.add', { type: 'student', id: s.id, name: s.name });
  return { id };
});

on('POST', '/api/students/:id/call', (req) => placeCall(req.ctx, load(req)));
on('POST', '/api/calls/:id/end', (req) => endCall(req.ctx, req.params.id, Number(req.body.seconds) || 0, str(req.body.notes, 2000)));
on('POST', '/api/students/:id/video', (req) => startVideo(req.ctx, load(req)));

on('POST', '/api/students/:id/visit', (req) => {
  const s = load(req);
  const id = addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: redact(str(req.body.purpose, 500)) || 'Visited the campus', status: 'completed', actorId: req.user.id, meta: { minutes: Number(req.body.minutes) || 0 } });
  audit(req.ctx, 'visit.log', { type: 'student', id: s.id, name: s.name });
  return { id };
});

/**
 * Seeing a full number or address. A counsellor never can. A team lead can, for a student in their team, up to the daily
 * limit the manager sets. A manager can whenever it is needed. Every reveal needs a stated reason, is written to the
 * access log with that reason, and counts as opening the record, so revealing one record after another pauses the account.
 */
on('POST', '/api/students/:id/reveal', (req) => {
  const s = load(req);
  const field = req.body.field === 'email' ? 'email' : 'phone';
  const reason = str(req.body.reason, 200);
  const target = { type: 'student', id: s.id, name: s.name };
  const role = req.user.role;
  if (role !== 'manager' && role !== 'lead') {
    audit(req.ctx, 'contact.reveal', { ...target, detail: `Tried to reveal the ${field}`, blocked: true });
    throw new HttpError(403, 'forbidden');
  }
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
  const channels = (Array.isArray(req.body.channels) ? req.body.channels : []).filter((c: string) => CHANNELS.includes(c as Channel));
  run('UPDATE students SET consent_channels=?, consent_at=? WHERE id=?', JSON.stringify(channels), Date.now(), s.id);
  audit(req.ctx, 'consent.update', { type: 'student', id: s.id, name: s.name, detail: channels.join(', ') || 'Withdrawn for every channel' });
  tellStudent(s.id);
});

/** Erasure on request (DPDP Act): contact details and message text are removed; the access log keeps that it happened. */
on('POST', '/api/students/:id/erase', { roles: ['manager'] }, (req) => {
  const s = load(req);
  run(`UPDATE students SET name='Erased on request', phone_enc=NULL, phone_idx=NULL, phone_mask=NULL, email_enc=NULL, email_idx=NULL, email_mask=NULL,
        city=NULL, marks=NULL, consent_channels='[]', next_step=NULL, next_due_at=NULL, waiting_since=NULL, waiting_text=NULL WHERE id=?`, s.id);
  // The copies of sent messages kept for the provider go too, before the timeline rows they hang from are emptied.
  run("UPDATE outbox SET payload='{}' WHERE interaction_id IN (SELECT id FROM interactions WHERE student_id=?)", s.id);
  run("UPDATE interactions SET body='', meta='{}' WHERE student_id=?", s.id);
  run('DELETE FROM chats WHERE student_id=?', s.id);
  run('UPDATE payments SET note=NULL WHERE student_id=?', s.id);
  run("UPDATE appointments SET status='cancelled' WHERE student_id=? AND start_at>?", s.id, Date.now());
  audit(req.ctx, 'student.erase', { type: 'student', id: s.id, name: 'Erased on request', detail: str(req.body.reason, 200) || 'Erasure request' });
  tellStudent(s.id);
});

// ── Fees ─────────────────────────────────────────────────────────────────────────────────────────────────────────
// A payment is recorded against the student by whoever took it. It cannot be edited or deleted; a manager
// can void a wrong entry, and both the entry and the void stay in the access log.
on('POST', '/api/students/:id/payments', (req) => {
  const s = load(req);
  const amount = Math.round(Number(req.body.amount));
  if (!(amount > 0 && amount <= 50_000_000)) throw new HttpError(400, 'bad_amount');
  const kind = PAYMENT_KINDS.includes(req.body.kind) ? req.body.kind : PAYMENT_KINDS[0];
  const mode = PAYMENT_MODES.includes(req.body.mode) ? req.body.mode : PAYMENT_MODES[0];
  const id = newId('pay');
  run('INSERT INTO payments(id,student_id,amount,kind,mode,note,at,by_id) VALUES(?,?,?,?,?,?,?,?)', id, s.id, amount, kind, mode, str(req.body.note, 80) || null, Date.now(), req.user.id);
  const rupees = `₹${amount.toLocaleString('en-IN')}`;
  addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${kind} received: ${rupees} by ${mode}`, actorId: req.user.id, quiet: true });
  audit(req.ctx, 'payment.record', { type: 'student', id: s.id, name: s.name, detail: `${kind} · ${rupees} · ${mode}` });
  tellStudent(s.id);
  return { id };
});

on('POST', '/api/payments/:id/void', { roles: ['manager'] }, (req) => {
  const p = get<any>('SELECT * FROM payments WHERE id=? AND voided_at IS NULL', req.params.id);
  const s = p && findStudent(p.student_id);
  if (!p || !s) throw new HttpError(404, 'not_found');
  const reason = str(req.body.reason, 120);
  if (reason.length < 4) throw new HttpError(400, 'reason_required');
  run('UPDATE payments SET voided_at=?, voided_by=? WHERE id=?', Date.now(), req.user.id, p.id);
  const rupees = `₹${Number(p.amount).toLocaleString('en-IN')}`;
  addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Payment of ${rupees} voided: ${reason}`, actorId: req.user.id, quiet: true });
  audit(req.ctx, 'payment.void', { type: 'student', id: s.id, name: s.name, detail: `${p.kind} · ${rupees} · ${reason}` });
  tellStudent(s.id);
});
