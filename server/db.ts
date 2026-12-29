// SQLite through Node's built-in driver: one file, no database server, nothing to license.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { config, DATA_DIR } from './config.ts';
import { HttpError } from './types.ts';

export const db = new DatabaseSync(process.env.EDUCRM_DB || join(DATA_DIR, 'educrm.db'));
// A real office keeps the default: every commit is on the disk before the answer goes out, so no access-log row can be
// lost to a power cut. The demo's disk is thrown away at every restart, so there a commit waits for the journal only.
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=${config.demo ? 'NORMAL' : 'FULL'}; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;`);

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK(role IN('counsellor','lead','manager')),
  team TEXT, desk TEXT, courses TEXT NOT NULL DEFAULT '[]', pass_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', presence TEXT NOT NULL DEFAULT 'available', paused_at INTEGER, created_at INTEGER);

CREATE TABLE IF NOT EXISTS devices(
  id TEXT PRIMARY KEY, label TEXT NOT NULL, public_key TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
  enrolled_by TEXT, enrolled_at INTEGER NOT NULL, last_seen_at INTEGER, user_agent TEXT);

CREATE TABLE IF NOT EXISTS enrol_codes(
  code_hash TEXT PRIMARY KEY, label TEXT NOT NULL, created_by TEXT, created_at INTEGER NOT NULL,
  expires_at INTEGER, uses_left INTEGER, adds_network INTEGER NOT NULL DEFAULT 0);

CREATE TABLE IF NOT EXISTS networks(cidr TEXT PRIMARY KEY, label TEXT NOT NULL, added_by TEXT, added_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, last_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS students(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, course TEXT, intake TEXT, city TEXT, language TEXT, best_time TEXT, marks TEXT,
  stage TEXT NOT NULL DEFAULT 'New', stage_at INTEGER, enrolled_at INTEGER, owner_id TEXT, source TEXT, campaign TEXT,
  phone_enc TEXT, phone_idx TEXT, phone_mask TEXT, email_enc TEXT, email_idx TEXT, email_mask TEXT,
  consent_purpose TEXT, consent_at INTEGER, consent_channels TEXT NOT NULL DEFAULT '[]',
  next_step TEXT, next_due_at INTEGER, created_at INTEGER NOT NULL, first_out_at INTEGER,
  last_contact_at INTEGER, last_channel TEXT, waiting_since INTEGER, waiting_channel TEXT, waiting_text TEXT);

CREATE TABLE IF NOT EXISTS interactions(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, channel TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN('in','out','internal')),
  kind TEXT NOT NULL CHECK(kind IN('message','call','session','visit','note','system')),
  body TEXT, meta TEXT NOT NULL DEFAULT '{}', status TEXT, actor_id TEXT, provider_ref TEXT, at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS appointments(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('call','video','visit')),
  start_at INTEGER NOT NULL, minutes INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'booked', place TEXT, room_url TEXT);

CREATE TABLE IF NOT EXISTS audit(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_id TEXT, actor_name TEXT, role TEXT,
  device_id TEXT, device_label TEXT, ip TEXT, network TEXT, action TEXT NOT NULL,
  target_type TEXT, target_id TEXT, target_name TEXT, detail TEXT, result TEXT NOT NULL,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;

CREATE TABLE IF NOT EXISTS alerts(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, user_id TEXT, title TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL,
  resolved_at INTEGER, resolved_by TEXT);

CREATE TABLE IF NOT EXISTS outbox(
  id TEXT PRIMARY KEY, channel TEXT NOT NULL, interaction_id TEXT, payload TEXT NOT NULL, mode TEXT NOT NULL, at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS chats(token_hash TEXT PRIMARY KEY, student_id TEXT NOT NULL, created_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS payments(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0), kind TEXT NOT NULL, mode TEXT NOT NULL,
  note TEXT, at INTEGER NOT NULL, by_id TEXT, voided_at INTEGER, voided_by TEXT);

CREATE TABLE IF NOT EXISTS attendance(user_id TEXT NOT NULL, day INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY(user_id, day));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS notices(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, link TEXT, at INTEGER NOT NULL, read_at INTEGER);

CREATE TABLE IF NOT EXISTS staff_messages(
  id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT, body TEXT NOT NULL, student_id TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS staff_seen(user_id TEXT NOT NULL, peer TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, peer));

CREATE TABLE IF NOT EXISTS escalations(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, raised_by TEXT NOT NULL, team TEXT, level TEXT NOT NULL CHECK(level IN('lead','manager')),
  reason TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL,
  moved_at INTEGER, moved_how TEXT, resolved_at INTEGER, resolved_by TEXT, resolution TEXT);
`);

