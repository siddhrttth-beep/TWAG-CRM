// Encryption at rest, look-up indexes, masking and password hashing. Node's own crypto only.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { config } from './config.ts';

export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString('base64url')}`;
export const token = () => randomBytes(32).toString('base64url');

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

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${scryptSync(pw, salt, 32).toString('base64')}`;
}
export function checkPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  const a = scryptSync(pw, Buffer.from(salt, 'base64'), 32);
  const b = Buffer.from(hash, 'base64');
  return a.length === b.length && timingSafeEqual(a, b);
}
export function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(sha256(a));
  const y = Buffer.from(sha256(b));
  return timingSafeEqual(x, y);
}
