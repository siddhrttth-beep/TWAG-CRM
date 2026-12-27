// Gate, sign-in, the counsellor's day, student records and everything a counsellor does on one.
import { audit, type AuditOpts } from './audit.ts';
import { assignable, autoAssign } from './allocate.ts';
import { config } from './config.ts';
import { blind, checkPassword, hashPassword, newId, normEmail, sha256, token, unseal } from './crypto.ts';
import { all, get, run } from './db.ts';
import { endCall, placeCall, send, startVideo } from './gateway.ts';
import { on, type Req } from './http.ts';
import { limits } from './limits.ts';
import { forgetCidrs, networkOf } from './net.ts';
import { deny } from './perimeter.ts';
import { demoAutoResume, guardStudentView, loginAllowed, loginFailed, loginOk, pauseUser, rateLimit, revealsToday } from './policy.ts';
import { publish } from './sse.ts';
import { addInteraction, canSee, createStudent, findByContact, findStudent, record, row, scope, setStage, timeline } from './students.ts';
import { CHANNELS, HttpError, STAGES, type Channel, type Ctx, type Student } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
export const dayStart = (t = Date.now()) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
export const DAY = 86_400_000;

const seen = new Map<string, number>();
/** Logs a screen view once per window, so live refreshes of the same screen do not flood the log. */
export function auditOnce(ctx: Ctx, action: string, key: string, o: AuditOpts = {}, ms = 5 * 60_000) {
  const k = `${ctx.user?.id}|${action}|${key}`;
  if ((seen.get(k) || 0) > Date.now() - ms) return;
  seen.set(k, Date.now());
  audit(ctx, action, o);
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
  rateLimit(`enrol:${req.ctx.ip}`, 10, 10 * 60_000);
  const label = str(req.body.label, 40) || 'Office device';
  const jwk = req.body.publicKey;
  const code = get<any>('SELECT * FROM enrol_codes WHERE code_hash=?', sha256(str(req.body.code, 40).toUpperCase()));
  if (!code || (code.expires_at && code.expires_at < Date.now()) || code.uses_left === 0) {
    audit(req.ctx, 'device.enrol', { detail: 'Wrong or expired enrolment code', blocked: true, actor: 'Unregistered device' });
    throw new HttpError(403, 'bad_code');
  }
  if (!ins.network) {
    if (!code.adds_network) {
      audit(req.ctx, 'device.enrol', { detail: 'Outside the office network', blocked: true, actor: 'Unregistered device' });
      throw new HttpError(403, 'outside_network');
    }
    run('INSERT OR IGNORE INTO networks(cidr,label,added_by,added_at) VALUES(?,?,?,?)', networkOf(req.ctx.ip), `Added with code "${code.label}"`, code.created_by, Date.now());
    forgetCidrs();
    req.ctx.office = true;
    audit(req.ctx, 'network.add', { detail: `${req.ctx.ip} · code "${code.label}"`, actor: 'Enrolment code' });
  }
  if (ins.device) return { deviceId: ins.ctx.device!.id, label: ins.ctx.device!.label };
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || jwk.d) throw new HttpError(400, 'bad_key');
  const id = newId('dev');
  run('INSERT INTO devices(id,label,public_key,enrolled_by,enrolled_at,user_agent) VALUES(?,?,?,?,?,?)',
    id, label, JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }), code.created_by, Date.now(), str(req.node.headers['user-agent'], 200));
  if (code.uses_left != null) run('UPDATE enrol_codes SET uses_left=uses_left-1 WHERE code_hash=?', code.code_hash);
  audit({ ...req.ctx, device: { id, label } }, 'device.enrol', { type: 'device', id, name: label, detail: `Code "${code.label}"`, actor: 'Enrolment code' });
  return { deviceId: id, label };
});

// ── Sign-in ──────────────────────────────────────────────────────────────────────────────────────────────────────
const DUMMY = hashPassword('not-a-real-password');
const me = (u: any, deviceLabel: string) => ({ id: u.id, name: u.name, email: u.email, role: u.role, team: u.team, desk: u.desk, presence: u.presence, device: deviceLabel, demo: config.demo });

