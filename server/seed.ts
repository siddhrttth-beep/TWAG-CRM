// Synthetic data only. Every name is invented from two word lists, every email is at example.com, and every phone
// number starts with 5, a prefix Indian mobile numbers do not use, so no real person can be reached.
import { audit } from './audit.ts';
import { config } from './config.ts';
import { hashPassword, newId, sha256, withStableIds } from './crypto.ts';
import { all, get, run, tx } from './db.ts';
import { COLLEGES } from './catalog.ts';
import { staffLastSeenAt } from './perimeter.ts';
import { publish } from './sse.ts';
import { addInteraction, createStudent, setStage } from './students.ts';
import type { Channel, Ctx } from './types.ts';

const FIRST = ['Riya', 'Arjun', 'Sana', 'Kabir', 'Pooja', 'Dev', 'Meera', 'Ishaan', 'Tanvi', 'Rohan', 'Aman', 'Nisha', 'Varun', 'Aditya', 'Zoya', 'Kavya', 'Harsh', 'Simran', 'Neha', 'Farhan',
  'Lakshmi', 'Gurpreet', 'Ananya', 'Vivaan', 'Sara', 'Reyansh', 'Myra', 'Kiaan', 'Aadhya', 'Dhruv', 'Ira', 'Parth', 'Naina', 'Yuvraj', 'Trisha', 'Om', 'Jiya', 'Samar', 'Pari', 'Advik'];
const LAST = ['Sharma', 'Mehta', 'Khan', 'Thakur', 'Iyer', 'Patel', 'Joshi', 'Verma', 'Rao', 'Das', 'Gill', 'Paul', 'Shah', 'Nair', 'Ali', 'Menon', 'Jain', 'Kaur', 'Reddy', 'Qureshi',
  'Sandhu', 'Bose', 'Chawla', 'Desai', 'Fernandes', 'Ghosh', 'Hooda', 'Jha', 'Kapadia', 'Lal'];
const COURSES = ['BBA', 'MBA', 'B.Tech CSE', 'B.Tech ECE', 'BCA', 'B.Com', 'B.Des', 'B.Sc Nursing'];
// Which of the invented colleges offers which course, and a first-year fee in rupees for each course.
const OFFERS: Record<string, number[]> = { BBA: [2, 0, 5], MBA: [2, 0, 5], 'B.Tech CSE': [1, 0, 5], 'B.Tech ECE': [1, 0], BCA: [1, 0, 5], 'B.Com': [2, 5], 'B.Des': [3, 0], 'B.Sc Nursing': [4, 5] };
const FEES: Record<string, number> = { BBA: 180_000, MBA: 350_000, 'B.Tech CSE': 240_000, 'B.Tech ECE': 220_000, BCA: 120_000, 'B.Com': 90_000, 'B.Des': 280_000, 'B.Sc Nursing': 160_000 };
const CITIES = ['Jaipur', 'Gurugram', 'Delhi', 'Lucknow', 'Indore', 'Chandigarh', 'Pune', 'Bhopal'];
const CAMPAIGNS = ['Jaipur BBA drive', 'Instagram, December', 'Google search', 'School visit, Gurugram', 'Alumni referral', null];
const STAGE_MIX: [string, number][] = [['New', 0.08], ['Contacted', 0.28], ['Counselled', 0.26], ['Applied', 0.17], ['Offer', 0.11], ['Enrolled', 0.1]];
const STEPS = ['Call back after the family has discussed fees', 'Send the fee structure', 'Confirm the campus visit', 'Share the scholarship form', 'Send a copy of the offer letter',
  'Check that the documents were uploaded', 'Remind about the application deadline', 'Follow up on the hostel question'];

