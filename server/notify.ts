// Notices: one short line for one person about something that now needs them, such as a student handed to them or an
// escalation waiting on them. A notice names a student and links to the record; it never carries a phone number or an email address.
import { newId } from './crypto.ts';
import { all, run } from './db.ts';
import { publish } from './sse.ts';
import type { Role } from './types.ts';

export function notify(userId: string, kind: string, title: string, detail = '', link = '') {
  run('INSERT INTO notices(id,user_id,kind,title,detail,link,at) VALUES(?,?,?,?,?,?,?)', newId('ntc'), userId, kind, title.slice(0, 120), detail.slice(0, 200), link, Date.now());
  publish('notice', {}, (u) => u.id === userId);
}
/** Everyone active in these roles; with a team, only that team's leads (managers have no team and are always included). */
export function notifyRoles(roles: Role[], kind: string, title: string, detail = '', link = '', team?: string | null, except?: string) {
  const people = all<{ id: string; role: string; team: string | null }>(`SELECT id, role, team FROM users WHERE status='active' AND role IN (${roles.map(() => '?').join(',')})`, ...roles);
  for (const p of people) {
    if (p.id === except || (team && p.role === 'lead' && p.team !== team)) continue;
    notify(p.id, kind, title, detail, link);
  }
}