on('POST', '/api/auth/login', { gate: 'device' }, (req) => {
  const email = normEmail(str(req.body.email, 120));
  const key = `${req.ctx.ip}|${email}`;
  if (!loginAllowed(key)) throw new HttpError(429, 'slow_down');
  const u = get<any>('SELECT * FROM users WHERE email=?', email);
  if (u) demoAutoResume(u);
  const ok = checkPassword(str(req.body.password, 200), u ? u.pass_hash : DUMMY) && !!u;
  if (!ok) {
    loginFailed(key);
    audit(req.ctx, 'auth.signin', { detail: 'Wrong email or password', blocked: true, actor: email || 'Unknown' });
    throw new HttpError(401, 'bad_credentials');
  }
  if (u.status === 'paused') {
    audit({ ...req.ctx, user: u }, 'auth.signin', { detail: 'Account is paused', blocked: true });
    throw new HttpError(423, 'paused');
  }
  loginOk(key);
  const t = token();
  const now = Date.now();
  run('INSERT INTO sessions(id,user_id,device_id,created_at,expires_at,last_at) VALUES(?,?,?,?,?,?)', sha256(t), u.id, req.ctx.device!.id, now, now + config.sessionMs, now);
  const secure = req.node.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  req.res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.sessionMs / 1000}${secure}`);
  audit({ ...req.ctx, user: u }, 'auth.signin');
  return me(u, req.ctx.device!.label);
});

on('POST', '/api/auth/logout', (req) => {
  run('DELETE FROM sessions WHERE id=?', req.sid);
  req.res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  audit(req.ctx, 'auth.signout');
});

on('GET', '/api/me', (req) => {
  const u = req.user;
  const waiting = get<{ n: number }>('SELECT COUNT(*) n FROM students WHERE owner_id=? AND waiting_since IS NOT NULL', u.id)!.n;
  const due = get<{ n: number }>("SELECT COUNT(*) n FROM students WHERE owner_id=? AND waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled'", u.id, dayStart() + DAY)!.n;
  const alerts = u.role === 'counsellor' || u.role === 'frontdesk' ? 0 : get<{ n: number }>('SELECT COUNT(*) n FROM alerts WHERE resolved_at IS NULL')!.n;
  return { ...me(u, req.ctx.device!.label), counts: { today: waiting + due, alerts } };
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
  const waiting = all<Student>('SELECT * FROM students WHERE owner_id=? AND waiting_since IS NOT NULL ORDER BY waiting_since LIMIT 60', id);
  const due = all<Student>("SELECT * FROM students WHERE owner_id=? AND waiting_since IS NULL AND next_due_at<? AND stage<>'Enrolled' ORDER BY next_due_at LIMIT 60", id, end);
  const fresh = all<Student>("SELECT * FROM students WHERE owner_id=? AND stage='New' AND waiting_since IS NULL AND first_out_at IS NULL AND (next_due_at IS NULL OR next_due_at>=?) ORDER BY created_at DESC LIMIT 60", id, end);
  const schedule = all<any>(
    `SELECT a.id,a.kind,a.start_at startAt,a.minutes,a.status,a.student_id studentId,s.name FROM appointments a JOIN students s ON s.id=a.student_id
      WHERE a.owner_id=? AND a.start_at>=? AND a.start_at<? AND a.status<>'cancelled' ORDER BY a.start_at`, id, dayStart(), end);
  auditOnce(req.ctx, 'queue.view', 'today', { detail: `${waiting.length + due.length + fresh.length} students` });
  return { waiting: waiting.map(row), due: due.map(row), fresh: fresh.map(row), schedule };
});

// ── Students ─────────────────────────────────────────────────────────────────────────────────────────────────────
on('GET', '/api/students', (req) => {
  const u = req.user;
  const q = str(req.query.get('q'), 60);
  const filter = req.query.get('filter') || 'all';
  const stage = str(req.query.get('stage'), 20);
  const course = str(req.query.get('course'), 40);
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
  if (STAGES.includes(stage)) (where.push('s.stage=?'), params.push(stage));
  if (course) (where.push('s.course=?'), params.push(course));
  const w = where.join(' AND ');

  const recent = get<{ n: number }>("SELECT COUNT(*) n FROM audit WHERE actor_id=? AND action IN('students.list','students.search') AND result='allowed' AND at>?", u.id, Date.now() - config.viewWindowMs)!.n;
  if (recent >= 80) {
    audit(req.ctx, 'students.list', { detail: `List page ${recent + 1} in 10 minutes`, blocked: true });
    pauseUser(u, `${u.name}'s account is paused`, `Paged through the student list ${recent + 1} times in 10 minutes.`);
    throw new HttpError(423, 'paused');
  }
  const size = limits().pageSize;
  const total = get<{ n: number }>(`SELECT COUNT(*) n FROM students s WHERE ${w}`, ...params)!.n;
  const rows = all<Student>(
    `SELECT s.*, o.name owner_name FROM students s LEFT JOIN users o ON o.id=s.owner_id WHERE ${w}
      ORDER BY COALESCE(s.last_contact_at, s.created_at) DESC LIMIT ? OFFSET ?`, ...params, size, (page - 1) * size);
  const what = [filter !== 'all' && filter, stage, course].filter(Boolean).join(', ');
  if (q) auditOnce(req.ctx, 'students.search', `${q}|${what}|${page}`, { detail: `"${q}" · ${total} results` }, 60_000);
  else auditOnce(req.ctx, 'students.list', `${what}|${page}`, { detail: `Page ${page}${what ? ` · ${what}` : ''} · ${rows.length} rows` }, 60_000);
  return { total, page, pages: Math.max(1, Math.ceil(total / size)), rows: rows.map(row), courses: courseList(), assignees: assignable(u) };
});

