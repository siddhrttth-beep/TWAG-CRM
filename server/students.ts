// Student records: who may see which student, what a browser is allowed to receive, how the timeline is written, and
// how a field a person typed is read before it is stored on a record.
import { blind, maskEmail, maskPhone, newId, normEmail, normPhone, redact, seal } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { publish } from './sse.ts';
import { HttpError, seesAll, type Channel, type Student, type User } from './types.ts';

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

/**
 * Tells open screens that a record changed. Only people who may open that record hear its id. `also` names one more
 * person to tell: the owner a record has just left, whose open screen would otherwise go on showing it as theirs.
 */
export function tellStudent(studentId: string, also?: string | null) {
  const s = get<Student>('SELECT * FROM students WHERE id=?', studentId);
  if (s) publish('interaction', { studentId }, (u) => u.id === also || canSee(u, s));
}

// ── Reading what a person typed. Each returns a clean value or refuses with a code the screens explain. ─────────
/** Left out of the request: missing, null or an empty string. */
export const absent = (v: unknown) => v === undefined || v === null || v === '';
/** A number from a request: a JSON number, or one written as text. An object, an array or true is not a number. */
export const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);

/** A line of text, trimmed. Anything but a string counts as not given. Text longer than the field holds is refused
 *  with the field's name and its limit: cutting it short without a word would lose what the person wrote. */
export function typed(v: unknown, max: number, field: string): string {
  if (typeof v !== 'string') return '';
  const t = v.trim();
  if (t.length > max) throw new HttpError(400, 'too_long', { field, max });
  return t;
}

const YEAR = 366 * 86_400_000;
/** A moment in milliseconds, for a column that holds a time. It must be a whole number within a year back and five
 *  years ahead: SQLite cannot hand back a whole number past 2^53, so one such value would make its row unreadable. */
export function moment(v: unknown, field: string, now = Date.now()): number {
  const t = num(v);
  if (!Number.isSafeInteger(t) || t < now - YEAR || t > now + 5 * YEAR) throw new HttpError(400, 'bad_time', { field });
  return t;
}

/** An amount in whole rupees, from `min` to five crore. */
export function wholeRupees(v: unknown, min: number): number {
  const n = Math.round(num(v));
  if (!(n >= min && n <= 50_000_000)) throw new HttpError(400, 'bad_amount');
  return n;
}

/**
 * A mobile number as a person typed it: ten digits once spaces, dashes, brackets, the country code (+91, 0091) and a
 * leading 0 are set aside. Null when none was given. A number that was given but does not come to ten digits is
 * refused: kept as "no number", nobody could ring the student and nobody would be told why.
 */
export function mobile(v: unknown): string | null {
  if (absent(v)) return null;
  const raw = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : null;
  if (raw === '') return null;
  if (raw === null || raw.length > 20 || !/^[\d\s()+.-]+$/.test(raw)) throw new HttpError(400, 'bad_phone');
  const ten = tenDigits(raw);
  if (ten.length !== 10) throw new HttpError(400, 'bad_phone');
  return ten;
}

/** The digits of a number without its country code (+91, 0091) or leading 0. Ten of them, when it is a whole number. */
export function tenDigits(typed: string): string {
  const d = typed.replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 14 && d.startsWith('0091') ? d.slice(4) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
}

/** An email address as typed, in lower case; null when none was given. One that was given but is not an address is
 *  refused, for the same reason as a number. */
