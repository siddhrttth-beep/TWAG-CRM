// Working together inside the office: notices, messages between staff, escalations, and the counts-only summary.
import { audit } from './audit.ts';
import { newId, sha256 } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { canSettle, escalationsFor, findEscalation, moveUp, raise, settle, ESCALATION_REASONS } from './escalate.ts';
import { extraChannels } from './gateway.ts';
import { on } from './http.ts';
import { limits } from './limits.ts';
import { once } from './once.ts';
import { dayStart, DAY, load } from './routes-core.ts';
import { publish } from './sse.ts';
import { canSee, findStudent } from './students.ts';
import { HttpError, STAGES, type Student, type User } from './types.ts';

const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ── Notices ──────────────────────────────────────────────────────────────────────────────
export const unreadNotices = (userId: string) => get<{ n: number }>('SELECT COUNT(*) n FROM notices WHERE user_id=? AND read_at IS NULL', userId)!.n;
on('GET', '/api/notices', (req) => ({
  rows: all<any>('SELECT id, kind, title, detail, link, at, read_at readAt FROM notices WHERE user_id=? ORDER BY at DESC LIMIT 30', req.user.id),
  unread: unreadNotices(req.user.id),
}));
on('POST', '/api/notices/read', (req) => {
  const id = str(req.body.id, 40);
  if (id) run('UPDATE notices SET read_at=? WHERE id=? AND user_id=? AND read_at IS NULL', Date.now(), id, req.user.id);
  else run('UPDATE notices SET read_at=? WHERE user_id=? AND read_at IS NULL', Date.now(), req.user.id);
  publish('notice', {}, (u) => u.id === req.user.id);
  return { unread: unreadNotices(req.user.id) };
});

// ── Messages between staff ───────────────────────────────────────────────────────────────
// One thread with each colleague, and one for the whole office. Staff talk about students here, so the rule that keeps
// contact details off counsellors' screens applies to the text too: anything shaped like a phone number or an email
// address is taken out before the message is stored, and the attempt is logged. A student is shared as a link to the
// record, which opens only for someone allowed to see that student.
const OFFICE = 'office';
const PHONE = /(?:\+?\d[\s().-]{0,2}){9,13}\d|\d{8,}/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const seenAt = (userId: string, peer: string) => get<{ at: number }>('SELECT at FROM staff_seen WHERE user_id=? AND peer=?', userId, peer)?.at || 0;
const unreadFrom = (me: string, peer: string) => (peer === OFFICE
  ? get<{ n: number }>('SELECT COUNT(*) n FROM staff_messages WHERE to_id IS NULL AND from_id<>? AND at>?', me, seenAt(me, OFFICE))!.n
  : get<{ n: number }>('SELECT COUNT(*) n FROM staff_messages WHERE to_id=? AND from_id=? AND at>?', me, peer, seenAt(me, peer))!.n);
const colleagues = (me: string) => all<{ id: string; name: string; role: string; presence: string; status: string }>("SELECT id, name, role, presence, status FROM users WHERE status<>'off' AND id<>? ORDER BY name", me);
export const unreadMessages = (me: string) => unreadFrom(me, OFFICE) + colleagues(me).reduce((n, p) => n + unreadFrom(me, p.id), 0);
const between = (me: string, peer: string) => (peer === OFFICE ? { sql: 'm.to_id IS NULL', params: [] as string[] } : { sql: '((m.from_id=? AND m.to_id=?) OR (m.from_id=? AND m.to_id=?))', params: [me, peer, peer, me] });
const peerOf = (id: string, me: User) => {
  if (id === OFFICE) return { id: OFFICE, name: 'Whole office', role: '' };
  const p = id !== me.id ? get<{ id: string; name: string; role: string }>("SELECT id, name, role FROM users WHERE id=? AND status<>'off'", id) : undefined;
  if (!p) throw new HttpError(404, 'not_found');
  return p;
};

