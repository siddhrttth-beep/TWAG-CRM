// A small router on Node's http module. No web framework, so nothing third-party sits between the network and the data.
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { audit } from './audit.ts';
import { config, ROOT } from './config.ts';
import { sameSecret } from './crypto.ts';
import { deny, inspect, session, type Inspection } from './perimeter.ts';
import { HttpError, type Ctx, type Role, type User } from './types.ts';

/** public: anyone. gateway: provider webhooks with the gateway key. open: reports the checks but does not enforce them.
 *  device: office network + registered device. session: device + signed-in user (the default). */
type Gate = 'public' | 'gateway' | 'open' | 'device' | 'session';
export type Req = {
  method: string; path: string; query: URLSearchParams; params: Record<string, string>; body: any;
  node: IncomingMessage; res: ServerResponse; ctx: Ctx; user: User; sid: string; inspection: Inspection | null;
};
type Handler = (req: Req) => unknown | Promise<unknown>;
type Route = { method: string; pattern: string; re: RegExp; keys: string[]; gate: Gate; roles?: Role[]; handler: Handler };

export const STREAM = Symbol('stream');
const routes: Route[] = [];

export function on(method: string, path: string, a: { gate?: Gate; roles?: Role[] } | Handler, b?: Handler) {
  const opts = typeof a === 'function' ? {} : a;
  const handler = (typeof a === 'function' ? a : b) as Handler;
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, pattern: path, re, keys, gate: opts.gate || 'session', roles: opts.roles, handler });
}

const MAX_BODY = 256 * 1024;
function readBody(node: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    node.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'too_large'));
        node.destroy();
      } else chunks.push(c);
    });
    node.on('end', () => resolve(Buffer.concat(chunks)));
    node.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function securityHeaders(node: IncomingMessage, res: ServerResponse) {
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (node.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const DIST = join(ROOT, 'web', 'dist');

/** The app shell holds no student data, so it is served without the perimeter check. */
function serveStatic(path: string, res: ServerResponse) {
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) file = join(DIST, 'index.html');
  if (!existsSync(file) || statSync(file).isDirectory()) file = extname(path) ? '' : join(DIST, 'index.html');
  if (!file || !existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  const hashed = file.includes(`${join(DIST, 'assets')}`);
  res.writeHead(200, {
    'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
  });
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

export async function handle(node: IncomingMessage, res: ServerResponse) {
  let url: URL;
  try {
    // A request line the URL parser rejects (for example "//[") is answered, not allowed to end the process.
    url = new URL(node.url || '/', 'http://local');
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return res.end('Bad request');
  }
  const path = url.pathname;
  try {
    securityHeaders(node, res);
    if (!/^\/(api|gateway|public)\//.test(path)) return serveStatic(path, res);
    const raw = await readBody(node);
    let found: Route | undefined;
    let m: RegExpMatchArray | null = null;
    // Monitors and proxies probe with HEAD. It is answered for public GET routes only (Node sends the headers without
    // the body), so a HEAD can never run a handler that writes to the access log or opens the live stream.
    for (const r of routes) {
      if ((r.method === node.method || (node.method === 'HEAD' && r.method === 'GET' && r.gate === 'public')) && (m = path.match(r.re))) { found = r; break; }
    }
    if (!found || !m) throw new HttpError(404, 'not_found');
    let body: any = {};
    if (raw.length) {
      // Telephony and SMS providers post their webhooks as form fields, so the gateway reads those as well as JSON.
      if (found.gate === 'gateway' && String(node.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
        body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
      } else {
        try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_json'); }
      }
      if (body === null || typeof body !== 'object') throw new HttpError(400, 'bad_json');
    }
    let params: Record<string, string>;
    try { params = Object.fromEntries(found.keys.map((k, i) => [k, decodeURIComponent(m![i + 1])])); } catch { throw new HttpError(400, 'bad_path'); }
    const what = `${node.method} ${found.pattern}`; // the route, not the raw path: the access log never stores what a stranger typed
    const req: Req = {
      method: node.method || 'GET', path, query: url.searchParams, body, node, res, sid: '', inspection: null, params,
      ctx: { ip: '', office: false, device: null, user: null }, user: null as unknown as User,
    };
    if (found.gate === 'gateway') {
      if (!sameSecret(String(node.headers['x-gateway-key'] || ''), config.gatewayKey)) throw new HttpError(401, 'bad_gateway_key');
    } else {
      const ins = inspect(node, node.url || '/', raw);
      req.ctx = ins.ctx;
      req.inspection = ins;
      if (found.gate === 'device' || found.gate === 'session') {
        if (!ins.network || !ins.device) deny(ins, what);
      }
      if (found.gate === 'session') {
        const s = session(node, ins);
        req.user = s.user;
        req.sid = s.sid;
        ins.ctx.user = s.user;
        if (found.roles && !found.roles.includes(s.user.role)) {
          audit(req.ctx, 'access.denied', { detail: `Role not allowed (${what})`, blocked: true });
          throw new HttpError(403, 'forbidden');
        }
      }
    }
    const out = await found.handler(req);
    if (out !== STREAM) send(res, 200, out ?? { ok: true });
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.code, ...e.extra });
    console.error(e);
    send(res, 500, { error: 'server_error' });
  }
}
