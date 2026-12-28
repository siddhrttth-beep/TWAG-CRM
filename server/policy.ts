// Rules that act while someone is working: bulk-viewing limit, sign-in throttle, reveal limit, account pause.
import { audit } from './audit.ts';
import { config } from './config.ts';
import { newId } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { Counters, viewLimitFor } from './limits.ts';
import { dropUser, publish } from './sse.ts';
import { HttpError, type Ctx, type Student, type User } from './types.ts';

const REOPEN_MS = 5 * 60_000;

/** Logs the view. Opening more distinct students than the limit inside the window pauses the account and alerts managers. */
export function guardStudentView(ctx: Ctx, s: Student) {
  const u = ctx.user!;
  const now = Date.now();
  const again = get("SELECT 1 FROM audit WHERE actor_id=? AND target_id=? AND action='student.view' AND result='allowed' AND at>? LIMIT 1", u.id, s.id, now - REOPEN_MS);
  if (again) return;
  const limit = viewLimitFor(u.role);
  const opened = get<{ n: number }>("SELECT COUNT(DISTINCT target_id) n FROM audit WHERE actor_id=? AND action='student.view' AND result='allowed' AND at>?", u.id, now - config.viewWindowMs)!.n;
  if (opened >= limit) {
    const minutes = Math.round(config.viewWindowMs / 60_000);
    audit(ctx, 'student.view', { type: 'student', id: s.id, name: s.name, detail: `Record ${opened + 1} in ${minutes} minutes`, blocked: true });
    pauseUser(u, `${u.name}'s account is paused`, `Opened ${opened + 1} student records in ${minutes} minutes.`);
    throw new HttpError(423, 'paused');
  }
  audit(ctx, 'student.view', { type: 'student', id: s.id, name: s.name });
}

export function pauseUser(u: User, title: string, detail: string) {
  tx(() => {
    run("UPDATE users SET status='paused', paused_at=? WHERE id=?", Date.now(), u.id);
    run('DELETE FROM sessions WHERE user_id=?', u.id);
    run('INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES(?,?,?,?,?,?)', newId('alt'), 'paused', u.id, title, detail, Date.now());
  });
  dropUser(u.id);
  publish('alert', {}, (x) => x.role !== 'counsellor');
}

/** Open alerts this person may see. A team lead sees and acts on alerts about their own team only. */
export function openAlerts(u: User) {
  return all<{ id: string; kind: string; userId: string | null; title: string; detail: string; at: number }>(
    `SELECT id,kind,user_id userId,title,detail,at FROM alerts WHERE resolved_at IS NULL ${u.role === 'lead' ? 'AND (user_id IS NULL OR user_id IN (SELECT id FROM users WHERE team=?))' : ''} ORDER BY at DESC`,
    ...(u.role === 'lead' ? [u.team || ''] : []));
}

export function resumeUser(userId: string) {
  run("UPDATE users SET status='active', paused_at=NULL WHERE id=?", userId);
}

/** In the public demo a paused test account comes back after 15 minutes, so one visitor cannot lock out the next. */
export function demoAutoResume(u: { id: string; status: string; paused_at: number | null }) {
  if (config.demo && u.status === 'paused' && u.paused_at && Date.now() - u.paused_at > 15 * 60_000) {
    resumeUser(u.id);
    run("UPDATE alerts SET resolved_at=?, resolved_by='demo' WHERE user_id=? AND resolved_at IS NULL", Date.now(), u.id);
    u.status = 'active';
  }
}

const tries = new Counters<{ n: number; until: number }>(20_000, (t, now) => t.until < now);
export function loginAllowed(key: string) {
  const t = tries.get(key);
  if (t && t.until < Date.now()) tries.delete(key);
  return !t || t.until < Date.now() || t.n < 5;
}
export function loginFailed(key: string) {
  const t = tries.get(key) || { n: 0, until: 0 };
  tries.set(key, { n: t.n + 1, until: Date.now() + 15 * 60_000 });
}
export const loginOk = (key: string) => tries.delete(key);

export function revealsToday(userId: string): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return get<{ n: number }>("SELECT COUNT(*) n FROM audit WHERE actor_id=? AND action='contact.reveal' AND result='allowed' AND at>?", userId, start.getTime())!.n;
}

/** A limit counted per address ("chat:203.0.113.7") comes from a stranger, who can have as many addresses as they like.
 *  Only those make room when the table is full; a limit across everyone or on a signed-in person stays. */
const perAddress = (key: string) => /[.:]/.test(key.slice(key.indexOf(':') + 1));
const buckets = new Counters<{ n: number; reset: number }>(20_000, (b, now) => b.reset < now, (key) => !perAddress(key));
/** Simple fixed-window limiter for public endpoints. */
export function rateLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const b = buckets.get(key);
  if (!b || b.reset < now) return void buckets.set(key, { n: 1, reset: now + windowMs });
  if (++b.n > max) throw new HttpError(429, 'slow_down');
}
