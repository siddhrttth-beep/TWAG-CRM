// Escalations: a question a counsellor cannot settle goes up one level, to the team lead; one the team lead cannot
// settle goes to the manager. An escalation left unsettled with a team lead moves up by itself after a set number of
// hours. The student stays with their counsellor throughout; only the decision moves.
import { audit } from './audit.ts';
import { newId } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { limits } from './limits.ts';
import { notify, notifyRoles } from './notify.ts';
import { publish } from './sse.ts';
import { addInteraction, tellStudent } from './students.ts';
import { HttpError, type Ctx, type Student, type User } from './types.ts';

export const ESCALATION_REASONS = ['Fee waiver or discount', 'Eligibility exception', 'Refund or cancellation', 'Complaint', 'Needs a senior to call', 'Something else'];
export type Escalation = {
  id: string; student_id: string; raised_by: string; team: string | null; level: 'lead' | 'manager'; reason: string; note: string; status: string;
  at: number; moved_at: number | null; moved_how: string | null; resolved_at: number | null; resolved_by: string | null; resolution: string | null;
};
const HOUR = 3_600_000;
const SYSTEM: Ctx = { ip: 'system', office: true, device: null, user: null };
const leadsOf = (team: string | null) => (team ? all<User>("SELECT * FROM users WHERE role='lead' AND status='active' AND team=?", team) : []);
const LEVEL = { lead: 'team lead', manager: 'manager' } as const;

/** Who an escalation from this person goes to: their team lead if the team has one, otherwise the manager. */
export function nextLevel(u: User): { level: 'lead' | 'manager'; to: string } | null {
  if (u.role === 'manager') return null;
  const leads = u.role === 'counsellor' ? leadsOf(u.team).filter((l) => l.id !== u.id) : [];
  return leads.length ? { level: 'lead', to: `${leads.map((l) => l.name).join(', ')}, team lead` } : { level: 'manager', to: 'the manager' };
}
/** May this person settle it? The level it sits at decides: that team's leads, or a manager. A manager may always step in. */
export const canSettle = (u: User, e: Escalation) => e.status === 'open' && (u.role === 'manager' || (e.level === 'lead' && u.role === 'lead' && u.team === e.team && u.id !== e.raised_by));
const note = (s: { id: string }, body: string, actorId?: string) => addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body, actorId, quiet: true });

/** Told after each step is on disk: the lists that show escalations, and anyone who has that student's record open. */
const tell = (studentId: string) => { publish('queue', {}); tellStudent(studentId); };

export function raise(ctx: Ctx, s: Student, reason: string, text: string) {
  const u = ctx.user!;
  const next = nextLevel(u);
  if (!next) throw new HttpError(400, 'top_level');
  if (!ESCALATION_REASONS.includes(reason)) throw new HttpError(400, 'reason_required');
  if (text.length < 8) throw new HttpError(400, 'note_required');
  const open = get<Escalation>("SELECT * FROM escalations WHERE student_id=? AND status='open'", s.id);
  if (open) {
    // The same person sending the same escalation again, as a second click does, is told that it stands. Anything else
    // would be a second escalation on one student, and one at a time is the rule.
    if (open.raised_by === u.id && open.reason === reason && open.note === text) return { id: open.id, level: open.level };
    throw new HttpError(409, 'already_escalated');
  }
  const id = newId('esc');
  tx(() => {
    run('INSERT INTO escalations(id,student_id,raised_by,team,level,reason,note,at) VALUES(?,?,?,?,?,?,?,?)', id, s.id, u.id, u.team, next.level, reason, text, Date.now());
    note(s, `Escalated to ${next.to}: ${reason}`, u.id);
    audit(ctx, 'student.escalate', { type: 'student', id: s.id, name: s.name, detail: `To the ${LEVEL[next.level]} · ${reason}` });
    notifyRoles(next.level === 'lead' ? ['lead'] : ['manager'], 'escalation', `Escalated to you: ${s.name}`, `${reason} · from ${u.name}`, `/student/${s.id}`, u.team, u.id);
  });
  tell(s.id);
  return { id, level: next.level };
}

/** A team lead passes it to the manager, or the clock does. Returns false, having written and sent nothing, when it was no longer waiting with a team lead. */
export function moveUp(ctx: Ctx, e: Escalation, how: string): boolean {
  const s = get<Student>('SELECT * FROM students WHERE id=?', e.student_id);
  const moved = tx(() => {
    if (!run("UPDATE escalations SET level='manager', moved_at=?, moved_how=? WHERE id=? AND status='open' AND level='lead'", Date.now(), how, e.id).changes) return false;
    if (!s) return true;
    note(s, ctx.user ? `Escalation passed to the manager by ${ctx.user.name}: ${how}` : `Escalation moved to the manager: ${how}`, ctx.user?.id);
    audit(ctx, 'student.escalate', { type: 'student', id: s.id, name: s.name, detail: `To the manager · ${how}`, actor: 'System' });
    notifyRoles(['manager'], 'escalation', `Escalated to you: ${s.name}`, `${e.reason} · ${how}`, `/student/${s.id}`);
    if (e.raised_by !== ctx.user?.id) notify(e.raised_by, 'escalation', `${s.name}: now with the manager`, how, `/student/${s.id}`);
    return true;
  });
  if (moved) tell(e.student_id);
  return moved;
}

