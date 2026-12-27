// Working limits the owner can adjust from the Devices screen. The person who sets a limit is never the person it
// restrains: the owner cannot reveal a contact, and a manager, who can, cannot move the limit. Each limit has fixed
// bounds in code, so it can be tightened or loosened to suit the office but never switched off. Values live in settings.
import { config } from './config.ts';
import { setSetting, setting } from './db.ts';

export const LIMIT_BOUNDS = {
  viewLimit: { min: 10, max: 200, label: 'Records a counsellor can open in 10 minutes' },
  pageSize: { min: 10, max: 100, label: 'Rows per list page' },
  revealPerDay: { min: 0, max: 20, label: 'Contact reveals a manager can make per day' },
  idleMinutes: { min: 5, max: 240, label: 'Sign-out after no activity (minutes)' },
} as const;
export type LimitKey = keyof typeof LIMIT_BOUNDS;
export const LIMIT_KEYS = Object.keys(LIMIT_BOUNDS) as LimitKey[];

const defaults = (): Record<LimitKey, number> => ({
  viewLimit: config.viewLimit.counsellor, pageSize: config.pageSize, revealPerDay: config.revealPerDay, idleMinutes: config.idleMs / 60_000,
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

export function setLimit(key: LimitKey, value: number) {
  setSetting(`limit_${key}`, String(value));
  cache = null;
}
