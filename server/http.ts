// A small router on Node's http module. No web framework, so nothing third-party sits between the network and the data.
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { audit } from './audit.ts';
import { config, ROOT } from './config.ts';
import { sameSecret } from './crypto.ts';
import { deny, inspect, session, type Inspection } from './perimeter.ts';
import { staticFiles } from './static.ts';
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

// ── Request bodies ───────────────────────────────────────────────────────────────────────────────────────────────
// A body has to be read before the sender has proved anything (the device signature covers it), so strangers decide
// how much memory this takes. Three things keep that small: a size limit per request, a ceiling on all half-received
// bodies together, and the server's request timeout (index.ts), which cuts a sender that stops part-way.
const MAX_BODY = 256 * 1024; // staff screens and provider webhooks
const MAX_PUBLIC_BODY = 16 * 1024; // the website's chat and booking forms: a few short fields
export const MAX_WAITING = 16 * 1024 * 1024; // every half-received body together
const MAX_DISCARD = 8 * 1024 * 1024; // how much of an unwanted body is read and thrown away before the connection is cut
const NOTHING = Buffer.alloc(0);

/** Bodies still arriving, oldest first, with the memory set aside for each and for all of them. */
const arriving = new Set<{ held: number; refuse: (e: HttpError) => void }>();
let waiting = 0;

/** Lets the rest of a request nobody will use run out, so the sender gets to read the answer (cut off mid-send, it
 *  would see only a dropped connection) and the connection can be used again. Throwing bytes away costs no memory and
 *  less work than any request that is read; a sender that keeps going past MAX_DISCARD is cut off all the same. */
function discard(node: IncomingMessage) {
  let seen = 0;
  node.on('data', (c: Buffer) => { if ((seen += c.length) > MAX_DISCARD) node.socket.destroy(); });
}

/** The whole body, or null when the sender went away before finishing it. */
function readBody(node: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const declared = Number(node.headers['content-length']); // not a number when the body comes in chunks
    if (declared > max) {
      discard(node); // refused on what it says about itself, before a byte of it is kept
      return reject(new HttpError(413, 'too_large'));
    }
    // Arriving bytes are copied into one buffer that grows, rather than kept piece by piece, so the memory held is
    // the memory counted, however small the pieces a sender chooses to send. It grows with what has arrived, never
    // with what was announced: holding memory here costs the sender at least half as many bytes.
    let buf = NOTHING;
    let size = 0;
    let open = true;
    const close = () => { open = false; arriving.delete(me); waiting -= me.held; };
    const take = (c: Buffer) => {
      if (size + c.length > max) return me.refuse(new HttpError(413, 'too_large'));
      if (size + c.length > buf.length) {
        const next = Buffer.allocUnsafe(Math.max(size + c.length, Math.min(2 * buf.length, max)));
        buf.copy(next, 0, 0, size);
        waiting += next.length - me.held;
        me.held = next.length;
        buf = next;
        // Over the ceiling, the bodies that have been arriving longest are given up first. An honest request
        // arrives whole in a moment; the ones left waiting belong to a sender that stopped part-way.
        if (waiting > MAX_WAITING) for (const other of arriving) { if (waiting <= MAX_WAITING) break; if (other.held) other.refuse(new HttpError(503, 'busy')); }
        if (!open) return;
      }
      c.copy(buf, size);
      size += c.length;
    };
    const me = { held: 0, refuse: (e: HttpError) => { close(); buf = NOTHING; node.off('data', take); discard(node); reject(e); } };
    arriving.add(me);
    node.on('data', take);
    node.on('end', () => { if (open) { close(); resolve(buf.subarray(0, size)); } });
    // No 'error' listener: a sender that disconnects is not a fault of the server and is not logged as one.
    node.on('close', () => { if (open) { close(); resolve(null); } });
  });
}

/** Keys no honest request has, which change how an object behaves once code touches it: when it is turned into text
 *  or a number (toString, valueOf) or copied onto another object (__proto__). */