export function emailTyped(v: unknown): string | null {
  const e = normEmail(typed(v, 120, 'email'));
  if (!e) return null;
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new HttpError(400, 'bad_email');
  return e;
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
/**
 * Creates a record. A name that is really a phone number or an email address is masked like one, since names are shown in clear.
 * A number or an address that is not one is left off rather than refused: this is also how a provider's message arrives,
 * and a sender id that is not a number must not cost the office the lead. What a person types is checked before it
 * gets here (see mobile and emailTyped).
 */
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
  // A time handed in by a provider is kept only if it is one a calendar can show. Anything else, such as a whole
  // number past 2^53 that could never be read back, becomes now.
  const at = typeof n.at === 'number' && n.at > 0 && n.at <= 8.64e15 ? n.at : Date.now();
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

export const TIMELINE_PAGE = 100;
/**
 * One page of a record's timeline, oldest first: the newest hundred entries, or the hundred before the entry whose id
 * is `before`. `earlier` is the id to send as `before` for the page before this one; null when this page starts at
 * the first entry. A record with years of messages opens as fast as a new one.
 */
export function timeline(studentId: string, before?: string) {
  const edge = before ? get<{ at: number; rowid: number }>('SELECT at, rowid FROM interactions WHERE id=? AND student_id=?', before, studentId) : undefined;
  if (before && !edge) throw new HttpError(404, 'not_found');
  const found = all<any>(
    `SELECT i.id,i.channel,i.direction,i.kind,i.body,i.meta,i.status,i.at,u.name actor
       FROM interactions i LEFT JOIN users u ON u.id=i.actor_id WHERE i.student_id=? ${edge ? 'AND (i.at, i.rowid) < (?, ?)' : ''}
      ORDER BY i.at DESC, i.rowid DESC LIMIT ?`, studentId, ...(edge ? [edge.at, edge.rowid] : []), TIMELINE_PAGE + 1);
  const rows = found.slice(0, TIMELINE_PAGE).reverse().map((i) => {
    const meta = JSON.parse(i.meta || '{}');
    delete meta.to; // provider routing details stay on the server
    delete meta.device; // and so does which screen placed a call
    return { ...i, body: i.direction === 'in' ? redact(i.body || '') : i.body, meta };
  });
  return { rows, earlier: found.length > TIMELINE_PAGE ? (rows[0].id as string) : null };
}

// ── Calls in progress. A call is "ringing" from the press of Call until the caller ends it with their notes. ────
/** No call is longer than this; the end-call route accepts four hours at most. */
export const CALL_MAX_MS = 4 * 3_600_000;
export type OpenCall = { id: string; state: string; started: number };
/**
 * Notes on a call which screen placed it. A call in progress belongs to that screen, not to everyone signed in to the
 * account: two people sharing one sample account on the public demo, or one person at two desks, each ring and end
 * their own call and keep their own notes.
 */
export const claimCall = (id: string, deviceId: string) => run("UPDATE interactions SET meta=json_set(meta,'$.device',?) WHERE id=?", deviceId, id);
/** The call this person has in progress with this student from this device, if any, so a reloaded screen can show it
 *  and end it. */
export const openCall = (studentId: string, userId: string, deviceId: string) => get<OpenCall>(
  `SELECT id, status state, at started FROM interactions
    WHERE student_id=? AND at>? AND kind='call' AND status='ringing' AND actor_id=? AND json_extract(meta,'$.device')=?
    ORDER BY at DESC, rowid DESC LIMIT 1`, studentId, Date.now() - CALL_MAX_MS, userId, deviceId);

/** A call nobody ended (the tab was closed, the connection dropped) would read "Calling" for ever. Past the longest
 *  call there can be, it is closed as not answered and the people looking at that record are told. */
export function endStaleCalls(now = Date.now()): number {
  const stale = all<{ id: string; student_id: string }>("SELECT id, student_id FROM interactions WHERE kind='call' AND status='ringing' AND at<=?", now - CALL_MAX_MS);
  for (const c of stale) run("UPDATE interactions SET status='no-answer' WHERE id=? AND status='ringing'", c.id);
  for (const studentId of new Set(stale.map((c) => c.student_id))) tellStudent(studentId);
  return stale.length;
}
// Every ten minutes is often enough: openCall already stops offering such a call the moment it is too old.
setInterval(() => { try { endStaleCalls(); } catch { /* the next pass tries again */ } }, 600_000).unref();
