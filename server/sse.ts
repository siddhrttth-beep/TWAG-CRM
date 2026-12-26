// Live updates over server-sent events. Events carry ids, never contact details; screens refetch what they are allowed to see.
import type { ServerResponse } from 'node:http';
import type { User } from './types.ts';

type Client = { res: ServerResponse; user: User };
const staff = new Set<Client>();
const visitors = new Map<string, Set<ServerResponse>>(); // website chat, keyed by student id

function open(res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
}
const write = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

export function subscribeStaff(res: ServerResponse, user: User) {
  open(res);
  const c = { res, user };
  staff.add(c);
  res.on('close', () => staff.delete(c));
}
export function publish(event: string, data: Record<string, unknown> = {}, only?: (u: User) => boolean) {
  for (const c of staff) if (!only || only(c.user)) write(c.res, event, data);
}
export function dropUser(userId: string) {
  for (const c of staff) if (c.user.id === userId) c.res.end();
}

export function subscribeVisitor(res: ServerResponse, studentId: string) {
  open(res);
  if (!visitors.has(studentId)) visitors.set(studentId, new Set());
  visitors.get(studentId)!.add(res);
  res.on('close', () => visitors.get(studentId)?.delete(res));
}
export function tellVisitor(studentId: string, text: string, at: number) {
  for (const res of visitors.get(studentId) || []) write(res, 'reply', { text, at });
}

setInterval(() => {
  for (const c of staff) c.res.write(': ping\n\n');
  for (const set of visitors.values()) for (const res of set) res.write(': ping\n\n');
}, 25_000).unref();
