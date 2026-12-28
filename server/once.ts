// A write that carries a `once` key is carried out a single time. A double click, a retry after a slow answer, or the
// same form sent again from a second tab gets the first answer back and creates nothing new. The memory is this
// process's own: it covers the seconds and minutes in which a repeat happens, not a restart.
const KEEP_MS = 10 * 60_000;
const MAX = 2_000;
const answers = new Map<string, { at: number; value: unknown }>();

/** A usable key is a short string the browser made when the form opened. Anything else means "no key". */
const usable = (key: unknown): key is string => typeof key === 'string' && key.length >= 8 && key.length <= 64;

/**
 * Runs `make`, unless the same `who` already sent this `key` to this `route` in the last ten minutes: then the first
 * answer is returned and `make` does not run. Without a usable key it simply runs `make`. A write that fails is
 * forgotten, so it can be tried again with the same key.
 */
export function once<T>(who: string, route: string, key: unknown, make: () => T): T {
  if (!usable(key)) return make();
  const k = `${who}\n${route}\n${key}`;
  const now = Date.now();
  const hit = answers.get(k);
  if (hit && hit.at > now - KEEP_MS) return hit.value as T;
  const value = make();
  answers.set(k, { at: now, value });
  if (value instanceof Promise) value.catch(() => { if (answers.get(k)?.value === value) answers.delete(k); });
  if (answers.size > MAX) prune(now);
  return value;
}

/** Keys come from browsers, so the memory is bounded: expired answers go first, then the oldest. */
function prune(now: number) {
  for (const [k, v] of answers) if (v.at <= now - KEEP_MS) answers.delete(k);
  for (const k of answers.keys()) {
    if (answers.size <= MAX) break;
    answers.delete(k);
  }
}
