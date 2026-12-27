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

export function audit(ctx: Ctx, action: string, o: AuditOpts = {}): number {
  return tx(() => {
    const prev = get<{ hash: string }>('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1')?.hash || 'genesis';
    const row = [
      o.at ?? Date.now(), ctx.user?.id ?? null, ctx.user?.name ?? o.actor ?? 'Unknown', ctx.user?.role ?? null,
      ctx.device?.id ?? null, ctx.device?.label ?? null, ctx.ip, ctx.office ? 'office' : 'outside', action,
      o.type ?? null, o.id ?? null, o.name ?? null, o.detail ?? null, o.blocked ? 'blocked' : 'allowed',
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

/**
 * Recomputes every hash from the first entry, a page at a time. Returns the first sequence number that does not match.
 * Demo mode only: entries written before the chain was keyed are accepted as an unbroken run at the very start that a
 * keyed entry closes. A real office never has such entries, so there an unkeyed entry is a broken chain.
 */
export function verifyChain(): { ok: boolean; entries: number; brokenAt: number | null } {
  let prev = 'genesis';
  let n = 0;
  let after = 0;
  let keyed = false;
  let firstUnkeyed: number | null = null;
  for (;;) {
    const page = all<any>('SELECT * FROM audit WHERE seq>? ORDER BY seq LIMIT 2000', after);
    if (!page.length) break;
    for (const r of page) {
      const body = prev + '\n' + JSON.stringify(fields(r));
      if (r.prev_hash !== prev) return { ok: false, entries: n, brokenAt: r.seq };
      if (r.hash === mac(body)) keyed = true;
      else if (config.demo && !keyed && r.hash === sha256(body)) firstUnkeyed ??= r.seq;
      else return { ok: false, entries: n, brokenAt: r.seq };
      prev = r.hash;
      n++;
    }
    after = page[page.length - 1].seq;
  }
  if (firstUnkeyed !== null && !keyed) return { ok: false, entries: 0, brokenAt: firstUnkeyed };
  return { ok: true, entries: n, brokenAt: null };
}

/** Demo data made before the chain was keyed: at start, a keyed entry is written after the newest old one to close that run. */
export function sealUnkeyedChain() {
  if (!config.demo) return false;
  const last = get<any>('SELECT * FROM audit ORDER BY seq DESC LIMIT 1');
  if (!last || last.hash !== sha256(last.prev_hash + '\n' + JSON.stringify(fields(last)))) return false;
  audit({ ip: 'server', office: true, device: null, user: null }, 'audit.rekey', { actor: 'Server', detail: `Entries up to ${last.seq} were written before the log was keyed` });
  return true;
}
