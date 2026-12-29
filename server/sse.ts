// Live updates over server-sent events. Events carry ids, never contact details; screens refetch what they are allowed to see.
import type { ServerResponse } from 'node:http';
import { get } from './db.ts';
import { limits } from './limits.ts';
import type { User } from './types.ts';

type Client = { res: ServerResponse; user: User; deviceId: string | null; sid: string; held: Set<string>; quietUntil: number; timer: NodeJS.Timeout | null };
const staff = new Set<Client>();
const visitors = new Map<string, Set<ServerResponse>>(); // website chat, keyed by the hash of the chat token that opened it
const MAX_STREAMS_PER_CHAT = 3;
/** One browser holds one stream per open tab, and one person a few browsers. Past that a new stream is refused, so a
 *  script cannot pile up sockets on one sign-in. */
export const MAX_STREAMS_PER_DEVICE = 8;
export const MAX_STREAMS_PER_USER = 24;
/** All staff streams together. A guard for the server's memory, far above what an office or a full room opens. */
export const MAX_STREAMS_IN_ALL = 2000;
// A reader that has stopped taking data (a phone asleep on a dead link) would otherwise have every later event kept in
// memory for it. Past this much unsent text the stream is closed; the browser reconnects and reloads when it is back.
const MAX_UNSENT = 64 * 1024;
// A burst of changes reaches each person as one notification. What is published while a request is being handled goes
// out together as soon as it ends; for the next second anything further waits and is then sent together, each distinct
// event once. A busy office therefore reloads a screen about once a second, however many changes are made.
const QUIET_MS = 1000;

/** Writes to a stream only while it is open and being read. A closed, failed or stalled stream is reported, never written to. */
function write(res: ServerResponse, chunk: string): boolean {
  if (res.writableEnded || res.destroyed || res.writableLength > MAX_UNSENT) return false;
  try { res.write(chunk); return true; } catch { return false; }
}
/** Starts the stream. False when the connection went away while it was being opened: it is cut, and there is nobody to keep. */
function open(res: ServerResponse): boolean {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  if (write(res, ': connected\n\n')) return true;
  res.destroy();
  return false;
}
const frame = (event: string, data: unknown, id?: string | number) => `event: ${event}\n${id === undefined ? '' : `id: ${id}\n`}data: ${JSON.stringify(data)}\n\n`;

/**
 * Takes a staff stream out of the set, forgets what was waiting for it and closes it. Safe to call more than once.
 * A stream that could not be written to is cut off (`broken`): ending it politely would wait on a reader that is gone.
 */
function remove(c: Client, broken = false) {
  staff.delete(c);
  if (c.timer) clearTimeout(c.timer);
  c.timer = null;
  c.held.clear();
  if (broken) c.res.destroy();
  else if (!c.res.writableEnded && !c.res.destroyed) c.res.end();
}
/**
 * A stream does not outlive its sign-in. Before anything is sent on it, and every 25 seconds while nothing is, the
 * session it was opened with is looked up again: signing out, a session that has run out or been left idle for longer
 * than the office allows (the rule every request is held to), or an account that is no longer active ends the stream, even where the route that ended the session did not name it. The same look reads
 * the person's role and team as they are now, so who an event concerns is not decided on what they were an hour ago.
 */
function signedIn(c: Client): boolean {
  if (!c.sid) return true;
  const now = Date.now();
  const who = get<User>("SELECT u.id,u.name,u.email,u.role,u.team,u.desk,u.courses,u.status,u.presence,u.paused_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=? AND s.expires_at>? AND s.last_at>=? AND u.status='active'", c.sid, now, now - limits().idleMinutes * 60_000);
  if (who) c.user = who;
  return !!who;
}
function flush(c: Client) {
  c.timer = null;
  if (!staff.has(c) || !c.held.size) return;
  if (!signedIn(c)) return remove(c);
  const text = [...c.held].join('');
  c.held.clear();
  c.quietUntil = Date.now() + QUIET_MS;
  if (!write(c.res, text)) remove(c, true);
}

/**
 * Opens a live stream for a signed-in person. Returns false, with nothing written, when this browser or this person
 * already holds as many streams as allowed. `perUser` is the caller's to raise for a sign-in that many people share.
 */