const UNSAFE_KEYS = new Set(['__proto__', 'toString', 'valueOf']);
function parseJson(raw: Buffer): any {
  let body: unknown;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_json'); }
  if (body === null || typeof body !== 'object') throw new HttpError(400, 'bad_json');
  // The keys are looked at after parsing. Having the parser call back for every value costs over ten times as much
  // on a large array, and this runs before the sender has proved anything. A list of what is left to look at, rather
  // than a function that calls itself, so that deep nesting cannot run out of stack.
  const todo: any[] = [body];
  for (let o = todo.pop(); o; o = todo.pop()) {
    if (Array.isArray(o)) {
      for (const item of o) if (item !== null && typeof item === 'object') todo.push(item);
      continue;
    }
    for (const key of Object.keys(o)) { // JSON.parse makes "__proto__" an ordinary key of the object, so it is among them
      if (UNSAFE_KEYS.has(key)) throw new HttpError(400, 'bad_json');
      if (o[key] !== null && typeof o[key] === 'object') todo.push(o[key]);
    }
  }
  return body;
}

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body) ?? 'null'; // before the headers go out: if this throws, an error can still be sent
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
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

/** The app shell holds no student data, so it is served without the perimeter check. */
const serveStatic = staticFiles(join(ROOT, 'web', 'dist'));

async function answer(node: IncomingMessage, res: ServerResponse) {
  let url: URL;
  try {
    // A request line the URL parser rejects (for example "//[") is answered, not allowed to end the process.
    url = new URL(node.url || '/', 'http://local');
  } catch {
    discard(node);
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    return void res.end('Bad request');
  }
  const path = url.pathname;
  securityHeaders(node, res);
  if (!/^\/(api|gateway|public)\//.test(path)) {
    discard(node);
    return serveStatic(path, node, res);
  }
  let found: Route | undefined;
  let m: RegExpMatchArray | null = null;
  // Monitors and proxies probe with HEAD. It is answered for public GET routes only (Node sends the headers without
  // the body), so a HEAD can never run a handler that writes to the access log or opens the live stream.
  for (const r of routes) {
    if ((r.method === node.method || (node.method === 'HEAD' && r.method === 'GET' && r.gate === 'public')) && (m = path.match(r.re))) { found = r; break; }
  }
  // Whatever can be refused from the request line and headers alone is refused before its body is read.
  if (!found || !m) {
    discard(node);
    throw new HttpError(404, 'not_found');
  }
  const keyed = found.gate !== 'gateway' || sameSecret(String(node.headers['x-gateway-key'] || ''), config.gatewayKey);
  const reads = node.method !== 'GET' && node.method !== 'HEAD'; // no GET route takes a body; the browser signs a GET over an empty one
  if (!keyed || !reads) discard(node);
  if (!keyed) throw new HttpError(401, 'bad_gateway_key');
  const raw = reads ? await readBody(node, found.gate === 'public' ? MAX_PUBLIC_BODY : MAX_BODY) : NOTHING;
  if (!raw) return; // the sender left before finishing; there is nobody to answer
  let body: any = {};
  if (raw.length) {
    // Telephony and SMS providers post their webhooks as form fields, so the gateway reads those as well as JSON.
    if (found.gate === 'gateway' && String(node.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) {
      body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    } else {
      body = parseJson(raw);
    }
  }
  let params: Record<string, string>;
  try { params = Object.fromEntries(found.keys.map((k, i) => [k, decodeURIComponent(m![i + 1])])); } catch { throw new HttpError(400, 'bad_path'); }
  const what = `${node.method} ${found.pattern}`; // the route, not the raw path: the access log never stores what a stranger typed
  const req: Req = {
    method: node.method || 'GET', path, query: url.searchParams, body, node, res, sid: '', inspection: null, params,
    ctx: { ip: '', office: false, device: null, user: null }, user: null as unknown as User,
  };
  if (found.gate !== 'gateway') {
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
  if (out !== STREAM) return send(res, 200, out ?? { ok: true });
  // A HEAD asks for the headers only. Left open, it would hold one of a chat's live-stream places until the caller went away.
  if (node.method === 'HEAD') res.end();
}

/** Turns whatever went wrong into an answer. Every path ends the response: after a fault the server keeps serving
 *  (index.ts), so a response left open would hang its caller for good. */
function fail(res: ServerResponse, e: unknown) {
  const known = e instanceof HttpError;
  if (!known) console.error(e);
  // Part of an answer has already gone out and a second cannot follow it: cut the connection instead.
  if (res.headersSent) return void (res.writableEnded || res.destroy());
  if (known && e.status === 503) {
    res.setHeader('Retry-After', '5');
    res.setHeader('Connection', 'close'); // the sender stopped part-way; do not keep its connection as well
  }
  send(res, known ? e.status : 500, known ? { error: e.code, ...e.extra } : { error: 'server_error' });
}

export async function handle(node: IncomingMessage, res: ServerResponse) {
  try {
    try { await answer(node, res); } catch (e) { fail(res, e); }
  } catch (e) {
    console.error(e); // even the error answer could not be written
    res.destroy();
  }
}
