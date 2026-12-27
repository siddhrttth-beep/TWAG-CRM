// The courses and colleges an office counsels for. Nothing is built in. Both lists grow on their own: a name typed
// under "Other" on any form, by any role, joins the list and keeps the spelling already on file, so "bba" and "BBA" do
// not become two entries. A manager can also add colleges ahead of time from Settings.
import { all, setSetting, setting } from './db.ts';

/** Invented college names, used only to fill the demo's sample students. None is a real institution, and a real office starts with none. */
export const COLLEGES = ['Saraswati Vale University', 'Kaveri Ridge Institute of Technology', 'Thar School of Business', 'Nilgiri Crest College of Design', 'Ganga Plains Nursing College', 'Vindhya Park University'];
export const LOST_REASONS = ['Joined another college', 'Fees too high', 'Not eligible', 'Stopped responding', 'Deferred to next year', 'Other'];
export const PAYMENT_KINDS = ['Application fee', 'Seat booking', 'Tuition instalment', 'Hostel fee'];
export const PAYMENT_MODES = ['UPI', 'Bank transfer', 'Card', 'Cash', 'Cheque'];

type Cache = { at: number; list: string[] };
const cache: Record<string, Cache> = {};
function distinct(key: string, sql: string, base: string[] = []) {
  const c = cache[key];
  if (c && Date.now() - c.at < 60_000) return c.list;
  const seen = new Map<string, string>();
  for (const v of [...base, ...all<{ v: string }>(sql).map((r) => r.v)]) if (v && !seen.has(v.toLowerCase())) seen.set(v.toLowerCase(), v);
  const list = [...seen.values()].sort((a, b) => a.localeCompare(b));
  cache[key] = { at: Date.now(), list };
  return list;
}
export const courseList = () => distinct('course', 'SELECT DISTINCT course v FROM students WHERE course IS NOT NULL');
/** Colleges a manager has added ahead of time. */
export const offeredColleges = (): string[] => { try { const v = JSON.parse(setting('colleges', '[]')); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; } };
export function setOfferedColleges(list: string[]) { setSetting('colleges', JSON.stringify(list)); forgetCatalog(); }
export const collegeList = () => distinct('college', 'SELECT college v FROM students WHERE college IS NOT NULL UNION SELECT college_advised v FROM students WHERE college_advised IS NOT NULL', offeredColleges());
export const forgetCatalog = () => { for (const k of Object.keys(cache)) delete cache[k]; };

const tidy = (typed: string) => typed.replace(/\s+/g, ' ').trim();
export const knownCourse = (typed: string) => courseList().find((c) => c.toLowerCase() === tidy(typed).toLowerCase()) || tidy(typed);
export const knownCollege = (typed: string) => collegeList().find((c) => c.toLowerCase() === tidy(typed).toLowerCase()) || tidy(typed);