/** Records the decision. Returns false, having written and sent nothing, when it was already settled. */
export function settle(ctx: Ctx, e: Escalation, decision: string): boolean {
  const s = get<Student>('SELECT * FROM students WHERE id=?', e.student_id);
  const settled = tx(() => {
    if (!run("UPDATE escalations SET status='resolved', resolved_at=?, resolved_by=?, resolution=? WHERE id=? AND status='open'", Date.now(), ctx.user!.id, decision, e.id).changes) return false;
    if (!s) return true;
    note(s, `Escalation settled by ${ctx.user!.name}: ${decision}`, ctx.user!.id);
    audit(ctx, 'escalation.settle', { type: 'student', id: s.id, name: s.name, detail: decision.slice(0, 160) });
    for (const who of new Set([e.raised_by, s.owner_id])) if (who && who !== ctx.user!.id) notify(who, 'escalation', `Decision on ${s.name}`, decision, `/student/${s.id}`);
    return true;
  });
  if (settled) tell(e.student_id);
  return settled;
}

/** Moves up every escalation a team lead has held past the limit. Safe to call often. */
export function sweepEscalations() {
  const hours = limits().escalateHours;
  for (const e of all<Escalation>("SELECT * FROM escalations WHERE status='open' AND level='lead' AND at<?", Date.now() - hours * HOUR)) {
    moveUp({ ...SYSTEM }, e, `Not settled within ${hours} hour${hours === 1 ? '' : 's'}`);
  }
}

/** How an escalation reads on a screen, for this reader. */
export function describe(u: User, e: Escalation & { student_name?: string; course?: string | null; raiser?: string; settler?: string | null }) {
  const holders = e.level === 'lead' ? leadsOf(e.team).map((l) => l.name).join(', ') || 'Team lead' : 'Manager';
  return {
    id: e.id, studentId: e.student_id, studentName: e.student_name, course: e.course, raisedBy: e.raiser, mine: e.raised_by === u.id,
    level: e.level, holder: holders, reason: e.reason, note: e.note, status: e.status, at: e.at, movedAt: e.moved_at, movedHow: e.moved_how,
    dueAt: e.status === 'open' && e.level === 'lead' ? e.at + limits().escalateHours * HOUR : null,
    resolvedAt: e.resolved_at, resolvedBy: e.settler, resolution: e.resolution,
    canSettle: canSettle(u, e), canPass: e.status === 'open' && e.level === 'lead' && u.role === 'lead' && u.team === e.team && u.id !== e.raised_by,
  };
}
const JOINED = `SELECT e.*, s.name student_name, s.course, r.name raiser, d.name settler FROM escalations e
  JOIN students s ON s.id=e.student_id JOIN users r ON r.id=e.raised_by LEFT JOIN users d ON d.id=e.resolved_by`;
/** The open escalation on one student, if any, and whether this reader could raise one. */
export function escalationOf(u: User, s: Student) {
  const e = get<any>(`${JOINED} WHERE e.student_id=? ORDER BY (e.status='open') DESC, e.at DESC LIMIT 1`, s.id);
  const open = e && e.status === 'open' ? describe(u, e) : null;
  const last = e && e.status !== 'open' && e.resolved_at > Date.now() - 7 * 24 * HOUR ? describe(u, e) : null;
  const next = nextLevel(u);
  return { open, last, canRaise: !!next && !open, to: next?.to || null, reasons: ESCALATION_REASONS };
}
/** What this reader has to do with: escalations they raised, ones waiting at their level, and for a manager every open one. */
export function escalationsFor(u: User) {
  sweepEscalations();
  const rows = all<any>(`${JOINED} WHERE e.status='open' OR e.resolved_at>? ORDER BY (e.status='open') DESC, e.at DESC LIMIT 60`, Date.now() - 3 * 24 * HOUR);
  return rows.filter((e) => e.raised_by === u.id || u.role === 'manager' || (u.role === 'lead' && u.team === e.team)).map((e) => describe(u, e));
}
export const findEscalation = (id: string) => get<Escalation>('SELECT * FROM escalations WHERE id=?', id);

setInterval(() => { try { sweepEscalations(); } catch { /* the next pass tries again */ } }, 60_000).unref();
