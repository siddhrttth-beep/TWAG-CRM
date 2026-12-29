// Working limits. The manager runs the office, so every limit is the manager's to set from the Settings screen. Three
// things keep that honest: each limit has fixed bounds that no screen can move, every change is written to the
// tamper-evident access log with the old and new value, and team leads read that log.
import { config } from './config.ts';
import { setSetting, setting } from './db.ts';

export const LIMIT_BOUNDS = {
  viewLimit: { min: 10, max: 200, group: 'Counsellors', label: 'Records a counsellor can open in 10 minutes' },
  leadViewLimit: { min: 20, max: 300, group: 'Team leads', label: 'Records a team lead can open in 10 minutes' },
  leadRevealPerDay: { min: 0, max: 50, group: 'Team leads', label: 'Contacts a team lead can reveal in a day' },
  escalateHours: { min: 1, max: 72, group: 'Team leads', label: 'Hours to settle an escalation before it moves to the manager' },
  managerViewLimit: { min: 20, max: 300, group: 'Managers', label: 'Records a manager can open in 10 minutes' },
  pageSize: { min: 10, max: 100, group: 'Everyone', label: 'Rows on a list page' },
  idleMinutes: { min: 5, max: 240, group: 'Everyone', label: 'Minutes without activity before sign-out' },
  revealSeconds: { min: 10, max: 60, group: 'Everyone', label: 'Seconds a revealed contact stays on screen' },
  // A switch: 0 is off, 1 is on. It covers counts only; a list of students cannot be downloaded at either setting.
  summaryDownload: { min: 0, max: 1, group: 'Everyone', label: 'Download of summary figures, without student details', choices: ['Off', 'On'] },
} as const;
export type LimitKey = keyof typeof LIMIT_BOUNDS;
export const LIMIT_KEYS = Object.keys(LIMIT_BOUNDS) as LimitKey[];

/** Where each limit starts: the values the server was installed with. */
const defaults = (): Record<LimitKey, number> => ({
  viewLimit: config.viewLimit.counsellor, leadViewLimit: config.viewLimit.lead, leadRevealPerDay: config.revealPerDay,
  managerViewLimit: config.viewLimit.manager, pageSize: config.pageSize, idleMinutes: config.idleMs / 60_000,
  escalateHours: 4, revealSeconds: 20, summaryDownload: 0,
});
let cache: Record<LimitKey, number> | null = null;

/** The limits in force right now. A stored value outside its bounds is ignored in favour of the default. */
export function limits(): Record<LimitKey, number> {
  if (cache) return cache;
  const out = defaults();
  for (const k of LIMIT_KEYS) {
    const raw = setting(`limit_${k}`, '');
    const v = Number(raw);
    if (raw !== '' && Number.isInteger(v) && v >= LIMIT_BOUNDS[k].min && v <= LIMIT_BOUNDS[k].max) out[k] = v;
  }
  return (cache = out);
}
/** Records someone of this role can open in ten minutes before their account pauses. */
export const viewLimitFor = (role: string) => (role === 'manager' ? limits().managerViewLimit : role === 'lead' ? limits().leadViewLimit : limits().viewLimit);

export function setLimit(key: LimitKey, value: number) {
  setSetting(`limit_${key}`, String(value));
  cache = null;
}

// ── Counting tables ──────────────────────────────────────────────────────────────────────────────────────────────
/**
 * A table for the short-lived counters behind the rate limits and the sign-in throttle. Its keys are chosen by whoever
 * is calling (an address, an email), so it must not be able to grow without end or cost more as it fills:
 * - entries past their time are swept once a minute, not on the path of a request;
 * - it never holds more than `max` entries. When it is full, the entry that has gone longest without being set makes
 *   room (with one lifetime for all, that is the one nearest its end), skipping those `keep` names: counters that are
 *   not tied to a caller's address (a ceiling across everyone, a signed-in person's own limit) must not be pushed out
 *   by someone who keeps changing address. `perAddress` below tells the two kinds apart.
 */
export class Counters<V> extends Map<string, V> {
  #max: number;
  #expired: (value: V, now: number) => boolean;
  #keep: (key: string) => boolean;
  constructor(max: number, expired: (value: V, now: number) => boolean, keep: (key: string) => boolean = () => false) {
    super();
    this.#max = max;
    this.#expired = expired;
    this.#keep = keep;
    setInterval(() => this.sweep(), 60_000).unref();
  }
  sweep(now = Date.now()) {
    for (const [key, value] of this) if (this.#expired(value, now)) this.delete(key);
  }
  set(key: string, value: V) {
    // An entry set again becomes the newest, so the order is always by when each was last set.
    if (!this.delete(key) && this.size >= this.#max) {
      let oldest: string | undefined;
      for (const k of this.keys()) {
        oldest ??= k;
        if (!this.#keep(k)) { oldest = k; break; }
      }
      if (oldest !== undefined) this.delete(oldest); // every entry is one to keep: the bound still holds
    }
    return super.set(key, value);
  }
}

/**
 * True for a counter kept per caller address, such as "chat:203.0.113.7" or "book:2001:db8::7". What follows the
 * limit's name is what the count is kept against, and of the things that is today (an address, the word "all", an id
 * the server made) only an address has a dot or a colon in it. Anything else is taken as not tied to an address and
 * is never pushed out of a full table. So the one way for a new limit to go wrong is a key that has a dot or a colon
 * without being an address (an email, a time of day): it would make room the way an address does, and a flood of
 * addresses could clear it. Give such a limit a key without them. test/core.test.ts lists every key in use with the
 * kind it must be.
 */
export const perAddress = (key: string) => /[.:]/.test(key.slice(key.indexOf(':') + 1));
