// Student records: who may see which student, what a browser is allowed to receive, and how the timeline is written.
import { blind, maskEmail, maskPhone, newId, normEmail, normPhone, redact, seal } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { publish } from './sse.ts';
import { seesAll, type Channel, type Student, type User } from './types.ts';

/** Counsellors see their own students, team leads their team's and the unassigned, managers everyone. */
export function scope(user: User, alias = 's'): { sql: string; params: string[] } {
  if (seesAll(user.role)) return { sql: '1=1', params: [] };
  if (user.role === 'lead') {
    return { sql: `(${alias}.owner_id IS NULL OR ${alias}.owner_id IN (SELECT id FROM users WHERE team=?))`, params: [user.team || ''] };
  }
  if (user.role === 'counsellor') return { sql: `${alias}.owner_id=?`, params: [user.id] };
  return { sql: '1=0', params: [] };
}
export function canSee(user: User, s: Student): boolean {
  if (seesAll(user.role)) return true;
  if (user.role === 'counsellor') return s.owner_id === user.id;
  if (user.role === 'lead') return !s.owner_id || !!get('SELECT 1 FROM users WHERE id=? AND team=?', s.owner_id, user.team || '');
  return false;
}

/** Tells open screens that a record changed. Only people who may open that record hear its id. */
export function tellStudent(studentId: string) {
  const s = get<Student>('SELECT * FROM students WHERE id=?', studentId);
  if (s) publish('interaction', { studentId }, (u) => canSee(u, s));
}

/** What leaves the server for a list row. Contact details are masked here, so the real values never reach a browser. */
export function row(s: Student & { owner_name?: string | null }) {
  return {
    id: s.id, name: s.name, course: s.course, college: s.college, stage: s.stage, lostAt: s.lost_at, ownerId: s.owner_id, ownerName: s.owner_name ?? null,
    source: s.source, phone: s.phone_mask, lastContactAt: s.last_contact_at, lastChannel: s.last_channel,
    nextStep: s.next_step, nextDueAt: s.next_due_at, waitingSince: s.waiting_since, waitingChannel: s.waiting_channel,
    waitingText: s.waiting_text, createdAt: s.created_at,
  };
}
export function record(s: Student & { owner_name?: string | null }) {
  return {
    ...row(s), email: s.email_mask, intake: s.intake, city: s.city, language: s.language, bestTime: s.best_time,
    marks: s.marks, campaign: s.campaign, stageAt: s.stage_at, collegeAdvised: s.college_advised, lostReason: s.lost_reason,
    consent: { purpose: s.consent_purpose, at: s.consent_at, channels: JSON.parse(s.consent_channels || '[]') as string[] },
  };
}

export const findStudent = (id: string) =>
  get<Student & { owner_name: string | null }>('SELECT s.*, u.name owner_name FROM students s LEFT JOIN users u ON u.id=s.owner_id WHERE s.id=?', id);

export function findByContact(phone?: string, email?: string): Student | undefined {
  if (phone && normPhone(phone).length === 10) {
    const s = get<Student>('SELECT * FROM students WHERE phone_idx=?', blind(normPhone(phone)));
    if (s) return s;
  }
  if (email) return get<Student>('SELECT * FROM students WHERE email_idx=?', blind(normEmail(email)));
  return undefined;
}