export function subscribeStaff(res: ServerResponse, user: User, deviceId: string | null = null, sid = '', perUser = MAX_STREAMS_PER_USER): boolean {
  let mine = 0;
  let here = 0;
  for (const c of staff) {
    if (c.user.id === user.id) mine++;
    if (deviceId && c.deviceId === deviceId) here++;
  }
  if (mine >= perUser || here >= MAX_STREAMS_PER_DEVICE || staff.size >= MAX_STREAMS_IN_ALL) return false;
  if (!open(res)) return true;
  const c: Client = { res, user, deviceId, sid, held: new Set(), quietUntil: 0, timer: null };
  staff.add(c);
  const gone = () => remove(c);
  res.on('close', gone);
  res.on('error', gone);
  return true;
}
export function publish(event: string, data: Record<string, unknown> = {}, only?: (u: User) => boolean) {
  const text = frame(event, data);
  const now = Date.now();
  // The question "does this concern them" is asked once per person, not once per open tab.
  const concerns = new Map<string, boolean>();
  for (const c of staff) {
    if (only) {
      const who = `${c.user.id} ${c.user.role} ${c.user.team}`;
      let yes = concerns.get(who);
      if (yes === undefined) concerns.set(who, (yes = only(c.user)));
      if (!yes) continue;
    }
    c.held.add(text);
    if (!c.timer) c.timer = setTimeout(flush, Math.max(0, c.quietUntil - now), c).unref();
  }
}
/** Ends someone's live streams. Each is taken out of the set first, so nothing can be written to it afterwards. */
function drop(match: (c: Client) => boolean) {
  for (const c of [...staff]) if (match(c)) remove(c);
}
export const dropUser = (userId: string) => drop((c) => c.user.id === userId);
export const dropDevice = (deviceId: string) => drop((c) => c.deviceId === deviceId);

/** The server is stopping: end every live stream so its connection closes and the browser reconnects to the next instance. */
export function endStreams() {
  drop(() => true);
  for (const set of visitors.values()) for (const res of [...set]) res.end();
  visitors.clear();
}

/**
 * A visitor's stream belongs to one chat token. `missed` is what this page has not been shown yet; it is written to
 * this stream alone, before anything live. Returns how many of those were written, from the first: 0 when the
 * connection had already gone, null when that chat has as many streams as it may.
 */
export function subscribeVisitor(res: ServerResponse, chat: string, missed: { text: string; at: number }[] = []): number | null {
  const set = visitors.get(chat) || new Set<ServerResponse>();
  if (set.size >= MAX_STREAMS_PER_CHAT) return null;
  if (!open(res)) return 0;
  let written = 0;
  while (written < missed.length && write(res, frame('reply', { text: missed[written].text, at: missed[written].at }, missed[written].at))) written++;
  set.add(res);
  visitors.set(chat, set);
  const gone = () => { set.delete(res); if (!set.size && visitors.get(chat) === set) visitors.delete(chat); };
  res.on('close', gone);
  res.on('error', gone);
  return written;
}
/**
 * A counsellor's reply goes to the streams of one chat token: the one that opened the enquiry. No other visitor hears
 * it. Returns how many open streams it was written to: none means the visitor's page is not connected right now. The
 * frame's id is the reply's time, which a browser reconnecting by itself hands back as Last-Event-ID.
 */
export function tellVisitor(chat: string, text: string, at: number): number {
  const set = visitors.get(chat);
  let reached = 0;
  if (set) for (const res of [...set]) { if (write(res, frame('reply', { text, at }, at))) reached++; else { set.delete(res); res.destroy(); } }
  return reached;
}

/**
 * Run every 25 seconds. A comment line keeps each connection from being closed as idle by a proxy on the way, and a
 * stream whose sign-in has ended, or that can no longer be written to, is closed here even if nothing is published.
 */
export function checkStreams() {
  for (const c of [...staff]) {
    if (!signedIn(c)) remove(c);
    else if (!write(c.res, ': ping\n\n')) remove(c, true);
  }
  for (const set of visitors.values()) for (const res of [...set]) if (!write(res, ': ping\n\n')) { set.delete(res); res.destroy(); }
}
setInterval(checkStreams, 25_000).unref();