function mulberry(seed: number) {
  let a = seed;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

const today = () => String(startOfDay(Date.now()));

export function seedIfEmpty() {
  if (!config.demo) return false; // sample accounts and synthetic students exist only in demo mode
  if (get('SELECT 1 FROM users LIMIT 1')) {
    return false;
  }
  tx(() => { seedStaff(); seedSample(); });
  return true;
}

// The sample records get the same ids every time they are made, so a record that is open on someone's screen, or a
// link to a sample student, still leads to that student after the daily rebuild and after a start from an empty disk.
const seedSample = () => withStableIds('educrm-demo-seed', seedData);

// The rebuild holds the server for a moment and sends everyone back to their first screen, so it waits for a pause:
// nobody signed in has asked for anything for five minutes. From four in the morning, office time, it stops waiting,
// so the day's data is never left stale by a visitor who stays all night.
const QUIET_MS = 5 * MIN;
const LATEST_HOUR = 4;
export const quietEnough = (now: number, lastRequestAt: number) => now - lastRequestAt >= QUIET_MS || now - startOfDay(now) >= LATEST_HOUR * HOUR;

/**
 * Demo mode only: the sample data is rebuilt once a day so "today" always has a live queue and a current calendar.
 * Registered devices, office networks and the access log are kept. The access log is never deleted, here or anywhere.
 * Called at start, when nobody is connected yet, and then every few minutes; `atStart` skips the wait for a pause.
 */
export function refreshDemoData(atStart = false) {
  if (!config.demo || get<{ value: string }>("SELECT value FROM settings WHERE key='seeded_day'")?.value === today()) return false;
  if (!atStart && !quietEnough(Date.now(), staffLastSeenAt())) return false;
  tx(() => {
    for (const t of ['chats', 'outbox', 'appointments', 'interactions', 'alerts', 'payments', 'escalations', 'notices', 'staff_messages', 'staff_seen', 'students']) run(`DELETE FROM ${t}`);
    seedStaff(); // the sample accounts go back to how they started; accounts a reviewer added are left alone
    seedSample();
  });
  publish('reset', {}); // open screens hold yesterday's lists: each reloads and goes to its first screen
  return true;
}

/** The three sample sign-ins shown on the demo's sign-in screen. On the hosted demo many strangers share each one. */
export const SAMPLE_SIGN_INS: ReadonlySet<string> = new Set(['u_manager', 'u_lead', 'u_c1']);

export const STAFF: [string, string, string, string, string | null, string, string[], string, string][] = [
  ['u_manager', 'Priya Menon', 'manager@educrm.test', 'manager', null, 'Desk 01', [], 'active', 'available'],
  ['u_lead', 'Anita Kapoor', 'lead@educrm.test', 'lead', 'North', 'Desk 07', ['BBA', 'MBA'], 'active', 'available'],
  ['u_c1', 'Vikram Singh', 'counsellor@educrm.test', 'counsellor', 'North', 'Desk 03', ['B.Tech', 'BCA'], 'active', 'available'],
  ['u_c2', 'Rahul Bose', 'rahul@educrm.test', 'counsellor', 'North', 'Desk 11', ['B.Com', 'BBA'], 'active', 'available'],
  ['u_c3', 'Sneha Nair', 'sneha@educrm.test', 'counsellor', 'North', 'Desk 05', ['MBA', 'B.Des'], 'active', 'available'],
  ['u_c4', 'Imran Sheikh', 'imran@educrm.test', 'counsellor', 'North', 'Desk 09', ['B.Sc', 'BCA'], 'active', 'away'],
  ['u_c5', 'Karan Malhotra', 'karan@educrm.test', 'counsellor', 'North', 'Desk 12', ['B.Com'], 'paused', 'available'],
];

let demoHash = '';
/** Creates the sample accounts, or puts them back as they were. */
function seedStaff() {
  const now = Date.now();
  const pass = (demoHash ||= hashPassword(config.demoPassword)); // hashed once: a rebuild under a running server must not spend a third of its time on it
  for (const [id, name, email, role, team, desk, courses, status, presence] of STAFF) {
    run(`INSERT INTO users(id,name,email,role,team,desk,courses,pass_hash,status,presence,paused_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name=excluded.name, email=excluded.email, role=excluded.role, team=excluded.team, desk=excluded.desk, courses=excluded.courses,
           pass_hash=excluded.pass_hash, status=excluded.status, presence=excluded.presence, paused_at=excluded.paused_at`,
      id, name, email, role, team, desk, JSON.stringify(courses), pass, status, presence, status === 'paused' ? now - 20 * MIN : null, now - 200 * DAY);
  }
  if (config.demo) {
    run('INSERT OR IGNORE INTO enrol_codes(code_hash,label,created_by,created_at,adds_network) VALUES(?,?,?,?,1)', sha256(config.demoEnrolCode.toUpperCase()), 'Reviewer access', 'u_manager', now);
  }
}

function seedData() {
  const r = mulberry(2026);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const now = Date.now();
  const staff = STAFF;

  const owners = ['u_lead', 'u_c1', 'u_c1', 'u_c1', 'u_c2', 'u_c2', 'u_c2', 'u_c3', 'u_c3', 'u_c4', 'u_c4', 'u_c5', 'u_c5'];
  const used = new Set<string>(['Farhan Qureshi', 'Lakshmi Rao', 'Gurpreet Sandhu']);
  const firstMsg: Record<string, (c: string) => string> = {
    whatsapp: (c) => `Hi, I saw your ad for ${c}. What are the fees for this year?`,
    chat: (c) => `Is there a scholarship for ${c}?`,
    email: (c) => `Admission enquiry\n\nHello, please share the eligibility and the last date to apply for ${c}.`,
    sms: (c) => `Pls call me regarding ${c} admission`,
  };
  const sourceOf: Record<string, string> = { whatsapp: 'WhatsApp', chat: 'Web chat', email: 'Email', sms: 'SMS', call: 'Phone call', walkin: 'Walk-in' };

  for (let n = 0; n < 240; n++) {
    let name = '';
    do name = `${pick(FIRST)} ${pick(LAST)}`; while (used.has(name));
    used.add(name);
    const first = name.split(' ')[0];
    let roll = r();
    let stage = 'New';
    for (const [s, p] of STAGE_MIX) { if (roll < p) { stage = s; break; } roll -= p; }
    const depth = STAGE_MIX.findIndex(([s]) => s === stage);
    const course = pick(COURSES);
    const offered = OFFERS[course].map((i) => COLLEGES[i]);
    const college = r() < 0.9 ? pick(offered) : undefined;
    const via = pick(['whatsapp', 'whatsapp', 'call', 'chat', 'email', 'walkin', 'sms'] as Channel[]);
    const age = depth === 0 ? (3 + r() * 70) * MIN : depth === 1 ? (0.6 + r() * 8) * DAY : (2 + depth * 4 + r() * 20) * DAY; // recently contacted students enquired this week
    const created = now - age;
    const owner = owners[n % owners.length];
    const s = createStudent({
      name, phone: `5${String(Math.floor(r() * 1e9)).padStart(9, '0')}`, email: `${name.toLowerCase().replace(' ', '.')}@example.com`,
      course, intake: 'July 2027', city: pick(CITIES), language: pick(['Hindi, English', 'English', 'Hindi']), bestTime: pick(['After 5 PM', 'Mornings', 'Any time', 'Lunch hour']),
      marks: `${70 + Math.floor(r() * 26)}%, ${pick(['CBSE', 'ICSE', 'State board'])}`, source: sourceOf[via], campaign: pick(CAMPAIGNS) || undefined,
      consentChannels: r() < 0.08 ? ['call', 'email', 'walkin'] : ['call', 'whatsapp', 'sms', 'email', 'chat', 'walkin', 'video'], ownerId: owner, at: created,
      college, collegeAdvised: depth >= 2 ? (college && r() < 0.7 ? college : pick(offered)) : undefined, feeQuoted: depth >= 2 ? FEES[course] : undefined,
    });
    const pay = (amount: number, kind: string, when: number) => run('INSERT INTO payments(id,student_id,amount,kind,mode,at,by_id) VALUES(?,?,?,?,?,?,?)', newId('pay'), s.id, amount, kind, pick(['UPI', 'UPI', 'Bank transfer', 'Card']), Math.min(when, now - 5 * MIN), owner);

    // A plausible history, spread between the first contact and a few hours ago.
    const end = Math.max(created + 10 * MIN, now - (3 + r() * 30) * HOUR);
    const steps = [1, 3, 7, 11, 13, 15][depth];
    let k = 0;
    // The first reply comes minutes after the enquiry; the rest of the history is spread over the following days.
    const reply = created + (3 + r() * 24) * MIN;
    const at = () => { const n = k++; return n === 0 ? created : n === 1 ? reply : reply + ((end - reply) * (n - 1)) / steps + r() * 5 * MIN; };
    const add = (channel: any, direction: any, kind: any, body: string, extra: any = {}) =>
      addInteraction({ studentId: s.id, channel, direction, kind, body, at: at(), quiet: true, actorId: direction === 'in' ? null : owner, ...extra });

    if (via === 'call') add('call', 'in', 'call', 'Asked about fees and placements.', { status: 'completed', meta: { durationSec: 120 + Math.floor(r() * 300) } });
    else if (via === 'walkin') add('walkin', 'in', 'visit', `Walked in with a parent to ask about ${course}.`, { status: 'completed', meta: { minutes: 20 }, actorId: owner });
    else add(via, 'in', 'message', firstMsg[via](course));
    if (depth >= 1) {
      add('whatsapp', 'out', 'message', `Hello ${first}, thank you for your interest in ${course}. I am sending the fee structure and the brochure. When is a good time to talk?`, { status: 'read' });
      add('call', 'out', 'call', 'Explained the fee structure and the admission steps.', { status: 'completed', meta: { durationSec: 180 + Math.floor(r() * 400) } });
    }
    if (depth >= 2) {
      add('whatsapp', 'in', 'message', 'Thank you. Can I visit the campus this week?');
      add('sms', 'out', 'message', 'Reminder: your campus visit is tomorrow at 4:30 PM. Please carry a photo ID.', { status: 'delivered' });
      if (r() < 0.5) add('walkin', 'in', 'visit', 'Came with a parent. Toured the hostel and the library.', { status: 'completed', meta: { minutes: 40 }, actorId: owner });
      else add('video', 'out', 'session', 'Walked through the curriculum and placements.', { status: 'completed', meta: { minutes: 25 } });
      setStage(s.id, 'Counselled', at());
    }
    if (depth >= 3) {
      add('email', 'out', 'message', `Application form and checklist\n\nDear ${first}, the application form and the list of documents are attached.`, { status: 'delivered', meta: { subject: 'Application form and checklist' } });
      add('email', 'in', 'message', 'Re: Application form and checklist\n\nI have filled the form. Documents are attached.');
      if (depth === 3) add('whatsapp', 'out', 'message', 'We have your documents. The admissions office will review them within two working days.', { status: 'read' });
      setStage(s.id, 'Applied', at());
      pay(1_000, 'Application fee', created + (end - created) * 0.5);
    }
    if (depth >= 4) {
      add('email', 'out', 'message', `Your offer letter\n\nDear ${first}, congratulations. Your offer letter for ${course} is attached.`, { status: 'delivered', meta: { subject: 'Your offer letter' } });
      add('whatsapp', 'out', 'message', 'Your offer letter is in your email. The seat is held for 10 days.', { status: 'read' });
      setStage(s.id, 'Offer', at());
      if (depth === 4 && r() < 0.35) pay(25_000, 'Seat booking', end - r() * 4 * DAY);
    }
    if (depth >= 5) {
      add('whatsapp', 'in', 'message', 'Fee paid. Sharing the receipt.');
      add('whatsapp', 'out', 'message', `Welcome to the college, ${first}! Orientation details will follow.`, { status: 'read' });
      setStage(s.id, 'Enrolled', at());
      pay(25_000, 'Seat booking', end - (2 + r() * 6) * DAY);
      pay(Math.round((FEES[course] * 0.4) / 1000) * 1000, 'Tuition instalment', end - r() * 2 * DAY);
    }
    // A few admissions fell away, each with the reason the counsellor recorded.
    if (depth >= 1 && depth <= 4 && r() < 0.07) {
      const reason = pick(['Joined another college', 'Joined another college', 'Fees too high', 'Stopped responding', 'Deferred to next year']);
      const lostAt = Math.min(now - HOUR, end + r() * 2 * DAY);
      run('UPDATE students SET lost_at=?, lost_reason=? WHERE id=?', lostAt, reason, s.id);
      addInteraction({ studentId: s.id, channel: 'system', direction: 'internal', kind: 'system', body: `Closed as lost: ${reason}`, actorId: owner, at: lostAt, quiet: true });
      continue;
    }

    // Current state: some are waiting for a reply, most have a next step.
    if (depth >= 1 && depth <= 4 && r() < 0.06) {
      const ch = pick(['whatsapp', 'whatsapp', 'email', 'chat'] as Channel[]);
      const text = pick(['Can you share the fee structure and hostel photos?', 'Is there a scholarship for JEE rank holders?', 'What is the last date to apply?', 'Can I pay the fee in two parts?']);
      addInteraction({ studentId: s.id, channel: ch, direction: 'in', kind: 'message', body: ch === 'email' ? `Re: Admission\n\n${text}` : text, at: now - (r() < 0.12 ? 62 + r() * 40 : 3 + r() * 50) * MIN, quiet: true });
    } else if (depth >= 1 && depth <= 3 && r() < 0.05) {
      addInteraction({ studentId: s.id, channel: 'call', direction: 'in', kind: 'call', status: 'missed', at: now - (10 + r() * 60) * MIN, quiet: true });
    }
    if (depth === 0 && (via === 'call' || via === 'walkin')) run('UPDATE students SET next_step=?, next_due_at=? WHERE id=?', 'Call to introduce yourself', startOfDay(now) + 17 * HOUR, s.id);
    else if (depth < 5 && r() < 0.92) {
      const due = r() < 0.07 ? now - (0.5 + r() * 2) * DAY : r() < 0.3 ? startOfDay(now) + (9 + r() * 9) * HOUR : now + (1 + r() * 5) * DAY;
      run('UPDATE students SET next_step=?, next_due_at=? WHERE id=?', pick(STEPS), Math.round(due / (15 * MIN)) * 15 * MIN, s.id);
    }
  }

  // Three new enquiries nobody owns yet (they arrived while automatic assignment was off).
  const fresh: [string, string, Channel, number][] = [['Farhan Qureshi', 'MBA', 'whatsapp', 6], ['Lakshmi Rao', 'B.Com', 'call', 18], ['Gurpreet Sandhu', 'BCA', 'walkin', 41]];
  for (const [name, course, ch, mins] of fresh) {
    const s = createStudent({ name: name + '', phone: `5${String(Math.floor(r() * 1e9)).padStart(9, '0')}`, course, college: ch === 'call' ? undefined : COLLEGES[OFFERS[course][0]], source: sourceOf[ch], consentChannels: [ch, 'call'], at: now - mins * MIN });
    if (ch === 'call') addInteraction({ studentId: s.id, channel: 'call', direction: 'in', kind: 'call', status: 'missed', at: now - mins * MIN, quiet: true });
    else if (ch === 'walkin') addInteraction({ studentId: s.id, channel: 'walkin', direction: 'in', kind: 'visit', body: 'At reception, asking about the course.', status: 'completed', actorId: 'u_lead', at: now - mins * MIN, quiet: true });
    else addInteraction({ studentId: s.id, channel: ch, direction: 'in', kind: 'message', body: `Hello, I want to know about ${course} admissions.`, at: now - mins * MIN, quiet: true });
  }

  // Earlier walk-ins today, so the walk-in list opens on a morning's work and not an empty list.
  const visits: [number, string][] = [[68, 'Came with a parent to see the hostel.'], [97, 'Asked about the scholarship test.'], [151, 'Collected the fee structure.']];
  const visitors = all<{ id: string; owner_id: string }>("SELECT id, owner_id FROM students WHERE owner_id='u_c1' AND waiting_since IS NULL AND lost_at IS NULL AND stage IN('Contacted','Counselled') AND source<>'Walk-in' ORDER BY id LIMIT ?", visits.length);
  visitors.forEach((v, i) => addInteraction({ studentId: v.id, channel: 'walkin', direction: 'in', kind: 'visit', body: visits[i][1], status: 'completed', meta: { minutes: 15 }, actorId: v.owner_id, at: now - visits[i][0] * MIN, quiet: true }));

  // Sessions this week: 15, 30 and 45 minutes, Monday to Saturday, 9 AM to 6 PM.
  const monday = startOfDay(now) - ((new Date(now).getDay() + 6) % 7) * DAY;
  for (const owner of ['u_lead', 'u_c1', 'u_c2', 'u_c3', 'u_c4']) {
    const mine = all<{ id: string }>("SELECT id FROM students WHERE owner_id=? AND stage NOT IN('New','Enrolled') AND lost_at IS NULL ORDER BY id", owner);
    let i = 0;
    for (let d = 0; d < 13; d++) {
      if (d === 6 && monday + d * DAY !== startOfDay(now)) continue; // Sunday is closed, except that the sample day itself is always a working day
      let t = monday + d * DAY + 9 * HOUR + Math.floor(r() * 3) * 15 * MIN;
      while (t < monday + d * DAY + 17.5 * HOUR && mine.length) {
        const kind = pick(['call', 'call', 'video', 'visit']);
        const minutes = kind === 'call' ? 15 : kind === 'video' ? 30 : 45;
        const status = t + minutes * MIN < now ? 'done' : r() < 0.12 ? 'tentative' : 'booked';
        run('INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status,place) VALUES(?,?,?,?,?,?,?,?)',
          newId('apt'), mine[i++ % mine.length].id, owner, kind, t, minutes, status, kind === 'visit' ? 'Admissions block, reception' : null);
        t += minutes * MIN + (3 + Math.floor(r() * 8)) * 15 * MIN;
      }
    }
  }

  // Campus visits booked for later today, so the walk-in screen shows who is still expected.
  for (const [owner, ahead] of [['u_c1', 40], ['u_c2', 70], ['u_lead', 100]] as const) {
    const who = get<{ id: string }>("SELECT id FROM students WHERE owner_id=? AND stage IN('Counselled','Applied') AND lost_at IS NULL ORDER BY id DESC LIMIT 1", owner);
    let t = Math.ceil((now + ahead * MIN) / (15 * MIN)) * 15 * MIN;
    const clash = () => get("SELECT 1 FROM appointments WHERE owner_id=? AND status<>'cancelled' AND start_at<? AND start_at+minutes*60000>?", owner, t + 45 * MIN, t);
    while (clash() && t < startOfDay(now) + DAY) t += 15 * MIN;
    if (who && t + 45 * MIN <= startOfDay(now) + DAY) run('INSERT INTO appointments(id,student_id,owner_id,kind,start_at,minutes,status,place) VALUES(?,?,?,?,?,?,?,?)', newId('apt'), who.id, owner, 'visit', t, 45, 'booked', 'Admissions block, reception');
  }

  // Earlier today in the access log, including the kinds of event the office wants to catch.
  const ctx = (id: string, desk: string, office = true): Ctx => {
    const u = get<any>('SELECT * FROM users WHERE id=?', id);
    return { ip: office ? '10.20.0.' + (10 + staff.findIndex((s) => s[0] === id)) : '49.36.0.21', office, device: { id: 'seed', label: desk }, user: u };
  };
  const t0 = now - 5 * HOUR;
  const someone = all<{ id: string; name: string }>("SELECT id,name FROM students WHERE owner_id='u_c5' LIMIT 3");
  const entries: [number, Ctx, string, any][] = [
    [0, ctx('u_c2', 'Laptop R-22', false), 'access.denied', { detail: 'Outside the office network (POST /api/auth/login)', blocked: true }],
    [9, ctx('u_c5', 'Desk 12'), 'auth.signin', {}],
    [14, ctx('u_lead', 'Desk 07'), 'students.search', { detail: '"sharma" · 6 results' }],
    [21, ctx('u_c3', 'Desk 05'), 'student.create', { type: 'student', id: someone[0]?.id, name: someone[0]?.name, detail: 'Walk-in' }],
    [33, ctx('u_manager', 'Desk 01'), 'contact.reveal', { type: 'student', id: someone[1]?.id, name: someone[1]?.name, detail: 'Revealed phone · Reason: fee refund call' }],
    [41, ctx('u_c2', 'Desk 11'), 'copy.blocked', { detail: '120 lines from the students screen', blocked: true }],
    [48, ctx('u_c5', 'Desk 12'), 'student.view', { type: 'student', id: someone[2]?.id, name: someone[2]?.name, detail: 'Record 41 in 10 minutes', blocked: true }],
    [60, { ip: '106.51.0.77', office: false, device: null, user: null }, 'access.denied', { detail: 'Outside the office network · Device not registered (Opened the app)', blocked: true }],
  ];
  const span = 4.6 * HOUR;
  for (const [m, c, action, o] of entries) audit(c, action, { ...o, at: Math.round(t0 + (span * m) / 60) });
  run('INSERT INTO alerts(id,kind,user_id,title,detail,at) VALUES(?,?,?,?,?,?)', newId('alt'), 'paused', 'u_c5', "Karan Malhotra's account is paused", 'Opened 41 student records in 10 minutes.', Math.round(t0 + (span * 48) / 60));
  // Attendance for the month so far: most people are in on most working days, at slightly different times.
  run('DELETE FROM attendance');
  const monthStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime();
  for (const [id] of staff) {
    for (let d = monthStart; d <= startOfDay(now); d += DAY) {
      const isToday = d === startOfDay(now);
      if ((new Date(d + 12 * HOUR).getDay() === 0 && !isToday) || (!isToday && r() < 0.08)) continue;
      if (isToday && id === 'u_c4') continue; // away today
      const inAt = d + 9 * HOUR + Math.floor(r() * 40) * MIN;
      if (isToday && inAt > now) continue;
      run('INSERT INTO attendance(user_id,day,first_at,last_at) VALUES(?,?,?,?)', id, d, inAt, isToday ? Math.max(inAt, now - Math.floor(r() * 25) * MIN) : d + 17.5 * HOUR + Math.floor(r() * 60) * MIN);
    }
  }
  seedDesk(now);
  // The demo opens with three leads waiting and automatic assignment off, so both ways of handing out leads can be shown.
  // An office that never touches the switch has it on (the default wherever the setting is read).
  run("INSERT OR REPLACE INTO settings(key,value) VALUES('auto_assign','0')");
  run("INSERT OR REPLACE INTO settings(key,value) VALUES('seeded_day',?)", today());
}

/** A little of the office's own back-and-forth, so Messages, the bell and Escalations open with something in them. */
function seedDesk(now: number) {
  const msg = (from: string, to: string | null, minsAgo: number, body: string, student: string | null = null) =>
    run('INSERT INTO staff_messages(id,from_id,to_id,body,student_id,at) VALUES(?,?,?,?,?,?)', newId('msg'), from, to, body, student, now - minsAgo * MIN);
  const mine = (owner: string, n: number) => all<{ id: string; name: string; course: string | null }>("SELECT id, name, course FROM students WHERE owner_id=? AND stage IN('Counselled','Applied') AND lost_at IS NULL ORDER BY created_at LIMIT ?", owner, n);
  const [a, b] = mine('u_c2', 2);
  const [c] = mine('u_c1', 1);
  msg('u_manager', null, 26 * 60, 'Scholarship forms close on the 31st. Please remind every Offer-stage student this week.');
  msg('u_lead', null, 25 * 60, 'Noted. North team will finish the calls by Wednesday.');
  msg('u_c3', null, 95, 'Saturday campus tour is full. Next open slots are on Monday.');
  msg('u_lead', 'u_c1', 70, 'Can you take the B.Tech walk-ins after lunch? Imran is away today.');
  msg('u_c1', 'u_lead', 64, 'Yes, I am free from 2.');
  if (c) msg('u_lead', 'u_c1', 18, 'Please call this one back before 5. The family is deciding today.', c.id);
  msg('u_manager', 'u_lead', 140, 'Good first-reply times this week. Keep the queue under 15 minutes.');
  const note = (user: string, minsAgo: number, kind: string, title: string, detail: string, link: string) =>
    run('INSERT INTO notices(id,user_id,kind,title,detail,link,at) VALUES(?,?,?,?,?,?,?)', newId('ntc'), user, kind, title, detail, link, now - minsAgo * MIN);
  if (c) note('u_c1', 42, 'assign', `New student: ${c.name}`, `${c.course || 'Course not set'} · By Anita Kapoor`, `/student/${c.id}`);
  if (a) {
    run("INSERT INTO escalations(id,student_id,raised_by,team,level,reason,note,at) VALUES(?,?,?,?,?,?,?,?)", newId('esc'), a.id, 'u_c2', 'North', 'lead', 'Fee waiver or discount',
      'Father asks for a 10% sibling discount. The elder brother enrolled here last year.', now - 55 * MIN);
    note('u_lead', 55, 'escalation', `Escalated to you: ${a.name}`, 'Fee waiver or discount · from Rahul Bose', `/student/${a.id}`);
  }
  if (b) {
    run("INSERT INTO escalations(id,student_id,raised_by,team,level,reason,note,status,at,moved_at,moved_how,resolved_at,resolved_by,resolution) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", newId('esc'), b.id, 'u_c2', 'North', 'manager',
      'Eligibility exception', 'Scored 58% in class 12; the course asks for 60%. Strong entrance test result.', 'resolved', now - 9 * HOUR, now - 5 * HOUR, 'Not settled within 4 hours', now - 3 * HOUR, 'u_manager',
      'Approved as an exception on the entrance score. Note it on the application.');
    note('u_manager', 5 * 60, 'escalation', `Escalated to you: ${b.name}`, 'Eligibility exception · Not settled within 4 hours', `/student/${b.id}`);
    run('UPDATE notices SET read_at=? WHERE user_id=?', now - 3 * HOUR, 'u_manager');
  }
}

function startOfDay(t: number) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

if (import.meta.filename === process.argv[1]) {
  console.log(seedIfEmpty() ? 'Seeded synthetic data.' : 'Data already present; nothing changed.');
}
