// SQLite through Node's built-in driver: one file, no database server, nothing to license.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { DATA_DIR } from './config.ts';

export const db = new DatabaseSync(process.env.EDUCRM_DB || join(DATA_DIR, 'educrm.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000;');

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
CREATE INDEX IF NOT EXISTS students_owner ON students(owner_id, stage);
CREATE INDEX IF NOT EXISTS students_phone ON students(phone_idx);
CREATE INDEX IF NOT EXISTS students_email ON students(email_idx);

CREATE TABLE IF NOT EXISTS interactions(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, channel TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN('in','out','internal')),
  kind TEXT NOT NULL CHECK(kind IN('message','call','session','visit','note','system')),
  body TEXT, meta TEXT NOT NULL DEFAULT '{}', status TEXT, actor_id TEXT, provider_ref TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS interactions_student ON interactions(student_id, at);
CREATE INDEX IF NOT EXISTS interactions_at ON interactions(at);
CREATE INDEX IF NOT EXISTS interactions_ref ON interactions(provider_ref);

CREATE TABLE IF NOT EXISTS appointments(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN('call','video','visit')),
  start_at INTEGER NOT NULL, minutes INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'booked', place TEXT, room_url TEXT);
CREATE INDEX IF NOT EXISTS appointments_owner ON appointments(owner_id, start_at);

CREATE TABLE IF NOT EXISTS audit(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor_id TEXT, actor_name TEXT, role TEXT,
  device_id TEXT, device_label TEXT, ip TEXT, network TEXT, action TEXT NOT NULL,
  target_type TEXT, target_id TEXT, target_name TEXT, detail TEXT, result TEXT NOT NULL,
  prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_actor ON audit(actor_id, action, at);
CREATE INDEX IF NOT EXISTS audit_target ON audit(target_id, at);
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
CREATE INDEX IF NOT EXISTS payments_student ON payments(student_id, at);

CREATE TABLE IF NOT EXISTS attendance(user_id TEXT NOT NULL, day INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY(user_id, day));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS notices(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, link TEXT, at INTEGER NOT NULL, read_at INTEGER);
CREATE INDEX IF NOT EXISTS notices_user ON notices(user_id, at);

CREATE TABLE IF NOT EXISTS staff_messages(
  id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT, body TEXT NOT NULL, student_id TEXT, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS staff_messages_pair ON staff_messages(to_id, from_id, at);
CREATE TABLE IF NOT EXISTS staff_seen(user_id TEXT NOT NULL, peer TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(user_id, peer));

CREATE TABLE IF NOT EXISTS escalations(
  id TEXT PRIMARY KEY, student_id TEXT NOT NULL, raised_by TEXT NOT NULL, team TEXT, level TEXT NOT NULL CHECK(level IN('lead','manager')),
  reason TEXT NOT NULL, note TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL,
  moved_at INTEGER, moved_how TEXT, resolved_at INTEGER, resolved_by TEXT, resolution TEXT);
CREATE INDEX IF NOT EXISTS escalations_open ON escalations(status, level);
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

type Param = string | number | bigint | null | Uint8Array | undefined | boolean;
const cache = new Map<string, ReturnType<typeof db.prepare>>();
const stmt = (sql: string) => {
  let s = cache.get(sql);
  if (!s) cache.set(sql, (s = db.prepare(sql)));
  return s;
};
const clean = (p: Param[]) => p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v)) as (string | number | bigint | null | Uint8Array)[];

export const all = <T = any>(sql: string, ...p: Param[]): T[] => stmt(sql).all(...clean(p)) as T[];
export const get = <T = any>(sql: string, ...p: Param[]): T | undefined => stmt(sql).get(...clean(p)) as T | undefined;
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
