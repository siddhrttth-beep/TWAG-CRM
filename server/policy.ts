// Rules that act while someone is working: the bulk-viewing limits and the pause they lead to, the sign-in and
// registration throttles, and the reveal limit.
import { audit } from './audit.ts';
import { config } from './config.ts';
import { newId } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { perAddress, viewLimitFor } from './limits.ts';
import { clientKey } from './net.ts';
import { SAMPLE_SIGN_INS } from './seed.ts';
import { dropDevice, dropUser, publish } from './sse.ts';
import { HttpError, type Ctx, type Student, type User } from './types.ts';

const REOPEN_MS = 5 * 60_000;
const LIST_VIEWS = 80;

/**
 * The one switch for the public demo's gentler rules. Nothing else may decide this.
 *
 * On the hosted demo (EDUCRM_DEMO_ROAMING=1, which a real office never sets) the three sample sign-ins shown on the
 * sign-in screen are used by many strangers at the same time, often from one room and one address. For those three
 * accounts there, a limit acts on the one browser that passed it and leaves every other visitor alone. For any other
 * account, and for every account anywhere else, a limit acts on the account as a whole.
 */
export function sharedSignIn(u: { id: string } | null | undefined): boolean {
  return config.demoRoaming && !!u && SAMPLE_SIGN_INS.has(u.id);
}

/**
 * Whose views are counted together, and from when: the whole account's over the whole window, or, on a shared sign-in,
 * one browser's since its last pause began. That pause was the answer to the views before it; were they counted again,
 * the browser would be stopped by its first new record after the wait it was told about.
 */
function viewer(ctx: Ctx): { sql: string; args: string[]; since: number } {
  if (!(sharedSignIn(ctx.user) && ctx.device)) return { sql: '', args: [], since: 0 };
  return { sql: ' AND device_id=?', args: [ctx.device.id], since: holds.get(`${ctx.user!.id}|${ctx.device.id}`)?.began || 0 };
}
/** The same as a name, for what is remembered per viewer (see auditOnce). */
export const viewerKey = (ctx: Ctx) => (sharedSignIn(ctx.user) && ctx.device ? `${ctx.user!.id}|${ctx.device.id}` : `${ctx.user?.id}`);

/** Logs the view. Opening more distinct students than the limit inside the window pauses the viewer and alerts managers. */
export function guardStudentView(ctx: Ctx, s: Student) {
  const u = ctx.user!;
  const now = Date.now();
  const mine = viewer(ctx);
  const again = get(`SELECT 1 FROM audit WHERE actor_id=? AND target_id=? AND action='student.view' AND result='allowed' AND at>?${mine.sql} LIMIT 1`, u.id, s.id, now - REOPEN_MS, ...mine.args);
  if (again) return;
  const limit = viewLimitFor(u.role);
  const opened = get<{ n: number }>(`SELECT COUNT(DISTINCT target_id) n FROM audit WHERE actor_id=? AND action='student.view' AND result='allowed' AND at>?${mine.sql}`, u.id, Math.max(now - config.viewWindowMs, mine.since), ...mine.args)!.n;
  if (opened >= limit) {
    const minutes = Math.round(config.viewWindowMs / 60_000);
    audit(ctx, 'student.view', { type: 'student', id: s.id, name: s.name, detail: `Record ${opened + 1} in ${minutes} minutes`, blocked: true });
    stopViewer(ctx, `Opened ${opened + 1} student records in ${minutes} minutes.`);
  }
  audit(ctx, 'student.view', { type: 'student', id: s.id, name: s.name });
}

/** Paging through the list is bulk viewing too: list pages and searches are counted together, and too many pause the viewer. */
export function guardListViews(ctx: Ctx) {
  const mine = viewer(ctx);
  const recent = get<{ n: number }>(`SELECT COUNT(*) n FROM audit WHERE actor_id=? AND action IN('students.list','students.search') AND result='allowed' AND at>?${mine.sql}`, ctx.user!.id, Math.max(Date.now() - config.viewWindowMs, mine.since), ...mine.args)!.n;
  if (recent < LIST_VIEWS) return;
  audit(ctx, 'students.list', { detail: `List page ${recent + 1} in 10 minutes`, blocked: true });
  stopViewer(ctx, `Paged through the student list ${recent + 1} times in 10 minutes.`);
}

