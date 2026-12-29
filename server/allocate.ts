// Lead allocation: the counsellor on shift with the fewest open students. Two counsellors level on that are split by who
// handles the course. A team lead takes a new lead only when no counsellor is on shift.
import { audit } from './audit.ts';
import { all, run, setting, tx } from './db.ts';
import { notify, notifyRoles } from './notify.ts';
import { publish } from './sse.ts';
import { addInteraction } from './students.ts';
import { RANK, type Ctx, type Student, type User } from './types.ts';

type Candidate = User & { load: number };

/** Everyone on shift who can take a lead, each with the number of open students they hold. */
export const candidates = (team?: string | null) => all<Candidate>(
  `SELECT u.*, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) load
     FROM users u WHERE u.role IN('counsellor','lead') AND u.status='active' AND u.presence<>'away' ${team ? 'AND u.team=?' : ''} ORDER BY u.name`,
  ...(team ? [team] : []),
);
/** The best person for a lead. A screen that suggests for many leads at once reads `candidates` a single time and passes it in. */
export function suggest(course: string | null, team?: string | null, people: Candidate[] = candidates(team)): Candidate | null {
  const knows = (p: Candidate) => !!course && (JSON.parse(p.courses || '[]') as string[]).some((c) => course.startsWith(c));
  const key = (p: Candidate) => [p.role === 'lead' ? 1 : 0, p.load, knows(p) ? 0 : 1];
  let best: Candidate | null = null;
  for (const p of people) {
    if (!best) { best = p; continue; }
    const [a, b] = [key(p), key(best)];
    const at = a.findIndex((v, i) => v !== b[i]);
    if (at >= 0 && a[at] < b[at]) best = p;
  }
  return best;
}

/** Who a team lead or manager may hand a student to: active counsellors and leads, within a lead's own team. */
export function assignable(u: User): { id: string; name: string; presence: string; open: number }[] | undefined {
  if (RANK[u.role] < RANK.lead) return undefined;
  return all<{ id: string; name: string; presence: string; open: number }>(
    `SELECT u.id, u.name, u.presence, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) open
       FROM users u WHERE u.role IN('counsellor','lead') AND u.status='active' ${u.role === 'lead' ? 'AND u.team=?' : ''} ORDER BY u.role, u.name`,
    ...(u.role === 'lead' ? [u.team || ''] : []),
  );
}

/** Everything one hand-over writes, as a single commit: the owner, the sessions still to come, the timeline line, the log row and the notices. */
function place(ctx: Ctx, s: Student, to: { id: string; name: string }, how: string) {
  tx(() => {
    run('UPDATE students SET owner_id=? WHERE id=?', to.id, s.id);
    // Sessions still to come move with the student, so the previous owner's calendar no longer names them.
    run("UPDATE appointments SET owner_id=? WHERE student_id=? AND start_at>? AND status IN('booked','tentative')", to.id, s.id, Date.now());
    addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${how} to ${to.name}`, quiet: true });
    audit(ctx, 'student.assign', { type: 'student', id: s.id, name: s.name, detail: `${how} to ${to.name}`, actor: 'Gateway' });
    // The new owner is told at once; so is the previous owner, whose list just got shorter.
    const by = how === 'Auto-assigned' ? 'Assigned automatically' : ctx.user ? `By ${ctx.user.name}` : how;
    if (ctx.user?.id !== to.id) notify(to.id, 'assign', `New student: ${s.name}`, `${s.course || 'Course not set'} · ${by}`, `/student/${s.id}`);
    if (s.owner_id && s.owner_id !== to.id && s.owner_id !== ctx.user?.id) notify(s.owner_id, 'assign', `${s.name} moved to ${to.name}`, by, '');
  });
}
export function assign(ctx: Ctx, s: Student, to: { id: string; name: string }, how = 'Assigned') {
  place(ctx, s, to, how);
  publish('queue', {});
}

const SYSTEM: Ctx = { ip: 'gateway', office: true, device: null, user: null };
/** A new lead: handed to the least-loaded counsellor when the switch is on. Otherwise, or when nobody is on shift, team leads and managers are told it is waiting. */
export function autoAssign(s: Student) {
  const to = setting('auto_assign', '1') === '1' ? suggest(s.course) : null;
  if (to) return assign({ ...SYSTEM }, s, to, 'Auto-assigned');
  notifyRoles(['lead', 'manager'], 'unassigned', `New lead needs an owner: ${s.name}`, s.course || 'Course not set', '/team');
}
/** Everyone still waiting for an owner, oldest first. Run when automatic assignment is switched on. One commit and one live event for the whole queue. */
export function assignWaiting(ctx: Ctx): number {
  const done = tx(() => {
    let n = 0;
    for (const s of all<Student>('SELECT * FROM students WHERE owner_id IS NULL AND lost_at IS NULL ORDER BY created_at LIMIT 200')) {
      const to = suggest(s.course);
      if (!to) break;
      place(ctx, s, to, 'Auto-assigned');
      n++;
    }
    return n;
  });
  if (done) publish('queue', {});
  return done;
}