// Databases made by an earlier version are brought up to date here. Each step checks before it changes anything, so it is safe to run on every start.
const columns = (table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const addColumn = (table: string, name: string, type: string) => { if (!columns(table).includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`); };
const usersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() as { sql: string }).sql;
if (usersSql.includes("'frontdesk'")) {
  // The role list lives in a CHECK, which SQLite cannot alter in place: copy the table under the new rule. An earlier
  // version had two more roles; an owner becomes a manager; a front desk account becomes a counsellor that is switched off, so it takes no leads until a manager turns it on.
  db.exec(`PRAGMA foreign_keys=OFF; BEGIN;
    CREATE TABLE users_new(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK(role IN('counsellor','lead','manager')),
      team TEXT, desk TEXT, courses TEXT NOT NULL DEFAULT '[]', pass_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', presence TEXT NOT NULL DEFAULT 'available', paused_at INTEGER, created_at INTEGER);
    INSERT INTO users_new(id,name,email,role,team,desk,courses,pass_hash,status,presence,paused_at,created_at)
      SELECT id,name,email,CASE role WHEN 'owner' THEN 'manager' WHEN 'frontdesk' THEN 'counsellor' ELSE role END,team,desk,courses,pass_hash,
             CASE role WHEN 'frontdesk' THEN 'off' ELSE status END, CASE role WHEN 'frontdesk' THEN 'away' ELSE presence END, paused_at, ${columns('users').includes('created_at') ? 'created_at' : 'NULL'} FROM users;
    DROP TABLE users; ALTER TABLE users_new RENAME TO users;
    UPDATE users SET status='off', presence='away' WHERE id IN('u_owner','u_desk');
    DELETE FROM sessions WHERE user_id IN(SELECT id FROM users WHERE status='off'); COMMIT; PRAGMA foreign_keys=ON;`);
}
addColumn('users', 'created_at', 'INTEGER');
for (const [name, type] of [['college', 'TEXT'], ['college_advised', 'TEXT'], ['fee_quoted', 'INTEGER'], ['lost_at', 'INTEGER'], ['lost_reason', 'TEXT']]) addColumn('students', name, type);

// Every index, one line each: its name, then the table and columns it covers. They are made here, after the lines above
// have added any missing column, and IF NOT EXISTS lets a database from an earlier version gain a new one at its next start.
const INDEXES: [name: string, on: string][] = [
  ['students_load', 'students(owner_id, stage, lost_at)'], // one person's students, and how many of them are open, counted without opening a record
  ['students_phone', 'students(phone_idx)'],
  ['students_email', 'students(email_idx)'],
  ['students_stage', 'students(stage, lost_at)'], // the pipeline's count and top rows for each stage
  ['students_recent', 'students(COALESCE(last_contact_at, created_at) DESC)'], // the list's order, so a page is read and not sorted
  ['students_waiting', 'students(waiting_since) WHERE waiting_since IS NOT NULL AND lost_at IS NULL'], // the waiting-for-a-reply queue
  ['interactions_student', 'interactions(student_id, at)'], // one student's timeline
  ['interactions_at_channel', 'interactions(at, channel, direction, kind, student_id)'], // the week's tallies by channel, answered from the index alone
  ['interactions_walkin', "interactions(at, student_id) WHERE channel='walkin' AND kind='visit'"], // today's and the week's walk-ins
  ['interactions_ref', 'interactions(provider_ref)'],
  ['appointments_owner', 'appointments(owner_id, start_at)'],
  ['appointments_student', 'appointments(student_id, start_at)'], // one student's sessions: the record, a hand-over, a booking sent twice
  ['audit_actor', 'audit(actor_id, action, at)'], // the viewing limit and the reveal limit
  ['audit_target', 'audit(target_id, at)'],
  ['audit_at', 'audit(at)'], // the access log's date filter and the day's counts
  ['payments_student', 'payments(student_id, at)'],
  ['notices_user', 'notices(user_id, at)'],
  ['staff_messages_pair', 'staff_messages(to_id, from_id, at)'],
  ['escalations_open', 'escalations(status, level)'],
];
for (const [name, on] of INDEXES) db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
// Indexes an earlier version made that a wider one above now stands in for: students_load and interactions_at_channel
// start with the same columns and carry more, so keeping the old ones would only slow every write.
for (const name of ['students_owner', 'interactions_at']) db.exec(`DROP INDEX IF EXISTS ${name}`);

type Param = string | number | bigint | null | Uint8Array | undefined | boolean;
type Bound = string | number | bigint | null | Uint8Array;
const cache = new Map<string, ReturnType<typeof db.prepare>>();
const stmt = (sql: string) => {
  let s = cache.get(sql);
  if (!s) cache.set(sql, (s = db.prepare(sql)));
  return s;
};

// The one place every value passes on its way into a statement, whichever route or module it comes from. SQLite keeps a
// whole number of any size up to 2^63, but the driver refuses to hand one beyond 2^53 back as a number, so a single
// such value (a date typed as 1e17) used to make its row, and every list holding it, fail to read from then on. A number
// is let through only if it reads back as written: finite, and no larger than the largest whole number JavaScript holds
// exactly. Fractions pass, because SQLite stores them as reals in any column and returns them unchanged. Nearly every
// number a caller can put here is a date or a time, so the refusal says so; a route that knows better checks its own
// field first and answers with its own code. Text is not looked at: digits bound as text to a whole-number column are
// stored as that number, however large, so a route turns what it was sent into a number before it binds it.
const LARGEST = Number.MAX_SAFE_INTEGER;
const LARGEST_BIG = BigInt(LARGEST);
const refuse = () => { throw new HttpError(400, 'bad_time'); };
function clean(p: Param[]): Bound[] {
  for (let i = 0; i < p.length; i++) {
    const v = p[i];
    if (typeof v === 'number') { if (!(Math.abs(v) <= LARGEST)) refuse(); } // false for NaN and the infinities too
    else if (v === undefined) p[i] = null;
    else if (typeof v === 'boolean') p[i] = v ? 1 : 0;
    else if (typeof v === 'bigint' && (v > LARGEST_BIG || v < -LARGEST_BIG)) refuse();
  }
  return p as Bound[];
}

// A database written before that check existed, or by another program, may still hold such a number. Reading must not
// fail on it, or the row could never be opened and put right: the statement is run again asking for whole numbers in
// full, and each comes back as the nearest number JavaScript can hold. Only statements that have just failed this way
// take this path, so the ordinary read pays nothing for it.
//
// The statement has already run once by then. Reading twice changes nothing, but a statement that writes and hands rows
// back (RETURNING) would write twice, so for the second run the database refuses every write: such a statement is not
// repeated, and its caller gets the first failure.
const wide = new Map<string, ReturnType<typeof db.prepare>>();
const outOfRange = (e: unknown) => (e as { code?: string } | null)?.code === 'ERR_OUT_OF_RANGE';
function reread(sql: string, p: Bound[], failure: unknown): Record<string, unknown>[] {
  let s = wide.get(sql);
  if (!s) { s = db.prepare(sql); s.setReadBigInts(true); wide.set(sql, s); }
  let rows: Record<string, unknown>[];
  db.exec('PRAGMA query_only=ON');
  try { rows = s.all(...p) as Record<string, unknown>[]; } catch { throw failure; } finally { db.exec('PRAGMA query_only=OFF'); }
  for (const r of rows) for (const k in r) if (typeof r[k] === 'bigint') r[k] = Number(r[k]);
  return rows;
}

export function all<T = any>(sql: string, ...p: Param[]): T[] {
  const bound = clean(p);
  try { return stmt(sql).all(...bound) as T[]; } catch (e) { if (!outOfRange(e)) throw e; return reread(sql, bound, e) as T[]; }
}
export function get<T = any>(sql: string, ...p: Param[]): T | undefined {
  const bound = clean(p);
  try { return stmt(sql).get(...bound) as T | undefined; } catch (e) { if (!outOfRange(e)) throw e; return reread(sql, bound, e)[0] as T | undefined; }
}
export const run = (sql: string, ...p: Param[]) => stmt(sql).run(...clean(p));

let depth = 0;
export function tx<T>(fn: () => T): T {
  if (depth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  depth++;
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    depth--;
  }
}

export const setting = (key: string, fallback = '') => get<{ value: string }>('SELECT value FROM settings WHERE key=?', key)?.value ?? fallback;
export const setSetting = (key: string, value: string) => run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
