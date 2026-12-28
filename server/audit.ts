// Append-only access log. Each entry carries a keyed hash (HMAC-SHA256) of itself and the entry before it, so an edit,
// a removed row or a re-computed chain shows up unless the writer also holds the audit key. The table also has
// triggers that reject UPDATE and DELETE.
import { createHmac } from 'node:crypto';
import { config } from './config.ts';
import { all, get, run, tx } from './db.ts';
import { sha256 } from './crypto.ts';
import type { Ctx } from './types.ts';

export type AuditOpts = {
  type?: string; id?: string | null; name?: string | null; detail?: string | null;
  blocked?: boolean; actor?: string; at?: number;
};

const mac = (s: string) => createHmac('sha256', config.auditKey).update(s).digest('hex');
const fields = (r: any) => [r.at, r.actor_id, r.actor_name, r.role, r.device_id, r.device_label, r.ip, r.network, r.action,
  r.target_type, r.target_id, r.target_name, r.detail, r.result];

// What is hashed has to be, character for character, what the database hands back, or an honest entry reads as altered
// for good. Two things used to break that: SQLite returns text only up to a NUL character, and it stores half of a
// surrogate pair (an emoji cut in two by a length limit) as U+FFFD. So text is put into its stored form before it is
// hashed: well-formed, and with every control character turned into a space, which also keeps one entry on one line
// whatever was typed. A number in a text column comes back as text, so it is hashed as text.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v).toWellFormed().replace(CONTROL, ' '));

