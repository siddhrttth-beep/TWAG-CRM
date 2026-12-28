// "No data leaves the office": every data request must come from the office network AND from a registered device.
// A device proves itself by signing each request with a private key that was generated inside its browser and
// cannot be exported from it. A copied cookie or password is useless on any other machine.
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { audit } from './audit.ts';
import { config } from './config.ts';
import { sha256 } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { limits } from './limits.ts';
import { clientIp, forgetCidrs, networkOf, onOfficeNetwork } from './net.ts';
import { dropDevice } from './sse.ts';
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
  if (!id || !nonce || !sig || nonce.length > 64) return null;
  if (!/^\d{13}$/.test(ts)) return null; // a millisecond timestamp and nothing else: "x" must not slip past the freshness check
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
  nonces.set(`${id}:${nonce}`, Date.now() + 2 * MAX_SKEW_MS + 30_000); // kept for longer than any timestamp stays acceptable
  if (!row.last_seen_at || Date.now() - row.last_seen_at > 60_000) run('UPDATE devices SET last_seen_at=? WHERE id=?', Date.now(), id);
  return { id: row.id, label: row.label };
}

export function inspect(node: IncomingMessage, url: string, raw: Buffer): Inspection {
  const ip = clientIp(node);
  let network = onOfficeNetwork(ip);
  const device = verifyDevice(node, url, raw);
  // Hosted demo only (EDUCRM_DEMO_ROAMING=1): reviewers reach the demo over mobile data and shared lines whose address can change
  // between requests. A device already registered with the reviewer code brings its new address with it, as the code did the first time.
  // A real office never sets this, so there the network rule is absolute.
  if (!network && device && config.demoRoaming) {
    listReviewerAddress(ip, `Reviewer device "${device.label}" on a new address`);
    network = true;
  }
  return { ctx: { ip, office: network, device, user: null }, network, device: !!device, deviceId: String(node.headers['x-device-id'] || '') || null };
}

// Hosted demo only. A registered device is let in from any address there, so the addresses reviewers come from are
// listed for show, as the reviewer code lists the first one. Strangers decide how many there are, so the list is kept
// short: a fixed number of rows, each dropped a day after it was added. Networks a manager adds by hand are not touched.
const REVIEWER = 'reviewer';
const REVIEWER_ADDRESSES = 200;
const DAY_MS = 24 * 3_600_000;
/** Lists the address a reviewer's device is on. When the list is full the address is let in all the same, unlisted. */
export function listReviewerAddress(ip: string, label: string): boolean {
  if (get<{ n: number }>('SELECT COUNT(*) n FROM networks WHERE added_by=?', REVIEWER)!.n >= REVIEWER_ADDRESSES) return false;
  const added = Number(run('INSERT OR IGNORE INTO networks(cidr,label,added_by,added_at) VALUES(?,?,?,?)', networkOf(ip), label, REVIEWER, Date.now()).changes) > 0;
  if (added) forgetCidrs();
  return added;
}
/**
 * Hosted demo only, every ten minutes: reviewer addresses listed more than a day ago go, and so do devices that have
 * not been seen for a day, so neither list holds every visitor the demo ever had. A device with a session that could
 * still be used is never removed. A real office keeps every device and network until a manager removes it.
 */
export function tidyHostedDemo() {
  if (!config.demoRoaming) return { networks: 0, devices: 0 };
  const now = Date.now();
  return tx(() => {
    const networks = Number(run('DELETE FROM networks WHERE added_by=? AND added_at<?', REVIEWER, now - DAY_MS).changes);
    if (networks) forgetCidrs();
    const unseen = all<{ id: string }>('SELECT id FROM devices WHERE COALESCE(last_seen_at, enrolled_at)<? AND id NOT IN (SELECT device_id FROM sessions WHERE expires_at>?)', now - DAY_MS, now);
    for (const d of unseen) {
      run('DELETE FROM sessions WHERE device_id=?', d.id);
      run('DELETE FROM devices WHERE id=?', d.id);
      keys.delete(d.id);
      dropDevice(d.id);
    }
    return { networks, devices: unseen.length };
  });
}
setInterval(tidyHostedDemo, 10 * 60_000).unref();

let staffSeenAt = 0;
/** When someone signed in last asked for anything. The daily demo rebuild waits for a pause in this. */
export const staffLastSeenAt = () => staffSeenAt;

const lastDenied = new Map<string, { at: number; ref: number }>();
const DENIED_ROWS_PER_MINUTE = 30;
let minute = { start: 0, rows: 0, summary: 0 };
/**
 * Refuses the request and writes it to the access log: at most one row a minute per address, and a fixed number of
 * rows a minute in all, after which one summary row stands for the rest. The log cannot be deleted from, so nothing a
 * stranger sends (a made-up device id, a long path) may decide how many rows are written or what they say.
 */
export function deny(ins: Inspection, what: string): never {
  const now = Date.now();
  const key = ins.ctx.ip;
  let seen = lastDenied.get(key);
  if (!seen || now - seen.at > 60_000) {
    if (now - minute.start > 60_000) minute = { start: now, rows: 0, summary: 0 };
    let ref: number;
    if (minute.rows < DENIED_ROWS_PER_MINUTE) {
      const why = [!ins.network && 'Outside the office network', !ins.device && 'Device not registered'].filter(Boolean).join(' · ');
      ref = audit(ins.ctx, 'access.denied', { detail: `${why} (${what.slice(0, 80).replace(/\d/g, '#')})`, blocked: true, actor: ins.deviceId ? 'Unregistered device' : 'Unknown' });
      minute.rows++;
    } else {
      minute.summary ||= audit({ ip: 'many', office: false, device: null, user: null }, 'access.denied', { detail: `More than ${DENIED_ROWS_PER_MINUTE} addresses were refused this minute; the rest are not listed one by one`, blocked: true, actor: 'Many addresses' });
      ref = minute.summary;
    }
    if (lastDenied.size >= 5000) for (const [k, v] of lastDenied) if (now - v.at > 60_000 || lastDenied.size >= 5000) lastDenied.delete(k);
    lastDenied.set(key, (seen = { at: now, ref }));
  }
  throw new HttpError(403, 'perimeter', { network: ins.network, device: ins.device, ref: seen.ref });
}

export function cookie(node: IncomingMessage, name: string): string | null {
  for (const part of String(node.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try { return decodeURIComponent(v.join('=')); } catch { return null; } // a value that cannot be decoded is no cookie, not a server fault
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
  if (user.status !== 'active') { run('DELETE FROM sessions WHERE id=?', sid); throw new HttpError(401, 'signed_out'); }
  if (now - s.last_at > 60_000) {
    run('UPDATE sessions SET last_at=? WHERE id=?', now, sid);
    markPresent(user.id, now);
  }
  staffSeenAt = now;
  return { user, sid };
}

/** Attendance is a by-product of working: the first and last signed request of the day from a registered office device. */
export function markPresent(userId: string, now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  run('INSERT INTO attendance(user_id,day,first_at,last_at) VALUES(?,?,?,?) ON CONFLICT(user_id,day) DO UPDATE SET last_at=excluded.last_at', userId, d.getTime(), now, now);
}
