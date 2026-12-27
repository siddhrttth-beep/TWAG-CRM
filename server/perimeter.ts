// "No data leaves the office": every data request must come from the office network AND from a registered device.
// A device proves itself by signing each request with a private key that was generated inside its browser and
// cannot be exported from it. A copied cookie or password is useless on any other machine.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { audit } from './audit.ts';
import { config } from './config.ts';
import { sha256 } from './crypto.ts';
import { get, run } from './db.ts';
import { limits } from './limits.ts';
import { clientIp, onOfficeNetwork } from './net.ts';
import { HttpError, type Ctx, type User } from './types.ts';

export type Inspection = { ctx: Ctx; network: boolean; device: boolean; deviceId: string | null };

const keys = new Map<string, KeyObject>();
const nonces = new Map<string, number>();
const MAX_SKEW_MS = 90_000;

setInterval(() => {
  const now = Date.now();
  for (const [n, exp] of nonces) if (exp < now) nonces.delete(n);
}, 30_000).unref();

export const forgetDeviceKey = (id: string) => keys.delete(id);

function verifyDevice(node: IncomingMessage, url: string, raw: Buffer): { id: string; label: string } | null {
  const h = node.headers;
  const id = String(h['x-device-id'] || '');
  const ts = String(h['x-ts'] || '');
  const nonce = String(h['x-nonce'] || '');
  const sig = String(h['x-sig'] || '');
  if (!id || !ts || !nonce || !sig || nonce.length > 64) return null;
  if (Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) return null;
  const row = get<{ id: string; label: string; public_key: string; last_seen_at: number | null }>(
    "SELECT id,label,public_key,last_seen_at FROM devices WHERE id=? AND status='active'", id);
  if (!row) return null;
  if (nonces.has(`${id}:${nonce}`)) return null; // replayed request
  try {
    let key = keys.get(id);
    if (!key) keys.set(id, (key = createPublicKey({ key: JSON.parse(row.public_key), format: 'jwk' })));
    const message = Buffer.from(`${node.method}\n${url}\n${ts}\n${nonce}\n${sha256(raw)}`);
    if (!verify('sha256', message, { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64'))) return null;
  } catch {
    return null;
  }
  nonces.set(`${id}:${nonce}`, Date.now() + 2 * MAX_SKEW_MS);
  if (!row.last_seen_at || Date.now() - row.last_seen_at > 60_000) run('UPDATE devices SET last_seen_at=? WHERE id=?', Date.now(), id);
  return { id: row.id, label: row.label };
}

export function inspect(node: IncomingMessage, url: string, raw: Buffer): Inspection {
  const ip = clientIp(node);
  const network = onOfficeNetwork(ip);
  const device = verifyDevice(node, url, raw);
  return { ctx: { ip, office: network, device, user: null }, network, device: !!device, deviceId: String(node.headers['x-device-id'] || '') || null };
}

const lastDenied = new Map<string, { at: number; ref: number }>();
/** Refuses the request and writes it to the access log (at most once a minute per address and device). */
export function deny(ins: Inspection, what: string): never {
  const key = `${ins.ctx.ip}|${ins.deviceId}`;
  let seen = lastDenied.get(key);
  if (!seen || Date.now() - seen.at > 60_000) {
    const why = [!ins.network && 'Outside the office network', !ins.device && 'Device not registered'].filter(Boolean).join(' · ');
    const ref = audit(ins.ctx, 'access.denied', { detail: `${why} (${what})`, blocked: true, actor: ins.deviceId ? 'Unregistered device' : 'Unknown' });
    lastDenied.set(key, (seen = { at: Date.now(), ref }));
  }
  throw new HttpError(403, 'perimeter', { network: ins.network, device: ins.device, ref: seen.ref });
}

export function cookie(node: IncomingMessage, name: string): string | null {
  for (const part of String(node.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

/** A session is valid only on the device it was created on. */
export function session(node: IncomingMessage, ins: Inspection): { user: User; sid: string } {
  const raw = cookie(node, 'sid');
  if (!raw) throw new HttpError(401, 'signed_out');
  const sid = sha256(raw);
  const now = Date.now();
  const s = get<{ user_id: string; device_id: string; expires_at: number; last_at: number }>('SELECT * FROM sessions WHERE id=?', sid);
  if (!s || s.expires_at < now || now - s.last_at > limits().idleMinutes * 60_000 || s.device_id !== ins.ctx.device?.id) {
    if (s) run('DELETE FROM sessions WHERE id=?', sid);
    if (s && s.device_id !== ins.ctx.device?.id) {
      // A session presented from a different device is treated as stolen: it is ended everywhere and logged.
      const owner = get<User>('SELECT id,name,email,role,team,desk,courses,status,presence,paused_at FROM users WHERE id=?', s.user_id) || null;
      audit({ ...ins.ctx, user: owner }, 'session.revoked', { detail: 'Session used from a different device', blocked: true });
    }
    throw new HttpError(401, 'signed_out');
  }
  const user = get<User>('SELECT id,name,email,role,team,desk,courses,status,presence,paused_at FROM users WHERE id=?', s.user_id);
  if (!user) throw new HttpError(401, 'signed_out');
  if (user.status === 'paused') throw new HttpError(423, 'paused');
  if (now - s.last_at > 60_000) run('UPDATE sessions SET last_at=? WHERE id=?', now, sid);
  return { user, sid };
}