export function audit(ctx: Ctx, action: string, o: AuditOpts = {}): number {
  return tx(() => {
    const prev = get<{ hash: string }>('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1')?.hash || 'genesis';
    const row = [
      o.at ?? Date.now(), ...[ctx.user?.id, ctx.user?.name ?? o.actor ?? 'Unknown', ctx.user?.role,
        ctx.device?.id, ctx.device?.label, ctx.ip, ctx.office ? 'office' : 'outside', action,
        o.type, o.id, o.name, o.detail, o.blocked ? 'blocked' : 'allowed'].map(text),
    ];
    const hash = mac(prev + '\n' + JSON.stringify(row));
    const r = run(
      `INSERT INTO audit(at,actor_id,actor_name,role,device_id,device_label,ip,network,action,target_type,target_id,target_name,detail,result,prev_hash,hash)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ...row, prev, hash,
    );
    return Number(r.lastInsertRowid);
  });
}

// ── Checking the chain ───────────────────────────────────────────────────────────────────────────────────────────
// Recomputing every hash from the first entry takes time in proportion to the log, and while it runs nothing else is
// answered. So the work is cut up. A request checks only the entries written since the last check. Everything older is
// read again from the first entry in the background, a slice at a time with a pause between slices, over and over.
//
// An entry altered after it was checked is therefore reported no later than one rest plus one pass after the change:
// RECHECK_MS + (entries / SLICE) * (PAUSE_MS + the time one step takes), which is 60 seconds plus about half a second
// for every thousand entries. The newest entry is checked on every request, so a log cut short shows at once.
const SLICE = 250; // entries per step: about 2 ms of work, some 20 ms on a tenth of a processor
const PAUSE_MS = 100; // between the steps of a background pass, so a pass takes about a fiftieth of one processor
const seconds = Number(process.env.EDUCRM_AUDIT_RECHECK_SECONDS);
const RECHECK_MS = (Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600 ? seconds : 60) * 1000; // rest between passes

/** `pending` counts entries written but not checked yet. It is 0 unless the log has grown faster than it is read, as it has just after a start with a long log. */
export type ChainStatus = { ok: boolean; entries: number; brokenAt: number | null; pending: number };

/** How far a walk along the chain has come: the last entry read, its hash, and what it has seen on the way. */
type Walk = { seq: number; hash: string; entries: number; keyed: boolean; firstUnkeyed: number | null };
const fromStart = (): Walk => ({ seq: 0, hash: 'genesis', entries: 0, keyed: false, firstUnkeyed: null });

/**
 * Checks the next slice of entries after `w` and moves `w` past the ones that fit. Demo mode only: entries written
 * before the chain was keyed are accepted as an unbroken run at the very start that a keyed entry closes. A real office
 * never has such entries, so there an unkeyed entry is a broken chain.
 */
function step(w: Walk): { brokenAt: number | null; end: boolean } {
  const page = all<any>('SELECT * FROM audit WHERE seq>? ORDER BY seq LIMIT ?', w.seq, SLICE);
  for (const r of page) {
    const body = w.hash + '\n' + JSON.stringify(fields(r));
    if (r.prev_hash !== w.hash) return { brokenAt: r.seq, end: false };
    if (r.hash === mac(body)) w.keyed = true;
    else if (config.demo && !w.keyed && r.hash === sha256(body)) w.firstUnkeyed ??= r.seq;
    else return { brokenAt: r.seq, end: false };
    w.seq = r.seq;
    w.hash = r.hash;
    w.entries++;
  }
  return { brokenAt: null, end: page.length < SLICE };
}
/** What a walk that found nothing out of place amounts to. An unkeyed run that no keyed entry has closed is a broken chain. */
const whole = (w: Walk, pending: number): ChainStatus => (!pending && w.firstUnkeyed !== null && !w.keyed
  ? { ok: false, entries: 0, brokenAt: w.firstUnkeyed, pending }
  : { ok: true, entries: w.entries, brokenAt: null, pending });

let tip = fromStart(); // how far the chain has been checked and found whole
let fault: ChainStatus | null = null; // an entry that did not fit. It stands until a complete pass finds every entry in order.
let rewalk: Walk | null = null; // the background pass in progress
let pass: Promise<ChainStatus> | null = null; // the same pass, for everyone waiting on its result
let hurry = false; // someone is waiting for the pass, so it does not pause between steps

/** The newest entry already checked must still be there, unchanged. If it is not, the log was cut short or rewritten from there. */
const tipGone = () => tip.seq > 0 && get<{ hash: string }>('SELECT hash FROM audit WHERE seq=?', tip.seq)?.hash !== tip.hash;

function found(brokenAt: number, entries: number): ChainStatus {
  if (rewalk) rewalk = fromStart(); // a pass already past this point must not report the chain whole
  return (fault = { ok: false, entries, brokenAt, pending: 0 });
}

/**
 * The state of the chain, without reading the whole log: the entries written since the last call are checked now, at
 * most one slice of them, and the older ones were last read in full by the background pass. Returns the first sequence
 * number that does not match.
 */
export function verifyChain(): ChainStatus {
  if (fault) return fault;
  if (tipGone()) return found(tip.seq, tip.entries - 1);
  const s = step(tip);
  if (s.brokenAt !== null) return found(s.brokenAt, tip.entries);
  return whole(tip, s.end ? 0 : get<{ n: number }>('SELECT COUNT(*) n FROM audit WHERE seq>?', tip.seq)!.n);
}

/**
 * Reads every entry again from the first and settles with the result. The work is done a slice at a time, so other
 * requests are answered in between, and everyone who asks while a pass is under way shares that pass.
 */
export function verifyWholeChain(): Promise<ChainStatus> {
  hurry = true;
  return startPass();
}
function startPass(): Promise<ChainStatus> {
  if (pass) return pass;
  const { promise, resolve, reject } = Promise.withResolvers<ChainStatus>();
  const end = () => { rewalk = pass = null; hurry = false; };
  const next = () => {
    try {
      const w = rewalk!;
      const s = step(w);
      if (s.brokenAt === null && !s.end) return void (hurry ? setImmediate(next) : setTimeout(next, PAUSE_MS).unref());
      // A chain that reads whole is still not whole if entries checked earlier are no longer in it: the log was cut
      // short, or cut short and then written on.
      const brokenAt = s.brokenAt ?? (w.seq < tip.seq ? w.seq + 1 : tipGone() ? tip.seq : null);
      if (brokenAt === null) { tip = w; fault = null; } else fault = { ok: false, entries: w.entries, brokenAt, pending: 0 };
      end();
      resolve(fault ?? whole(w, 0));
    } catch (e) {
      end();
      reject(e);
    }
  };
  rewalk = fromStart();
  pass = promise;
  next();
  return promise;
}
// The first pass starts with the server; each later one a rest after the one before. A pass that could not read the
// database (it is closing, or busy) is simply followed by the next.
const keepChecking = (after: number) => setTimeout(() => startPass().catch(() => {}).finally(() => keepChecking(RECHECK_MS)), after).unref();
keepChecking(PAUSE_MS);

/** Demo data made before the chain was keyed: at start, a keyed entry is written after the newest old one to close that run. */
export function sealUnkeyedChain() {
  if (!config.demo) return false;
  const last = get<any>('SELECT * FROM audit ORDER BY seq DESC LIMIT 1');
  if (!last || last.hash !== sha256(last.prev_hash + '\n' + JSON.stringify(fields(last)))) return false;
  audit({ ip: 'server', office: true, device: null, user: null }, 'audit.rekey', { actor: 'Server', detail: `Entries up to ${last.seq} were written before the log was keyed` });
  return true;
}
