// What happens once at start, before the server listens.
//
// Demo mode (EDUCRM_DEMO=1) brings sample accounts, a reviewer code and synthetic students. Without it, none of that
// may open a door: the reviewer code is deleted, any account still on the demo password is switched off, nothing is
// seeded, and an empty system gets exactly one owner account and one one-time device code, printed here once.
import { audit, sealUnkeyedChain } from './audit.ts';
import { config, keysFromFiles } from './config.ts';
import { checkPassword, hashPassword, newId, normEmail, sha256, token } from './crypto.ts';
import { all, get, run, setSetting, setting, tx } from './db.ts';
import { refreshDemoData, seedIfEmpty } from './seed.ts';
import type { Ctx } from './types.ts';

export class BootError extends Error {}
const SERVER: Ctx = { ip: 'server', office: true, device: null, user: null };
const code8 = () => token().replace(/[^A-Za-z0-9]/g, '').slice(0, 8).toUpperCase();

export function prepare(log: (line: string) => void = console.log) {
  sealUnkeyedChain();
  if (config.demo) {
    setSetting('demo_swept', '0');
    if (seedIfEmpty()) log('Seeded synthetic data.');
    if (refreshDemoData()) log('Demo data refreshed for today.');
    return;
  }

  if (setting('demo_swept', '0') !== '1') {
    const codes = Number(run('DELETE FROM enrol_codes WHERE code_hash=?', sha256(config.demoEnrolCode.toUpperCase())).changes);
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

  if (get("SELECT 1 FROM users WHERE status IN('active','paused') LIMIT 1")) return;
  // First run of a real office, or every account was a demo one: create the owner, and one way in for their device.
  const email = normEmail(process.env.EDUCRM_OWNER_EMAIL || '');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new BootError("EduCRM has no account that can sign in. Set EDUCRM_OWNER_EMAIL to the owner's work email to create the first account, or EDUCRM_DEMO=1 to run the demo with sample data.");
  }
  const password = `Edu-${token().replace(/[^A-Za-z0-9]/g, '').slice(0, 12)}`;
  const code = code8();
  const now = Date.now();
  const id = tx(() => {
    const old = get<{ id: string }>('SELECT id FROM users WHERE email=?', email);
    const uid = old?.id || newId('u');
    if (old) run("UPDATE users SET role='owner', pass_hash=?, status='active', paused_at=NULL WHERE id=?", hashPassword(password), uid);
    else run('INSERT INTO users(id,name,email,role,pass_hash,created_at) VALUES(?,?,?,?,?,?)', uid, (process.env.EDUCRM_OWNER_NAME || 'Owner').slice(0, 60), email, 'owner', hashPassword(password), now);
    run('INSERT INTO enrol_codes(code_hash,label,created_by,created_at,expires_at,uses_left,adds_network) VALUES(?,?,?,?,?,1,1)', sha256(code), "Owner's first device", uid, now, now + 72 * 3_600_000);
    return uid;
  });
  audit(SERVER, 'staff.add', { actor: 'Server', type: 'user', id, name: email, detail: 'First owner account and a one-time device code created at first start' });
  // Shown once, on the server console only. Only their hashes are stored.
  log(['', 'First start. Write these down now; they are not shown again.', `  Owner sign-in:      ${email}`, `  Temporary password: ${password}`,
    `  Device code:        ${code}   (one device, 72 hours; it also adds the network it is used from)`, ''].join('\n'));
}