on('GET', '/api/chat', (req) => {
  const me = req.user.id;
  const last = (peer: string) => { const b = between(me, peer); const m = get<{ body: string; at: number; from_id: string }>(`SELECT m.body, m.at, m.from_id FROM staff_messages m WHERE ${b.sql} ORDER BY m.at DESC LIMIT 1`, ...b.params); return m ? { body: m.body.slice(0, 80), at: m.at, mine: m.from_id === me } : null; };
  const threads = [{ id: OFFICE, name: 'Whole office', role: '', presence: '', status: 'active' }, ...colleagues(me)].map((p) => ({ ...p, last: last(p.id), unread: unreadFrom(me, p.id) }));
  threads.sort((a, b) => (a.id === OFFICE ? -1 : b.id === OFFICE ? 1 : (b.last?.at || 0) - (a.last?.at || 0) || a.name.localeCompare(b.name)));
  return { threads };
});
on('GET', '/api/chat/:peer', (req) => {
  const peer = peerOf(req.params.peer, req.user);
  const b = between(req.user.id, peer.id);
  const rows = all<any>(`SELECT m.id, m.from_id fromId, u.name fromName, m.body, m.at, m.student_id studentId FROM staff_messages m JOIN users u ON u.id=m.from_id WHERE ${b.sql} ORDER BY m.at DESC LIMIT 80`, ...b.params).reverse();
  const hadUnread = unreadFrom(req.user.id, peer.id) > 0;
  run('INSERT INTO staff_seen(user_id,peer,at) VALUES(?,?,?) ON CONFLICT(user_id,peer) DO UPDATE SET at=excluded.at', req.user.id, peer.id, Date.now());
  if (hadUnread) publish('chat', {}, (u) => u.id === req.user.id);
  return {
    peer,
    rows: rows.map((m) => {
      // A shared student shows by name only to someone who may open that record.
      const s = m.studentId ? findStudent(m.studentId) : undefined;
      return { id: m.id, fromId: m.fromId, fromName: m.fromName, mine: m.fromId === req.user.id, body: m.body, at: m.at, student: m.studentId ? (s && canSee(req.user, s) ? { id: s.id, name: s.name } : { id: null, name: "A student outside your list" }) : null };
    }),
  };
});
on('POST', '/api/chat/:peer', (req) => {
  const peer = peerOf(req.params.peer, req.user);
  const typed = str(req.body.body, 1000);
  let shared: Student | undefined;
  if (req.body.studentId) { shared = findStudent(str(req.body.studentId, 40)); if (!shared || !canSee(req.user, shared)) throw new HttpError(404, 'not_found'); }
  if (!typed && !shared) throw new HttpError(400, 'empty');
  // Enter pressed twice, or the same send tried again after a slow answer, posts the message once. The text is part of
  // what makes it "the same", so a browser that keeps one key for a whole conversation still sends every message.
  return once(req.user.id, `POST /api/chat/${peer.id} ${shared?.id ?? ''} ${sha256(typed)}`, req.body.once, () => {
    const body = typed.replace(EMAIL, '[email removed]').replace(PHONE, '[number removed]');
    const masked = body !== typed;
    tx(() => {
      if (masked) audit(req.ctx, 'chat.contact_removed', { detail: `A contact detail was taken out of a message to ${peer.name}`, blocked: true });
      run('INSERT INTO staff_messages(id,from_id,to_id,body,student_id,at) VALUES(?,?,?,?,?,?)', newId('msg'), req.user.id, peer.id === OFFICE ? null : peer.id, body, shared?.id ?? null, Date.now());
      run('INSERT INTO staff_seen(user_id,peer,at) VALUES(?,?,?) ON CONFLICT(user_id,peer) DO UPDATE SET at=excluded.at', req.user.id, peer.id, Date.now());
    });
    publish('chat', { from: req.user.id, to: peer.id }, (u) => peer.id === OFFICE || u.id === peer.id || u.id === req.user.id);
    return { masked };
  });
});