let courses: { at: number; list: string[] } = { at: 0, list: [] };
function courseList() {
  if (Date.now() - courses.at > 60_000) courses = { at: Date.now(), list: all<{ course: string }>('SELECT DISTINCT course FROM students WHERE course IS NOT NULL ORDER BY course').map((r) => r.course) };
  return courses.list;
}
/** A course typed in by hand keeps the spelling already on file, so "bba" and "BBA" do not become two courses. */
function knownCourse(typed: string) {
  const t = typed.replace(/\s+/g, ' ').trim();
  return courseList().find((c) => c.toLowerCase() === t.toLowerCase()) || t;
}

// The front desk sees only the walk-ins it registered today: name, course, time and who the visitor was given to. No number, no record id.
on('GET', '/api/frontdesk/today', { roles: ['frontdesk'] }, (req) => {
  const rows = all<any>(
    `SELECT i.id, i.at, s.name, s.course, o.name ownerName
       FROM interactions i JOIN students s ON s.id=i.student_id LEFT JOIN users o ON o.id=s.owner_id
      WHERE i.channel='walkin' AND i.kind='visit' AND i.actor_id=? AND i.at>=? ORDER BY i.at DESC LIMIT 50`, req.user.id, dayStart());
  auditOnce(req.ctx, 'frontdesk.view', 'today', { detail: `${rows.length} walk-ins today` });
  return { rows, courses: courseList() };
});

on('GET', '/api/students/:id', (req) => {
  const s = load(req);
  guardStudentView(req.ctx, s);
  const upcoming = all<any>("SELECT id,kind,start_at startAt,minutes,status,place FROM appointments WHERE student_id=? AND start_at>? AND status<>'cancelled' ORDER BY start_at LIMIT 5", s.id, Date.now() - 3_600_000);
  const viewers = get<{ n: number }>("SELECT COUNT(DISTINCT actor_id) n FROM audit WHERE target_id=? AND action='student.view' AND result='allowed' AND at>?", s.id, Date.now() - 7 * DAY)!.n;
  const chatLive = !!get("SELECT 1 FROM interactions WHERE student_id=? AND channel='chat' AND at>? LIMIT 1", s.id, Date.now() - 30 * 60_000);
  return { student: record(s), timeline: timeline(s.id), upcoming, viewers, chatLive, assignees: assignable(req.user) };
});

