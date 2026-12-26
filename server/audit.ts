// Append-only access log. Each entry carries the hash of the one before it, so an edit or a removed row breaks the chain.
// The table also has triggers that reject UPDATE and DELETE.
import { all, get, run, tx } from './db.ts';
import { sha256 } from './crypto.ts';
import type { Ctx } from './types.ts';

export type AuditOpts = {
  type?: string; id?: string | null; name?: string | null; detail?: string | null;
  blocked?: boolean; actor?: string; at?: number;
};

export function audit(ctx: Ctx, action: string, o: AuditOpts = {}): number {
  return tx(() => {
    const prev = get<{ hash: string }>('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1')?.hash || 'genesis';
    const row = [
      o.at ?? Date.now(), ctx.user?.id ?? null, ctx.user?.name ?? o.actor ?? 'Unknown', ctx.user?.role ?? null,
      ctx.device?.id ?? null, ctx.device?.label ?? null, ctx.ip, ctx.office ? 'office' : 'outside', action,
      o.type ?? null, o.id ?? null, o.name ?? null, o.detail ?? null, o.blocked ? 'blocked' : 'allowed',
    ];
    const hash = sha256(prev + '\n' + JSON.stringify(row));
    const r = run(
      `INSERT INTO audit(at,actor_id,actor_name,role,device_id,device_label,ip,network,action,target_type,target_id,target_name,detail,result,prev_hash,hash)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ...row, prev, hash,
    );
    return Number(r.lastInsertRowid);
  });
}

/** Recomputes every hash from the first entry. Returns the first sequence number that does not match, if any. */
export function verifyChain(): { ok: boolean; entries: number; brokenAt: number | null } {
  let prev = 'genesis';
  let n = 0;
  for (const r of all<any>('SELECT * FROM audit ORDER BY seq')) {
    const row = [r.at, r.actor_id, r.actor_name, r.role, r.device_id, r.device_label, r.ip, r.network, r.action,
      r.target_type, r.target_id, r.target_name, r.detail, r.result];
    if (r.prev_hash !== prev || r.hash !== sha256(prev + '\n' + JSON.stringify(row))) return { ok: false, entries: n, brokenAt: r.seq };
    prev = r.hash;
    n++;
  }
  return { ok: true, entries: n, brokenAt: null };
}
