// Runtime settings. Secrets come from the environment; in development they are generated once into the data folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

// The office works on Indian time; "today" in queues and reports follows it wherever the server runs.
process.env.TZ ||= process.env.EDUCRM_TZ || 'Asia/Kolkata';

// `--demo` on the command line is the same as EDUCRM_DEMO=1. Demo mode is never on unless one of the two says so.
if (process.argv.includes('--demo')) process.env.EDUCRM_DEMO ||= '1';

export const ROOT = join(import.meta.dirname, '..');
export const DATA_DIR = process.env.EDUCRM_DATA_DIR || join(ROOT, 'data');
mkdirSync(DATA_DIR, { recursive: true });

/** Keys that were generated into the data folder because the environment did not supply them. Fine for a demo; a real
 *  office sets them in the environment, so a copy of the disk alone cannot read the data or rewrite the access log. */
export const keysFromFiles: string[] = [];
function secret(envName: string, file: string): Buffer {
  const fromEnv = process.env[envName];
  if (fromEnv) return Buffer.from(fromEnv, 'base64');
  keysFromFiles.push(envName.replace(/_FILE$/, ''));
  const path = join(DATA_DIR, file);
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString('base64'), { mode: 0o600 });
  return Buffer.from(readFileSync(path, 'utf8'), 'base64');
}

const list = (v: string | undefined) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
/** A whole number from the environment, kept inside fixed bounds; anything else falls back to the default. */
const bounded = (name: string, fallback: number, min: number, max: number) => {
  const v = Number(process.env[name]);
  return process.env[name] && Number.isInteger(v) && v >= min && v <= max ? v : fallback;
};

export const config = {
  port: Number(process.env.PORT || 8080),
  dataKey: secret('EDUCRM_DATA_KEY', 'data.key'), // AES-256-GCM key for phone numbers and emails
  indexKey: secret('EDUCRM_INDEX_KEY', 'index.key'), // HMAC key for look-ups without decrypting
  auditKey: secret('EDUCRM_AUDIT_KEY', 'audit.key'), // HMAC key for the access log's hash chain
  gatewayKey: process.env.EDUCRM_GATEWAY_KEY || secret('EDUCRM_GATEWAY_KEY_FILE', 'gateway.key').toString('hex'),
  zone: process.env.TZ!, // the office's time zone, sent to the browser so every screen shows office time wherever it is opened
  demo: process.env.EDUCRM_DEMO === '1', // opt-in: sample accounts, the reviewer code and the daily data refresh exist only here
  // Hosted demo only: a reviewer's registered device keeps working when their internet address changes between requests.
  demoRoaming: process.env.EDUCRM_DEMO === '1' && process.env.EDUCRM_DEMO_ROAMING === '1',
  demoPassword: process.env.EDUCRM_DEMO_PASSWORD || 'Nova-Demo-2026',
  demoEnrolCode: process.env.EDUCRM_DEMO_ENROL_CODE || 'OFFICE-2026',
  officeCidrs: list(process.env.EDUCRM_OFFICE_CIDRS), // e.g. "10.0.0.0/8,203.0.113.7"
  ipHeaders: list(process.env.EDUCRM_IP_HEADER).map((h) => h.toLowerCase()), // set only behind a trusted proxy, e.g. "cf-connecting-ip" or "x-forwarded-for"
  trustedHops: Number(process.env.EDUCRM_TRUSTED_HOPS || 1),
  pageSize: bounded('EDUCRM_PAGE_SIZE', 25, 10, 100),
  viewLimit: { counsellor: 40, lead: 120, manager: bounded('EDUCRM_MANAGER_VIEW_LIMIT', 120, 20, 300) } as Record<string, number>,
  viewWindowMs: 10 * 60_000,
  revealPerDay: bounded('EDUCRM_REVEAL_PER_DAY', 5, 0, 50), // where a team lead's daily reveal limit starts
  sessionMs: 12 * 3_600_000,
  idleMs: bounded('EDUCRM_IDLE_MINUTES', 60, 5, 240) * 60_000,
};
