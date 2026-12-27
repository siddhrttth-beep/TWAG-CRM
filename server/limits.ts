// Working limits. One rule decides who sets what: nobody sets a limit that binds themselves.
//  - Limits on counsellors and team leads are the manager's to adjust from the Settings screen, inside fixed bounds.
//  - Limits that also bind the manager (contact reveals, rows per page, idle sign-out, the manager's own record
//    limit) and the office networks are fixed when the server is installed, from its environment. No screen moves them.
import { config } from './config.ts';
import { setSetting, setting } from './db.ts';

export const LIMIT_BOUNDS = {
  viewLimit: { min: 10, max: 200, label: 'Records a counsellor can open in 10 minutes' },
  leadViewLimit: { min: 20, max: 300, label: 'Records a team lead can open in 10 minutes' },
} as const;
export type LimitKey = keyof typeof LIMIT_BOUNDS;
export const LIMIT_KEYS = Object.keys(LIMIT_BOUNDS) as LimitKey[];

const defaults = (): Record<LimitKey, number> => ({ viewLimit: config.viewLimit.counsellor, leadViewLimit: config.viewLimit.lead });
let cache: Record<LimitKey, number> | null = null;

/** The adjustable limits in force right now. A stored value outside its bounds is ignored in favour of the default. */
function adjustable(): Record<LimitKey, number> {
  if (cache) return cache;
  const out = defaults();
  for (const k of LIMIT_KEYS) {
    const raw = setting(`limit_${k}`, '');
    const v = Number(raw);
    if (raw !== '' && Number.isInteger(v) && v >= LIMIT_BOUNDS[k].min && v <= LIMIT_BOUNDS[k].max) out[k] = v;
  }
  return (cache = out);
}

/** Every limit in force: the two a manager can adjust, and the ones fixed at install. */
export const limits = () => ({
  ...adjustable(), managerViewLimit: config.viewLimit.manager, pageSize: config.pageSize, revealPerDay: config.revealPerDay, idleMinutes: config.idleMs / 60_000,
});
/** Records someone of this role can open in ten minutes before their account pauses. */
export const viewLimitFor = (role: string) => (role === 'manager' ? config.viewLimit.manager : role === 'lead' ? adjustable().leadViewLimit : adjustable().viewLimit);

/** What is fixed at install, for display: the manager can read these and cannot change them. */
export const FIXED_LIMITS = () => [
  { label: 'Contact reveals a manager can make per day', value: config.revealPerDay },
  { label: 'Records a manager can open in 10 minutes', value: config.viewLimit.manager },
  { label: 'Rows per list page', value: config.pageSize },
  { label: 'Sign-out after no activity (minutes)', value: config.idleMs / 60_000 },
];

export function setLimit(key: LimitKey, value: number) {
  setSetting(`limit_${key}`, String(value));
  cache = null;
}