/** A viewing limit was passed: stop whoever passed it, alert the people who review it and refuse the request. */
function stopViewer(ctx: Ctx, detail: string): never {
  const u = ctx.user!;
  if (sharedSignIn(u) && ctx.device) throw new HttpError(423, 'paused', { liftsAt: holdDevice(u, ctx.device, detail) });
  pauseUser(u, `${u.name}'s account is paused`, detail);
  throw new HttpError(423, 'paused');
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

// A shared sign-in is never paused as a whole. The browser that passed the limit is signed out and kept out of that
// account for a short, stated time; the same alert goes to the people who review it, and "Resume" on it lets the
// browser back in at once. When the browser is let back in, its count starts again from the moment the hold began
// (see `viewer`). Kept in memory: a restart lifts a hold a little early, which harms nobody.
const HOLD_MS = 2 * 60_000;
const HOLDS_MAX = 5_000;
const holds = new Map<string, { began: number; liftsAt: number }>(); // "user|device" → its last hold
function holdDevice(u: User, device: { id: string; label: string }, detail: string): number {
  const now = Date.now();
  const liftsAt = now + HOLD_MS;
  const title = `${u.name}'s account is paused on one device`;
  const text = `${detail} Only the device "${device.label}" is paused, for ${HOLD_MS / 60_000} minutes.`;
  tx(() => {
    run('DELETE FROM sessions WHERE user_id=? AND device_id=?', u.id, device.id);
    // One open alert per account: a room of visitors trying the limit must not bury the reviewer's list.
    const open = get<{ id: string }>("SELECT id FROM alerts WHERE kind='paused' AND user_id=? AND resolved_at IS NULL ORDER BY at DESC LIMIT 1", u.id);
    if (open) run('UPDATE alerts SET title=?, detail=?, at=? WHERE id=?', title, text, now, open.id);
    else run('INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES(?,?,?,?,?,?)', newId('alt'), 'paused', u.id, title, text, now);
  });
  const key = `${u.id}|${device.id}`;
  holds.delete(key);
  makeRoom(holds, HOLDS_MAX);
  holds.set(key, { began: now, liftsAt });
  dropDevice(device.id);
  publish('alert', {}, (x) => x.role !== 'counsellor');
  return liftsAt;
}
/** When a paused browser may sign in to this account again (a millisecond timestamp), or 0 when it is not paused. */
export function heldUntil(userId: string, deviceId: string): number {
  const until = holds.get(`${userId}|${deviceId}`)?.liftsAt || 0;
  return until > Date.now() ? until : 0;
}

/** Open alerts this person may see. A team lead sees and acts on alerts about their own team only. */
export function openAlerts(u: User) {
  return all<{ id: string; kind: string; userId: string | null; title: string; detail: string; at: number }>(
    `SELECT id,kind,user_id userId,title,detail,at FROM alerts WHERE resolved_at IS NULL ${u.role === 'lead' ? 'AND (user_id IS NULL OR user_id IN (SELECT id FROM users WHERE team=?))' : ''} ORDER BY at DESC`,
    ...(u.role === 'lead' ? [u.team || ''] : []));
}

export function resumeUser(userId: string) {
  run("UPDATE users SET status='active', paused_at=NULL WHERE id=?", userId);
  for (const [k, h] of holds) if (k.startsWith(`${userId}|`)) h.liftsAt = 0; // and any browser paused on it is let back in
}

/** In the public demo a paused test account comes back after 15 minutes, so one visitor cannot lock out the next. */
export function demoAutoResume(u: { id: string; status: string; paused_at: number | null }) {
  if (config.demo && u.status === 'paused' && u.paused_at && Date.now() - u.paused_at > 15 * 60_000) {
    resumeUser(u.id);
    run("UPDATE alerts SET resolved_at=?, resolved_by='demo' WHERE user_id=? AND resolved_at IS NULL", Date.now(), u.id);
    u.status = 'active';
  }
}

// ── Searching ────────────────────────────────────────────────────────────────────────────────────────────────────
// A name typed letter by letter arrives as one request per letter. That is one look, not a dozen, so a term that
// only adds letters to the term this session searched a moment ago is logged as "students.refine", which the paging
// limit does not count. Every term still gets its row in the access log.
//
// Adding letters is free only while a counted search stands behind it. Going back to a shorter term is a search, and
// if the log already holds that search the term costs nothing; the next term built on it is then counted. Without
// that, walking a, ab, a, ac, a, ad … would read page after page for the price of one search.
const REFINE_MS = 30_000;
const TYPED_MAX = 5_000;
const typed = new Map<string, { q: string; what: string; at: number; as: string; paid: boolean }>(); // session → its last page-1 term
/**
 * Logs one search request. `write` writes the access-log row under the action it is given and says whether a row was
 * written (false when the same term was already logged inside the window).
 */
export function logSearch(sid: string, q: string, what: string, page: number, write: (action: string) => boolean) {
  const now = Date.now();
  const term = q.toLowerCase();
  const prev = typed.get(sid);
  const follows = page === 1 && !!prev && prev.what === what && now - prev.at < REFINE_MS && term.startsWith(prev.q);
  // The same term again (a screen that reloads itself) is the same log entry as before, so nothing new is written.
  const action = follows && term === prev!.q ? prev!.as : follows && prev!.paid ? 'students.refine' : 'students.search';
  const wrote = write(action);
  if (page !== 1) return;
  typed.delete(sid);
  makeRoom(typed, TYPED_MAX);
  typed.set(sid, { q: term, what, at: now, as: action, paid: (follows && prev!.paid) || (wrote && action === 'students.search') });
}

// ── Sign-in throttle ─────────────────────────────────────────────────────────────────────────────────────────────
// Five wrong passwords lock an email for fifteen minutes for whoever sent them: the address they came from, or, on a
// shared sign-in, the one browser, so one visitor's typing cannot lock a sample account for a whole room.
const LOCK_TRIES = 5;
const LOCK_MS = 15 * 60_000;
const TRIES_MAX = 10_000;
// One browser may fail twenty times in ten minutes whatever emails it tries, so trying a new email each time does not
// get past the lock. There is no limit across an address: a whole office, or a room of visitors, shares one.
const DEVICE_FAILS = 20;
const DEVICE_FAILS_MS = 10 * 60_000;
// For each lock key: how many wrong passwords it has sent, when they are forgotten, and how many of its tries are
// being checked at this moment. A try that is being checked has not failed, and is never counted as if it had.
type Tries = { failed: number; checking: number; until: number };
const tries = new Map<string, Tries>();
const beingChecked = (_key: string, t: Tries) => t.checking > 0; // such an entry is never dropped to make room
function triesOf(key: string): Tries | undefined {
  const t = tries.get(key);
  if (t && t.until < Date.now()) t.failed = 0; // its wrong passwords have been forgotten
  return t;
}
export function loginAllowed(key: string) {
  return (triesOf(key)?.failed || 0) < LOCK_TRIES;
}
export function loginFailed(key: string) {
  const t = triesOf(key) || { failed: 0, checking: 0, until: 0 };
  t.failed++;
  t.until = Date.now() + LOCK_MS;
  tries.delete(key); // to the back, so the front of the map is the key that failed longest ago
  makeRoom(tries, TRIES_MAX, beingChecked);
  tries.set(key, t);
}
export function loginOk(key: string) {
  const t = tries.get(key);
  if (t?.checking) t.failed = 0; // other tries on this key are still being checked, and that count has to stay
  else tries.delete(key);
}

/**
 * Admits one sign-in try, or refuses it. The password is checked off the main thread, so several tries on one key can
 * be under way together. Together with the wrong passwords already sent they are kept to five, because every one of
 * them may turn out wrong: tries that arrive at the same moment cannot get past the lock. A try that finds five under
 * way is told "busy" (503), not "too many tries": nobody has typed anything wrong, and it works a moment later.
 * The caller reports how the check ended with `checked`, and calls `signedIn` when the sign-in goes through.
 */
export function signInTry(ctx: Ctx, email: string, u: { id: string } | undefined) {
  const lock = `${sharedSignIn(u) ? ctx.device!.id : clientKey(ctx.ip)}|${email}`;
  const device = `signin:${ctx.device!.id}`;
  if (!loginAllowed(lock) || guesses.spent(device, DEVICE_FAILS)) throw new HttpError(429, 'slow_down');
  const t = tries.get(lock) || { failed: 0, checking: 0, until: 0 };
  if (t.failed + t.checking >= LOCK_TRIES) throw new HttpError(503, 'busy');
  guesses.count(device, DEVICE_FAILS, DEVICE_FAILS_MS); // counted now, so tries that arrive together are counted together
  t.checking++;
  tries.set(lock, t); // no lock is dropped to make room for this: only a wrong password does that (see loginFailed)
  return {
    /** The check is over. `right` is left out when the password could not be checked at all, which is not a failure. */
    checked(right?: boolean) {
      t.checking--;
      if (right === false) loginFailed(lock);
      else {
        guesses.refund(device);
        // Nothing is kept for a key with no wrong password to remember, so tries that cost nothing cannot fill the map.
        if (!t.checking && !t.failed) tries.delete(lock);
      }
    },
    signedIn: () => loginOk(lock),
  };
}

// ── Registering a device ─────────────────────────────────────────────────────────────────────────────────────────
// Only refused codes are counted against an address, so a correct code is never turned away because other people on
// the same line registered. Ten refusals in ten minutes and the address is refused without its code being looked at,
// which is what stops guessing. Accepted registrations have ceilings of their own, per address and in all, because
// each one adds a device and two rows to a log that is never deleted.
const ENROL_MS = 10 * 60_000;
const WRONG_CODES = 10;
const ENROLLED_PER_ADDRESS = 60;
const ENROLLED_IN_ALL = 300;
const wrongCodes = (ip: string) => `enrol:${clientKey(ip)}`;
/**
 * Refuses a registration try from an address that has sent too many wrong codes. The one exception is the hosted
 * demo's reviewer code: it is printed on the sign-in screen, so there is nothing to guess, and one visitor sending
 * wrong codes must not stop the rest of the room from registering.
 */
export function enrolTry(ip: string, code: string) {
  if (guesses.spent(wrongCodes(ip), WRONG_CODES) && !(config.demoRoaming && code === config.demoEnrolCode.toUpperCase())) throw new HttpError(429, 'slow_down');
}
/** A code was refused: count it against the address it came from. */
export const enrolRefused = (ip: string) => guesses.count(wrongCodes(ip), WRONG_CODES, ENROL_MS);
/** A code was accepted: keep registrations under their ceilings, or refuse this one with 429. */
export function enrolAccepted(ip: string) {
  guesses.count(`enrolled:${clientKey(ip)}`, ENROLLED_PER_ADDRESS, ENROL_MS);
  guesses.count('enrolled:all', ENROLLED_IN_ALL, ENROL_MS);
}

export function revealsToday(userId: string): number {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return get<{ n: number }>("SELECT COUNT(*) n FROM audit WHERE actor_id=? AND action='contact.reveal' AND result='allowed' AND at>?", userId, start.getTime())!.n;
}

// ── Counters ─────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Fixed-window counters that remember about `room` keys. Keys are chosen by whoever is calling, so a full table drops
 * its oldest to take a new one, except the ones `keep` names: a ceiling across everyone, or a signed-in person's own
 * limit, must not be pushed out by a crowd of new addresses. Those keys are as few as the people and devices are.
 */
function counters(room: number, keep: (key: string) => boolean) {
  const windows = new Map<string, { n: number; reset: number }>();
  const current = (key: string) => {
    const w = windows.get(key);
    return w && w.reset >= Date.now() ? w : undefined;
  };
  return {
    /** Counts one more for `key`, or refuses with 429 when that is more than `max` inside its window. */
    count(key: string, max: number, windowMs: number) {
      const w = current(key);
      if (w) {
        if (++w.n > max) throw new HttpError(429, 'slow_down');
        return;
      }
      windows.delete(key); // a new window goes to the back, so the front of the map is always its oldest window
      makeRoom(windows, room, keep);
      windows.set(key, { n: 1, reset: Date.now() + windowMs });
    },
    /** True when `key` has used up `max` in its current window. Counts nothing. */
    spent: (key: string, max: number) => (current(key)?.n || 0) >= max,
    /** Takes one count back, for a try that turned out not to be what the limit is for. */
    refund(key: string) {
      const w = windows.get(key);
      if (w && w.n > 0) w.n--;
    },
    /** Forgets the windows that have ended. */
    sweep(now: number) {
      for (const [k, w] of windows) if (w.reset < now) windows.delete(k);
    },
  };
}
// What stands between a guesser and an enrolment code or a password is counted apart from everything else. A key
// here costs a wrong code or a failed sign-in to make, so the keys of the public pages, which cost a stranger
// nothing, can never push one of these out, however many addresses they come from.
const guesses = counters(10_000, (key) => key.endsWith(':all'));
const general = counters(20_000, (key) => !perAddress(key));
/** The fixed-window limiter for everything else: `max` per `windowMs` for `key`, then 429. */
export function rateLimit(key: string, max: number, windowMs: number) {
  general.count(key, max, windowMs);
}

/**
 * The keys of these maps come from strangers, so each map has a bound. A full map drops its oldest entries to take a
 * new one: maps keep insertion order, so those are at the front and making room costs the same however full it is.
 */
function makeRoom<V>(map: Map<string, V>, max: number, keep: (key: string, value: V) => boolean = () => false) {
  if (map.size < max) return;
  for (const [k, v] of map) {
    if (keep(k, v)) continue;
    map.delete(k);
    if (map.size < max) return;
  }
}
// Entries that have run out are cleared once a minute, not while a request waits.
setInterval(() => {
  const now = Date.now();
  general.sweep(now);
  guesses.sweep(now);
  for (const [k, t] of tries) if (t.until < now && !t.checking) tries.delete(k);
  // A hold is remembered after it lifts, for as long as the views before it would still be counted.
  for (const [k, h] of holds) if (h.liftsAt < now && now - h.began > config.viewWindowMs) holds.delete(k);
  for (const [k, t] of typed) if (now - t.at >= REFINE_MS) typed.delete(k);
}, 60_000).unref();
