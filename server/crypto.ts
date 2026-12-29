// Encryption at rest, look-up indexes, masking and password hashing. Node's own crypto only.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';
import { HttpError } from './types.ts';

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const token = () => randomBytes(32).toString('base64url');

let stable: { label: string; made: Map<string, number> } | null = null;
/** A new record id: nine random bytes after the prefix. Inside `withStableIds` the nine bytes are derived instead. */
export function newId(prefix: string): string {
  if (!stable) return `${prefix}_${randomBytes(9).toString('base64url')}`;
  const n = stable.made.get(prefix) || 0;
  stable.made.set(prefix, n + 1);
  return `${prefix}_${createHash('sha256').update(`${stable.label}\n${prefix}\n${n}`).digest().subarray(0, 9).toString('base64url')}`;
}
/**
 * The demo seed only. While `make` runs, every id is derived from `label`, its prefix and how many ids of that prefix
 * came before it, so the sample records get the same ids on every rebuild and on every start from an empty disk, and
 * a link to a sample student keeps working. `make` must not wait for anything: no request is served while it runs, so
 * nothing a person creates can be given one of these ids.
 */
export function withStableIds<T>(label: string, make: () => T): T {
  const outer = stable;
  stable = { label, made: new Map() };
  try { return make(); } finally { stable = outer; }
}

/** AES-256-GCM. Output is base64(iv | tag | ciphertext). */
export function seal(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.dataKey, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
export function unseal(blob: string): string {
  const b = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', config.dataKey, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export const normPhone = (p: string) => p.replace(/\D/g, '').slice(-10);
export const normEmail = (e: string) => e.trim().toLowerCase();
/** Keyed hash, so a number can be matched to a student without decrypting anything. */
export const blind = (v: string) => createHmac('sha256', config.indexKey).update(v).digest('hex');

export const maskPhone = (p: string) => {
  const d = normPhone(p);
  return d.length < 6 ? '•••••' : `${d.slice(0, 2)}••• ••${d.slice(-3)}`;
};
export const maskEmail = (e: string) => {
  const [user, domain] = normEmail(e).split('@');
  return `${user?.[0] || ''}•••@${domain || ''}`;
};
/** Masks phone numbers and emails that appear inside text. A number is nine or more digits in any script, however they
 *  are broken up: 98765 43210, 98765.43210, (98765) 43210, ९८७६५४३२१०. A slash or a colon ends a run, so a date and
 *  a time written together (15/01/2027 10:30) are left readable. */
export const redact = (t: string) =>
  t.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, (m) => maskEmail(m))
    .replace(/\+?\p{Nd}(?:[^\p{L}\p{Nd}\n/:]{0,2}\p{Nd}){8,}/gu, (m) => maskPhone(m));
/** The same, for every string inside a JSON value. */
export const redactDeep = (v: unknown): unknown =>
  typeof v === 'string' ? redact(v)
    : typeof v === 'number' ? (Math.abs(v) >= 1e8 ? redact(String(v)) : v)
    : Array.isArray(v) ? v.map(redactDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)]))
    : v;

// Passwords are stored as scrypt$salt$hash. One hash costs about 30 ms of processor time, which is a third of a second
// on a small instance. These two hold the only thread while they work, so they are for the start and the seed, when
// nothing is being served yet.
export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${scryptSync(pw, salt, 32).toString('base64')}`;
}
export function checkPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  return sameBytes(scryptSync(pw, Buffer.from(salt, 'base64'), 32), hash);
}
const sameBytes = (a: Buffer, hash: string) => {
  const b = Buffer.from(hash, 'base64');
  return a.length === b.length && timingSafeEqual(a, b);
};

// While requests are being served, the same hash runs on Node's worker threads instead: two at a time, the rest in a
// short line. The server goes on answering everyone else, the health check included, however many people sign in at
// once. When the line is full the caller is told so at once ("busy") rather than left to wait.
const HASHES_AT_ONCE = 2;
const HASHES_WAITING = 30;
let hashing = 0;
const waiting: (() => void)[] = [];
async function scryptInTurn(pw: string, salt: Buffer): Promise<Buffer> {
  if (hashing < HASHES_AT_ONCE) hashing++;
  else if (waiting.length >= HASHES_WAITING) throw new HttpError(503, 'busy');
  else await new Promise<void>((go) => waiting.push(go)); // woken by a hash that finishes, which hands its place over
  try {
    return await new Promise<Buffer>((done, fail) => scrypt(pw, salt, 32, (e, key) => (e ? fail(e) : done(key))));
  } finally {
    const next = waiting.shift();
    if (next) next();
    else hashing--;
  }
}
/** hashPassword for request handlers. Same stored format; refused with 503 "busy" when too many are already waiting. */
export async function hashPasswordAsync(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await scryptInTurn(pw, salt)).toString('base64')}`;
}
/** checkPassword for request handlers. */
export async function checkPasswordAsync(pw: string, stored: string): Promise<boolean> {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  return sameBytes(await scryptInTurn(pw, Buffer.from(salt, 'base64')), hash);
}
/**
 * A stored hash that no password matches, for checking a sign-in whose email is unknown. The check then costs one
 * hash, exactly like a wrong password for a real account, so the answer time says nothing about which emails exist.
 * It is random bytes in the stored format, so making it costs nothing: no password is hashed while the server starts.
 */
export const decoyHash = () => `scrypt$${randomBytes(16).toString('base64')}$${randomBytes(32).toString('base64')}`;
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a));
  const y = Buffer.from(sha256(b));
  return timingSafeEqual(x, y);
}
