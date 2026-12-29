// Serves the built web app. The files are few and small, so they are read once and answered from memory: no disk work
// per request, one copy shared by every download, and nothing left open when a caller walks away. A request is looked
// up by name in that list and never turned into a path on disk, so no address can reach a file outside the folder.
import { createHash } from 'node:crypto';
import { createReadStream, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
const PICTURES = new Set(['.png', '.svg', '.ico']);
const MAX_KEPT_FILE = 1024 * 1024; // a larger file is sent from disk each time
const MAX_KEPT = 32 * 1024 * 1024; // all files held in memory together
const RECHECK_MS = 1000; // how often a rebuilt folder is noticed, and one that could not be read is read again

/** One way of sending a file: as it is, or one of the copies compressed when the image was built. */
type Variant = { file: string; size: number; tag: string; data: Buffer | null };
type Entry = { type: string; cache: string; plain: Variant; br?: Variant; gzip?: Variant };
/** `seen` is when each folder and file found was last changed, so a rebuild shows as a difference. `fault` is what
 *  stopped part of the folder from being read, if anything did: the list is then short and must not be kept. */
type Folder = { files: Map<string, Entry>; seen: Map<string, number>; at: number; fault: unknown };

const changedAt = (path: string) => { try { return statSync(path).mtimeMs; } catch { return -1; } };

/** Vite puts a hash of the content in every name under /assets, so those never change and are kept for a year. Pages
 *  are checked with the server each time (a cheap 304), so a new release shows at once. The logos have fixed names;
 *  they are kept for a day and then checked. */
function cacheFor(name: string): string {
  if (name.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  return PICTURES.has(extname(name)) ? 'public, max-age=86400' : 'no-cache';
}

function scan(dir: string): Folder {
  const seen = new Map([[dir, changedAt(dir)]]);
  const found = new Map<string, { path: string; at: number }>();
  let list: Dirent[] = [];
  // A folder or file that is not there is simply absent: not built yet, or removed while the folder was being read.
  // Any other failure (no file handle to spare at that moment, a disk fault) says nothing about what the folder holds.
  let fault: unknown = null;
  const failed = (e: unknown) => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') fault ??= e; };
  try { list = readdirSync(dir, { withFileTypes: true, recursive: true }); } catch (e) { failed(e); }
  for (const d of list) {
    const path = join(d.parentPath, d.name);
    const at = changedAt(path); // noted before the file is read, so one caught half-written is read again
    seen.set(path, at);
    // Real files only: a link could point anywhere outside the folder.
    if (d.isFile()) found.set('/' + relative(dir, path).split(sep).join('/'), { path, at });
  }
  let kept = 0;
  const load = (path: string): Variant | null => {
    try {
      const st = statSync(path);
      if (st.size > MAX_KEPT_FILE || kept + st.size > MAX_KEPT) return { file: path, size: st.size, tag: `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`, data: null };
      const data = readFileSync(path);
      kept += data.length;
      // The tag is a fingerprint of the exact bytes sent, so each compressed copy has its own.
      return { file: path, size: data.length, tag: `"${createHash('sha256').update(data).digest('base64url').slice(0, 22)}"`, data };
    } catch (e) {
      failed(e);
      return null;
    }
  };
  const files = new Map<string, Entry>();
  for (const [name, f] of found) {
    const original = /\.(br|gz)$/.test(name) ? found.get(name.slice(0, name.lastIndexOf('.'))) : undefined;
    if (original) continue; // a compressed copy of another file: sent in its place, never under its own name
    const plain = load(f.path);
    if (!plain) continue;
    // A copy older than its original was made from something else; it is ignored.
    const copy = (ext: string) => { const c = found.get(name + ext); return c && c.at >= f.at ? load(c.path) || undefined : undefined; };
    files.set(name, { type: TYPES[extname(name)] || 'application/octet-stream', cache: cacheFor(name), plain, br: copy('.br'), gzip: copy('.gz') });
  }
  return { files, seen, at: Date.now(), fault };
}

/** How much the caller wants each encoding, from its Accept-Encoding header. "br;q=0" means "not that one". */
function wanted(header: string | undefined): (name: string) => boolean {
  const q = new Map<string, number>();
  for (const part of (header || '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map((s) => s.trim());
    const weight = params.find((p) => p.startsWith('q='));
    if (name) q.set(name, weight ? Number(weight.slice(2)) : 1);
  }
  return (name) => (q.get(name) ?? q.get('*') ?? 0) > 0;
}

/** True when the copy the caller already holds (If-None-Match) is the one that would be sent. */
function sameAsHeld(header: string | undefined, tag: string): boolean {
  return !!header && header.split(',').some((t) => { const held = t.trim(); return held === '*' || held === tag || held === `W/${tag}`; });
}

export function staticFiles(dir: string) {
  let folder: Folder | null = null;
  /** The list of files, read on first use and again when the folder has been rebuilt since (checked once a second at
   *  most). A list that came up short is not kept: in a container the folder never changes, so one failed read would
   *  otherwise leave pages missing until the next restart. It is read again, at most once a second, until it is whole. */
  const current = (): Folder => {
    const now = Date.now();
    if (folder && now - folder.at < RECHECK_MS) return folder;
    if (folder && !folder.fault && [...folder.seen].every(([path, at]) => changedAt(path) === at)) { folder.at = now; return folder; }
    const next = scan(dir);
    // Said once when it starts and once when it is over, not once a second in between.
    if (next.fault && !folder?.fault) console.error(`The web app folder could not be read in full (${(next.fault as Error).message || next.fault}). It is read again, at most once a second, until it can be.`);
    if (!next.fault && folder?.fault) console.log('The web app folder was read in full again.');
    return (folder = next);
  };

  return function serveStatic(path: string, node: IncomingMessage, res: ServerResponse) {
    if (node.method !== 'GET' && node.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET, HEAD' });
      return void res.end('Method not allowed');
    }
    const { files, fault } = current();
    // The app's screens have addresses of their own, so an address that is not a file is the app. One that names a
    // file type is a file, and a missing file is missing.
    const entry = files.get(path) || (extname(path) ? undefined : files.get('/index.html'));
    if (!entry && fault) {
      // The list is short, so this file may well exist. "Try again" is the honest answer, and unlike "not found" it
      // is one that no browser or proxy keeps.
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'Retry-After': RECHECK_MS / 1000 });
      return void res.end('Try again in a moment');
    }
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return void res.end('Not found');
    }
    const takes = wanted(node.headers['accept-encoding']);
    const encoding = entry.br && takes('br') ? 'br' : entry.gzip && takes('gzip') ? 'gzip' : '';
    const v = (encoding && entry[encoding]) || entry.plain;
    const headers: Record<string, string | number> = { 'Content-Type': entry.type, 'Cache-Control': entry.cache, ETag: v.tag, Vary: 'Accept-Encoding' };
    if (sameAsHeld(node.headers['if-none-match'], v.tag)) {
      res.writeHead(304, headers);
      return void res.end();
    }
    if (encoding) headers['Content-Encoding'] = encoding;
    headers['Content-Length'] = v.size;
    res.writeHead(200, headers);
    if (node.method === 'HEAD') return void res.end(); // headers only, without reading a large file just to drop it
    if (v.data) return void res.end(v.data);
    // A large file comes from disk. pipeline closes it when the caller leaves part-way. If it cannot be read, or has
    // become shorter than the length just promised, the connection is cut so the caller is not left waiting.
    const socket = res.socket;
    const from = createReadStream(v.file, { end: v.size - 1 });
    pipeline(from, res, (err) => { if (err || from.bytesRead !== v.size) socket?.destroy(); });
  };
}