// ── Escalations ──────────────────────────────────────────────────────────────────────────
export const waitingOnMe = (u: User) => (u.role === 'counsellor' ? 0 : escalationsFor(u).filter((e) => e.canSettle && !e.mine && (u.role === 'lead' ? e.level === 'lead' : e.level === 'manager')).length);
on('GET', '/api/escalations', (req) => ({ rows: escalationsFor(req.user), reasons: ESCALATION_REASONS, hours: limits().escalateHours }));
on('POST', '/api/students/:id/escalate', (req) => {
  const s = load(req);
  return once(req.user.id, `POST /api/students/${s.id}/escalate`, req.body.once, () => raise(req.ctx, s, str(req.body.reason, 60), str(req.body.note, 500)));
});
/** The escalation a request names, for someone who may open its student. To anyone else it does not exist. */
const named = (req: { params: Record<string, string>; user: User }) => {
  const e = findEscalation(req.params.id);
  const s = e && findStudent(e.student_id);
  if (!e || !s || !canSee(req.user, s)) throw new HttpError(404, 'not_found');
  return e;
};
on('POST', '/api/escalations/:id/settle', { roles: ['lead', 'manager'] }, (req) => {
  const decision = str(req.body.note, 500);
  if (decision.length < 4) throw new HttpError(400, 'note_required');
  const e = named(req);
  return once(req.user.id, `POST /api/escalations/${e.id}/settle`, req.body.once, () => {
    // A second click on a decision this person has already sent: it stands, and nothing is written or sent again.
    if (e.status === 'resolved' && e.resolved_by === req.user.id) return { ok: true, status: 'resolved', resolution: e.resolution, already: true };
    if (!canSettle(req.user, e) || !settle(req.ctx, e, decision)) throw new HttpError(403, 'forbidden');
    return { ok: true, status: 'resolved', resolution: decision, already: false };
  });
});
on('POST', '/api/escalations/:id/pass', { roles: ['lead'] }, (req) => {
  const e = named(req);
  return once(req.user.id, `POST /api/escalations/${e.id}/pass`, req.body.once, () => {
    // Already with the manager, by a first click or by the clock: that is what was asked for, so it is not done twice.
    if (e.status === 'open' && e.level === 'manager' && req.user.team === e.team && req.user.id !== e.raised_by) return { ok: true, level: 'manager', already: true };
    if (!canSettle(req.user, e) || !moveUp(req.ctx, e, str(req.body.note, 200) || 'Needs the manager to decide')) throw new HttpError(403, 'forbidden');
    return { ok: true, level: 'manager', already: false };
  });
});

// ── Summary figures ──────────────────────────────────────────────────────────────────────
// Counts only: how many students sit at each stage, how many each counsellor holds, how many conversations each channel
// carried. No name, number or address is in it, and it exists only while the manager has switched it on. Lists of
// students cannot be downloaded at any setting.
on('GET', '/api/reports/summary', { roles: ['manager'] }, (req) => {
  if (!limits().summaryDownload) throw new HttpError(403, 'forbidden');
  const lines = [['Section', 'Item', 'Count']];
  for (const stage of STAGES) lines.push(['Pipeline', stage, String(get<{ n: number }>('SELECT COUNT(*) n FROM students WHERE stage=? AND lost_at IS NULL', stage)!.n)]);
  for (const p of all<{ name: string; n: number }>("SELECT u.name, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) n FROM users u WHERE u.role IN('counsellor','lead') AND u.status<>'off' ORDER BY u.name")) lines.push(['Open students', p.name, String(p.n)]);
  const labels = new Map(extraChannels().map((c) => [c.id, c.label]));
  for (const c of all<{ channel: string; n: number }>("SELECT channel, COUNT(*) n FROM interactions WHERE at>=? AND channel<>'system' GROUP BY channel ORDER BY n DESC", dayStart() - 6 * DAY)) lines.push(['Conversations, 7 days', labels.get(c.channel) || c.channel, String(c.n)]);
  audit(req.ctx, 'report.summary', { detail: 'Downloaded the summary figures (counts only)' });
  return { name: `educrm-summary-${new Date().toISOString().slice(0, 10)}.csv`, csv: lines.map((l) => l.map((v) => `"${v.replace(/"/g, '""')}"`).join(',')).join('\n') };
});
