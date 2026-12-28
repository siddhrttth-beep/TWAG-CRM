// What happens once at start, before the server listens.
//
// Demo mode (EDUCRM_DEMO=1) brings sample accounts, a reviewer code and synthetic students. Without it, none of that
// may open a door: the reviewer code is deleted, any account still on the demo password is switched off, nothing is
// seeded, and an empty system gets exactly one manager account and one one-time device code, printed here once.
import { audit, sealUnkeyedChain } from './audit.ts';
import { config, keysFromFiles } from './config.ts';
import { checkPassword, hashPassword, newId, normEmail, sha256, token } from './crypto.ts';
import { all, get, run, setSetting, setting, tx } from './db.ts';
import { refreshDemoData, seedIfEmpty } from './seed.ts';
import { tooWide } from './net.ts';
import type { Ctx } from './types.ts';

export class BootError extends Error {}
const SERVER: Ctx = { ip: 'server', office: true, device: null, user: null };
const code8 = () => token().replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();

export function prepare(log: (line: string) => void = console.log) {
  sealUnkeyedChain();
  for (const c of config.officeCidrs) if (tooWide(c)) log(`Warning: the office network ${c} in EDUCRM_OFFICE_CIDRS is very wide. Use the smallest range that covers the office.`);
  if (config.demo) {
    setSetting('demo_swept', '0');
    if (seedIfEmpty()) log('Seeded synthetic data.');
    if (refreshDemoData(true)) log('Demo data refreshed for today.');
    return;
  }

  if (setting('demo_swept', '0') !== '1') {
    const codes = Number(run('DELETE FROM enrol_codes WHERE code_hash=? OR adds_network=1', sha256(config.demoEnrolCode.toUpperCase())).changes); // every demo code that could add a network, whatever it was called
    const sample = all<{ id: string; pass_hash: string }>("SELECT id, pass_hash FROM users WHERE status<>'off'").filter((u) => checkPassword(config.demoPassword, u.pass_hash));
    tx(() => {
      for (const u of sample) {
        run("UPDATE users SET status='off', presence='away' WHERE id=?", u.id);
        run('DELETE FROM sessions WHERE user_id=?', u.id);
      }
      setSetting('demo_swept', '1');
    });
    if (codes || sample.length) {
      audit(SERVER, 'settings.change', { actor: 'Server', detail: `Demo mode is off: ${sample.length} account${sample.length === 1 ? '' : 's'} on the demo password switched off${codes ? '; reviewer code removed' : ''}` });
      log(`Demo mode is off: switched off ${sample.length} account(s) that still had the demo password${codes ? ' and removed the reviewer code' : ''}.`);
    }
  }
  if (keysFromFiles.length) log(`Warning: ${keysFromFiles.join(', ')} ${keysFromFiles.length === 1 ? 'was' : 'were'} read from the data folder. Set ${keysFromFiles.length === 1 ? 'it' : 'them'} in the environment, so a copy of the disk alone cannot read contacts or rewrite the access log.`);

  // Manager accounts are made here and nowhere else: the first one for an empty office, and any later one by naming a
  // new address and restarting. The app itself can never mint its own top account.
  const email = normEmail(process.env.EDUCRM_MANAGER_EMAIL || '');
  const valid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  const first = !get("SELECT 1 FROM users WHERE status IN('active','paused') LIMIT 1");
  const old = valid ? get<{ id: string }>('SELECT id FROM users WHERE email=?', email) : undefined;
  if (!first && (!valid || old)) return;
  if (!valid) {
    throw new BootError("EduCRM has no account that can sign in. Set EDUCRM_MANAGER_EMAIL to the manager's work email to create the first account, or EDUCRM_DEMO=1 to run the demo with sample data.");
  }
  const password = `Edu-${token().replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
  const code = first ? code8() : '';
  const now = Date.now();
  const id = tx(() => {
    const uid = old?.id || newId('u');
    if (old) run("UPDATE users SET role='manager', pass_hash=?, status='active', paused_at=NULL WHERE id=?", hashPassword(password), uid);
    else run('INSERT INTO users(id,name,email,role,pass_hash,created_at) VALUES(?,?,?,?,?,?)', uid, (process.env.EDUCRM_MANAGER_NAME || 'Manager').slice(0, 60), email, 'manager', hashPassword(password), now);
    if (first) run('INSERT INTO enrol_codes(code_hash,label,created_by,created_at,expires_at,uses_left,adds_network) VALUES(?,?,?,?,?,1,1)', sha256(code), "Manager's first device", uid, now, now + 72 * 3_600_000);
    return uid;
  });
  audit(SERVER, 'staff.add', { actor: 'Server', type: 'user', id, name: email, detail: first ? 'First manager account and a one-time device code created at first start' : 'Manager account created at the server' });
  // Shown once, on the server console only. Only their hashes are stored.
  log(['', `${first ? 'First start' : 'New manager account'}. Write these down now; they are not shown again.`, `  Manager sign-in:    ${email}`, `  Temporary password: ${password}`,
    ...(first ? [`  Device code:        ${code}   (one device, 72 hours; it also adds the network it is used from)`] : []), ''].join('\n'));
}
