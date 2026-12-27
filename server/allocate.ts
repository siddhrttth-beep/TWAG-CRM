// Lead allocation: the lightest-loaded counsellor who is on shift, with a preference for one who handles the course.
// Team leads take new leads only when the counsellors are clearly busier.
import { audit } from './audit.ts';
import { all, run, setting } from './db.ts';
import { publish } from './sse.ts';
import { addInteraction } from './students.ts';
import { RANK, type Ctx, type Student, type User } from './types.ts';

type Candidate = User & { load: number };

export function suggest(course: string | null, team?: string | null): Candidate | null {
  const people = all<Candidate>(
    `SELECT u.*, (SELECT COUNT(*) FROM students s WHERE s.owner_id=u.id AND s.stage<>'Enrolled' AND s.lost_at IS NULL) load
       FROM users u WHERE u.role IN('counsellor','lead') AND u.status='active' AND u.presence<>'away' ${team ? 'AND u.team=?' : ''}`,
    ...(team ? [team] : []),
  );
  let best: Candidate | null = null;
  let bestScore = Infinity;
  for (const p of people) {
    const knowsCourse = !!course && (JSON.parse(p.courses || '[]') as string[]).some((c) => course.startsWith(c));
    const score = p.load - (knowsCourse ? 8 : 0) + (p.role === 'lead' ? 25 : 0);
    if (score < bestScore) [best, bestScore] = [p, score];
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

export function assign(ctx: Ctx, s: Student, to: { id: string; name: string }, how = 'Assigned') {
  run('UPDATE students SET owner_id=? WHERE id=?', to.id, s.id);
  // Sessions still to come move with the student, so the previous owner's calendar no longer names them.
  run("UPDATE appointments SET owner_id=? WHERE student_id=? AND start_at>? AND status IN('booked','tentative')", to.id, s.id, Date.now());
  addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `${how} to ${to.name}`, quiet: true });
  audit(ctx, 'student.assign', { type: 'student', id: s.id, name: s.name, detail: `${how} to ${to.name}`, actor: 'Gateway' });
  publish('queue', {});
}

const SYSTEM: Ctx = { ip: 'gateway', office: true, device: null, user: null };
export function autoAssign(s: Student) {
  if (setting('auto_assign', '1') !== '1') return;
  const to = suggest(s.course);
  if (to) assign({ ...SYSTEM }, s, to, 'Auto-assigned');
}
