// Live updates over server-sent events. Events carry ids, never contact details; screens refetch what they are allowed to see.
import type { ServerResponse } from 'node:http';
import type { User } from './types.ts';

type Client = { res: ServerResponse; user: User; deviceId: string | null };
const staff = new Set<Client>();
const visitors = new Map<string, Set<ServerResponse>>(); // website chat, keyed by the hash of the chat token that opened it
const MAX_STREAMS_PER_CHAT = 3;

function open(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
}
/** Writes to a stream only while it is open. A closed or failed stream is reported, never written to. */
function write(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed) return false;
  try { res.write(chunk); return true; } catch { return false; }
}
const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function subscribeStaff(res: ServerResponse, user: User, deviceId: string | null = null) {
  open(res);
  const c = { res, user, deviceId };
  staff.add(c);
  const gone = () => staff.delete(c);
  res.on('close', gone);
  res.on('error', gone);
}
export function publish(event: string, data: Record<string, unknown> = {}, only?: (u: User) => boolean) {
  for (const c of [...staff]) {
    if (only && !only(c.user)) continue;
    if (!write(c.res, frame(event, data))) staff.delete(c);
  }
}
/** Ends someone's live streams. Each is taken out of the set first, so nothing can be written to it afterwards. */
function drop(match: (c: Client) => boolean) {
  for (const c of [...staff]) if (match(c)) { staff.delete(c); c.res.end(); }
}
export const dropUser = (userId: string) => drop((c) => c.user.id === userId);
export const dropDevice = (deviceId: string) => drop((c) => c.deviceId === deviceId);

/** The server is stopping: end every live stream so its connection closes and the browser reconnects to the next instance. */
export function endStreams() {
  for (const c of [...staff]) { staff.delete(c); c.res.end(); }
  for (const set of visitors.values()) for (const res of [...set]) res.end();
  visitors.clear();
}

/** A visitor's stream belongs to one chat token. Returns false when that chat already has as many streams as it may. */
export function subscribeVisitor(res: ServerResponse, chat: string): boolean {
  const set = visitors.get(chat) || new Set<ServerResponse>();
  if (set.size >= MAX_STREAMS_PER_CHAT) return false;
  open(res);
  set.add(res);
  visitors.set(chat, set);
  const gone = () => { set.delete(res); if (!set.size && visitors.get(chat) === set) visitors.delete(chat); };
  res.on('close', gone);
  res.on('error', gone);
  return true;
}
/** A counsellor's reply goes to the streams of one chat token: the one that opened the enquiry. No other visitor hears it. */
export function tellVisitor(chat: string, text: string, at: number) {
  const set = visitors.get(chat);
  if (set) for (const res of [...set]) if (!write(res, frame('reply', { text, at }))) set.delete(res);
}

setInterval(() => {
  for (const c of [...staff]) if (!write(c.res, ': ping\n\n')) staff.delete(c);
  for (const set of visitors.values()) for (const res of [...set]) if (!write(res, ': ping\n\n')) set.delete(res);
}, 25_000).unref();
