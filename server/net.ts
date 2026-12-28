// Client address and office-network matching (IPv4 and IPv6 ranges).
import type { IncomingMessage } from 'node:http';
import { config } from './config.ts';
import { all } from './db.ts';

function parse(ip: string): [4 | 6, bigint] | null {
  let s = ip.trim();
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const p = s.split('.').map(Number);
    if (p.some((x) => x > 255)) return null;
    return [4, BigInt(((p[0] * 256 + p[1]) * 256 + p[2]) * 256 + p[3])];
  }
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const fill = 8 - head.length - tail.length;
  if (fill < 0) return null;
  let n = 0n;
  for (const part of [...head, ...Array(fill).fill('0'), ...tail]) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
    n = (n << 16n) | BigInt(parseInt(part, 16));
  }
  return [6, n];
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsRaw] = cidr.split('/');
  const a = parse(ip);
  const b = parse(base);
  if (!a || !b || a[0] !== b[0]) return false;
  const size = a[0] === 4 ? 32 : 128;
  const bits = bitsRaw === undefined ? size : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > size) return false;
  const shift = BigInt(size - bits);
  return a[1] >> shift === b[1] >> shift;
}

export function validCidr(cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  const p = parse(base || '');
  if (!p) return false;
  return bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (p[0] === 4 ? 32 : 128));
}

/** An office network may be at most a /16 (IPv4) or a /48 (IPv6). Anything wider is closer to "the internet" than to an office. */
export function tooWide(cidr: string): boolean {
  const [base, bits] = cidr.split('/');
  const p = parse(base || '');
  return !!p && bits !== undefined && Number(bits) < (p[0] === 4 ? 16 : 48);
}

/** The caller's address. A forwarding header is read only when the deployment says a trusted proxy sets it. */
export function clientIp(req: IncomingMessage): string {
  const direct = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  for (const name of config.ipHeaders) {
    const hops = String(req.headers[name] || '').split(',').map((s) => s.trim()).filter(Boolean);
    // X-Forwarded-For is a chain that any client can prepend to, so it is read from the trusted end.
    // A header the edge sets itself (for example CF-Connecting-IP) carries exactly one address.
    const ip = name === 'x-forwarded-for' ? hops[Math.max(0, hops.length - config.trustedHops)] : hops[0];
    if (ip && parse(ip)) return ip.replace(/^::ffff:/, '');
  }
  return direct;
}

/** The network a single address belongs to when it is added on its own: the address itself, or the /64 of an IPv6 line. */
export const networkOf = (ip: string) => (ip.includes(':') ? `${ip}/64` : ip);

/**
 * One name per client line, for counting tries. An IPv6 customer holds a whole /64 and can use a new address from it
 * for every request, so the /64 is the client; an IPv4 address is its own.
 */
export function clientKey(ip: string): string {
  const p = parse(ip);
  return !p ? ip : p[0] === 4 ? ip.replace(/^::ffff:/, '') : `${(p[1] >> 64n).toString(16)}::/64`;
}

// The allowed networks are read and parsed once every three seconds, not on every request: a request then costs one
// parse of its own address and a number comparison per network.
type Net = { family: 4 | 6; top: bigint; shift: bigint };
function toNet(cidr: string): Net | null {
  const [base, bitsRaw] = cidr.split('/');
  const b = parse(base);
  if (!b) return null;
  const size = b[0] === 4 ? 32 : 128;
  const bits = bitsRaw === undefined ? size : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > size) return null;
  const shift = BigInt(size - bits);
  return { family: b[0], top: b[1] >> shift, shift };
}
let cached: { at: number; cidrs: string[]; nets: Net[] } = { at: 0, cidrs: [], nets: [] };
function allowed() {
  if (Date.now() - cached.at > 3000) {
    const cidrs = [...config.officeCidrs, ...all<{ cidr: string }>('SELECT cidr FROM networks').map((r) => r.cidr)];
    cached = { at: Date.now(), cidrs, nets: cidrs.map(toNet).filter((n): n is Net => !!n) };
  }
  return cached;
}
export const officeCidrs = (): string[] => allowed().cidrs;
export const forgetCidrs = () => { cached.at = 0; };
export function onOfficeNetwork(ip: string): boolean {
  const a = parse(ip);
  return !!a && allowed().nets.some((n) => n.family === a[0] && a[1] >> n.shift === n.top);
}