export type NewStudent = {
  name: string; phone?: string; email?: string; course?: string; intake?: string; city?: string; language?: string;
  bestTime?: string; marks?: string; source?: string; campaign?: string; consentChannels?: string[]; ownerId?: string | null;
  stage?: string; at?: number; college?: string; collegeAdvised?: string; feeQuoted?: number;
  /** Store the number (sealed and masked) but keep it out of the look-up index, so this record is never found by it. */
  unindexed?: boolean;
};
/** Creates a record. A name that is really a phone number or an email address is masked like one, since names are shown in clear. */
export function createStudent(n: NewStudent): Student {
  const id = newId('stu');
  const at = n.at ?? Date.now();
  const phone = n.phone && normPhone(n.phone).length === 10 ? normPhone(n.phone) : null;
  const email = n.email && n.email.includes('@') ? normEmail(n.email) : null;
  run(
    `INSERT INTO students(id,name,course,intake,city,language,best_time,marks,stage,stage_at,owner_id,source,campaign,
       phone_enc,phone_idx,phone_mask,email_enc,email_idx,email_mask,consent_purpose,consent_at,consent_channels,created_at,college,college_advised,fee_quoted)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, redact(n.name.trim().slice(0, 80)) || 'New enquiry', n.course, n.intake, n.city, n.language, n.bestTime, n.marks,
    n.stage || 'New', at, n.ownerId ?? null, n.source, n.campaign,
    phone && seal(phone), phone && !n.unindexed ? blind(phone) : null, phone && maskPhone(phone),
    email && seal(email), email && !n.unindexed ? blind(email) : null, email && maskEmail(email),
    'Admission counselling', at, JSON.stringify(n.consentChannels || []), at, n.college || null, n.collegeAdvised || null, n.feeQuoted ?? null,
  );
  return get<Student>('SELECT * FROM students WHERE id=?', id)!;
}

export type NewInteraction = {
  studentId: string; channel: Channel | 'note' | 'system'; direction: 'in' | 'out' | 'internal';
  kind: 'message' | 'call' | 'session' | 'visit' | 'note' | 'system'; body?: string; meta?: Record<string, unknown>;
  status?: string; actorId?: string | null; ref?: string | null; at?: number; quiet?: boolean;
};

/** Every channel writes to the timeline through this one function. It also keeps the "waiting for a reply" queue correct. */
export function addInteraction(n: NewInteraction): string {
  const id = newId('int');
  const at = n.at ?? Date.now();
  tx(() => {
    run('INSERT INTO interactions(id,student_id,channel,direction,kind,body,meta,status,actor_id,provider_ref,at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, n.studentId, n.channel, n.direction, n.kind, n.body ?? '', JSON.stringify(n.meta || {}), n.status ?? null, n.actorId ?? null, n.ref ?? null, at);
    if (n.direction === 'in') {
      const missed = n.kind === 'call' && n.status !== 'completed';
      const needsReply = n.kind === 'message' || missed;
      if (needsReply) {
        run(`UPDATE students SET last_contact_at=?, last_channel=?, waiting_since=COALESCE(waiting_since,?), waiting_channel=?, waiting_text=? WHERE id=?`,
          at, n.channel, at, n.channel, missed ? 'Missed call' : redact(n.body || '').replace(/\n\n+/, ': ').replace(/\s+/g, ' ').slice(0, 140), n.studentId);
      } else {
        run('UPDATE students SET last_contact_at=?, last_channel=?, waiting_since=NULL, waiting_channel=NULL, waiting_text=NULL WHERE id=?', at, n.channel, n.studentId);
      }
    } else if (n.direction === 'out') {
      run(`UPDATE students SET last_contact_at=?, last_channel=?, first_out_at=COALESCE(first_out_at,?), waiting_since=NULL, waiting_channel=NULL, waiting_text=NULL WHERE id=?`,
        at, n.channel, at, n.studentId);
      const s = get<{ stage: string }>('SELECT stage FROM students WHERE id=?', n.studentId);
      if (s?.stage === 'New') setStage(n.studentId, 'Contacted', at + 1);
    }
  });
  if (!n.quiet) tellStudent(n.studentId);
  return id;
}

export function setStage(studentId: string, stage: string, at = Date.now()) {
  run('UPDATE students SET stage=?, stage_at=?, enrolled_at=CASE WHEN ?=\'Enrolled\' THEN ? ELSE enrolled_at END WHERE id=?', stage, at, stage, at, studentId);
  run("INSERT INTO interactions(id,student_id,channel,direction,kind,body,at) VALUES(?,?,'system','internal','system',?,?)", newId('int'), studentId, `Moved to ${stage}`, at);
}

export function timeline(studentId: string) {
  return all<any>(
    `SELECT i.id,i.channel,i.direction,i.kind,i.body,i.meta,i.status,i.at,u.name actor
       FROM interactions i LEFT JOIN users u ON u.id=i.actor_id WHERE i.student_id=? ORDER BY i.at, i.rowid`, studentId,
  ).map((i) => {
    const meta = JSON.parse(i.meta || '{}');
    delete meta.to; // provider routing details stay on the server
    return { ...i, body: i.direction === 'in' ? redact(i.body || '') : i.body, meta };
  });
}