on('POST', '/api/students', (req) => {
  const b = req.body;
  const name = str(b.name, 80);
  if (name.length < 2) throw new HttpError(400, 'name_required');
  if (!b.consent) throw new HttpError(400, 'consent_required');
  const walkin = b.source === 'Walk-in';
  let s = findByContact(str(b.phone, 20), str(b.email, 120));
  const existing = !!s;
  if (!s) {
    const consentChannels = (Array.isArray(b.channels) ? b.channels : ['call', 'whatsapp', 'sms', 'email']).filter((c: string) => CHANNELS.includes(c as Channel));
    s = createStudent({
      name, phone: str(b.phone, 20), email: str(b.email, 120), course: knownCourse(str(b.course, 40)) || undefined, intake: str(b.intake, 30) || undefined,
      city: str(b.city, 40) || undefined, source: str(b.source, 40) || 'Added by staff', consentChannels: walkin ? [...new Set([...consentChannels, 'walkin'])] : consentChannels,
      ownerId: req.user.role === 'counsellor' ? req.user.id : null,
    });
    audit(req.ctx, 'student.create', { type: 'student', id: s.id, name: s.name, detail: s.source });
    if (!s.owner_id) autoAssign(s);
    courses.at = 0;
  }
  if (walkin) addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: str(b.purpose, 500) || 'Visited the campus', status: 'completed', actorId: req.user.id });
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
  if (b.done && s.next_step) {
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Done: ${s.next_step}`, actorId: req.user.id, quiet: true });
    run('UPDATE students SET next_step=NULL, next_due_at=NULL WHERE id=?', s.id);
  }
  if (typeof b.nextStep === 'string') {
    const due = Number(b.nextDueAt) || Date.now() + DAY;
    run('UPDATE students SET next_step=?, next_due_at=? WHERE id=?', str(b.nextStep, 160) || null, str(b.nextStep, 160) ? due : null, s.id);
  } else if (b.nextDueAt && s.next_step) {
    run('UPDATE students SET next_due_at=? WHERE id=?', Number(b.nextDueAt), s.id);
  }
  const fields: Record<string, string> = { course: 'course', intake: 'intake', city: 'city', language: 'language', bestTime: 'best_time', marks: 'marks' };
  for (const [k, col] of Object.entries(fields)) if (typeof b[k] === 'string') run(`UPDATE students SET ${col}=? WHERE id=?`, str(b[k], 60) || null, s.id);
  publish('interaction', { studentId: s.id });
  publish('queue', {});
});

// ── What a counsellor does on a record. Every action names the student, never a phone number or an address. ──────
on('POST', '/api/students/:id/send', (req) => send(req.ctx, load(req), str(req.body.channel, 12) as Channel, String(req.body.body || ''), str(req.body.subject, 160) || undefined));

on('POST', '/api/students/:id/note', (req) => {
  const s = load(req);
  const body = str(req.body.body, 2000);
  if (!body) throw new HttpError(400, 'empty_message');
  return { id: addInteraction({ studentId: s.id, channel: 'note', direction: 'internal', kind: 'note', body, actorId: req.user.id }) };
});

on('POST', '/api/students/:id/call', (req) => placeCall(req.ctx, load(req)));
on('POST', '/api/calls/:id/end', (req) => endCall(req.ctx, req.params.id, Number(req.body.seconds) || 0, str(req.body.notes, 2000)));
on('POST', '/api/students/:id/video', (req) => startVideo(req.ctx, load(req)));

on('POST', '/api/students/:id/visit', (req) => {
  const s = load(req);
  return { id: addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: str(req.body.purpose, 500) || 'Visited the campus', status: 'completed', actorId: req.user.id, meta: { minutes: Number(req.body.minutes) || 0 } }) };
});

/** Managers can see a full number or address for a stated reason, a few times a day. Each reveal is logged with the reason. */
on('POST', '/api/students/:id/reveal', (req) => {
  const s = load(req);
  const field = req.body.field === 'email' ? 'email' : 'phone';
  const reason = str(req.body.reason, 200);
  const target = { type: 'student', id: s.id, name: s.name };
  if (req.user.role !== 'manager') {
    audit(req.ctx, 'contact.reveal', { ...target, detail: `Tried to reveal the ${field}`, blocked: true });
    throw new HttpError(403, 'forbidden');
  }
  if (reason.length < 8) throw new HttpError(400, 'reason_required');
  const perDay = limits().revealPerDay;
  if (revealsToday(req.user.id) >= perDay) {
    audit(req.ctx, 'contact.reveal', { ...target, detail: `Daily limit of ${perDay} reached`, blocked: true });
    throw new HttpError(429, 'reveal_limit');
  }
  const enc = field === 'email' ? s.email_enc : s.phone_enc;
  if (!enc) throw new HttpError(409, 'no_address');
  audit(req.ctx, 'contact.reveal', { ...target, detail: `Revealed ${field} · Reason: ${reason}` });
  return { value: unseal(enc), hideAfterMs: 20_000 };
});

on('POST', '/api/students/:id/consent', (req) => {
  const s = load(req);
  const channels = (Array.isArray(req.body.channels) ? req.body.channels : []).filter((c: string) => CHANNELS.includes(c as Channel));
  run('UPDATE students SET consent_channels=?, consent_at=? WHERE id=?', JSON.stringify(channels), Date.now(), s.id);
  audit(req.ctx, 'consent.update', { type: 'student', id: s.id, name: s.name, detail: channels.join(', ') || 'Withdrawn for every channel' });
  publish('interaction', { studentId: s.id });
});

/** Erasure on request (DPDP Act): contact details and message text are removed; the access log keeps that it happened. */
on('POST', '/api/students/:id/erase', { roles: ['manager'] }, (req) => {
  const s = load(req);
  run(`UPDATE students SET name='Erased on request', phone_enc=NULL, phone_idx=NULL, phone_mask=NULL, email_enc=NULL, email_idx=NULL, email_mask=NULL,
        city=NULL, marks=NULL, consent_channels='[]', next_step=NULL, next_due_at=NULL, waiting_since=NULL, waiting_text=NULL WHERE id=?`, s.id);
  run("UPDATE interactions SET body='', meta='{}' WHERE student_id=?", s.id);
  run('DELETE FROM chats WHERE student_id=?', s.id);
  run("UPDATE appointments SET status='cancelled' WHERE student_id=? AND start_at>?", s.id, Date.now());
  audit(req.ctx, 'student.erase', { type: 'student', id: s.id, name: 'Erased on request', detail: str(req.body.reason, 200) || 'Erasure request' });
  publish('interaction', { studentId: s.id });
});
