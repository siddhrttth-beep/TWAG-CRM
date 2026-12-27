// One gateway for every channel. Each adapter turns a provider's webhook into the same Inbound shape, and builds the
// provider's send request from the same outbound call. Nothing else in the app knows which provider is behind a channel.
//
// Adapters are provider-shaped: field names follow the named provider's webhook, and one function per adapter holds the
// mapping. Without credentials a channel runs in "simulated" mode: the request is built and stored, not sent.
import { audit } from './audit.ts';
import { autoAssign } from './allocate.ts';
import { maskEmail, maskPhone, newId, redact, seal, token, unseal } from './crypto.ts';
import { all, get, run, setSetting, setting } from './db.ts';
import { publish, tellVisitor } from './sse.ts';
import { tellStudent, addInteraction, createStudent, findByContact } from './students.ts';
import { HttpError, type Channel, type Ctx, type Student } from './types.ts';

export type Inbound =
  | { type: 'status'; ref: string; status: string }
  | {
      type: 'event'; phone?: string; email?: string; name?: string; studentId?: string; course?: string;
      kind: 'message' | 'call' | 'visit' | 'session'; body: string; status?: string; meta?: Record<string, unknown>; ref?: string; at?: number;
    };

type Who = { phone: string; email: string; name: string; studentId?: string };
type Adapter = {
  label: string;
  provider: string;
  source: string; // how a new lead from this channel is labelled
  parse(payload: any): Inbound[];
  build?(to: { phone?: string; email?: string }, msg: { body: string; subject?: string }): { url: string; payload: Record<string, unknown> };
  live?(): boolean;
  sample(who: Who, text: string): unknown;
};

const env = (k: string) => process.env[k] || '';

// ── Provider keys ────────────────────────────────────────────────────────────────────────────────────────────────
// A manager pastes a provider's keys in Settings › Setup. They are kept sealed (AES-256-GCM) in the database, used only
// on the server, and never sent back to a browser. The same values can instead be set as environment variables.
type KeyField = { key: string; label: string; env: string; secret?: boolean; optional?: boolean; hint?: string };
export const CONNECT: Record<string, { provider: string; where: string; fields: KeyField[] }> = {
  whatsapp: { provider: 'WhatsApp Cloud API (Meta)', where: 'Meta Business › WhatsApp › API setup', fields: [
    { key: 'token', label: 'Access token', env: 'WHATSAPP_TOKEN', secret: true },
    { key: 'phoneId', label: 'Phone number ID', env: 'WHATSAPP_PHONE_ID' },
    { key: 'verify', label: 'Webhook verify token', env: 'WHATSAPP_VERIFY_TOKEN', secret: true, optional: true, hint: 'Any phrase you choose; enter the same one in Meta.' },
  ] },
  sms: { provider: 'Twilio Programmable Messaging', where: 'Twilio Console › Account info', fields: [
    { key: 'sid', label: 'Account SID', env: 'SMS_ACCOUNT_SID' },
    { key: 'token', label: 'Auth token', env: 'SMS_AUTH_TOKEN', secret: true },
    { key: 'from', label: 'Sender ID or number', env: 'SMS_SENDER', hint: 'The DLT-registered sender.' },
  ] },
  email: { provider: 'SendGrid Mail Send', where: 'SendGrid › Settings › API keys', fields: [
    { key: 'key', label: 'API key', env: 'MAIL_API_KEY', secret: true },
    { key: 'from', label: 'From address', env: 'MAIL_FROM', hint: 'A verified sender, such as admissions@yourcollege.in.' },
  ] },
  call: { provider: 'Exotel click-to-call', where: 'Exotel › Settings › API', fields: [
    { key: 'sid', label: 'Account SID', env: 'CALL_ACCOUNT_SID' },
    { key: 'key', label: 'API key', env: 'CALL_API_KEY' },
    { key: 'token', label: 'API token', env: 'CALL_API_TOKEN', secret: true },
    { key: 'callerId', label: 'Virtual number', env: 'CALLER_ID', hint: 'The number students see.' },
    { key: 'desk', label: 'Office desk line', env: 'DESK_NUMBER', hint: 'The phone that rings first, then the student is bridged in.' },
  ] },
};
let keyCache: Record<string, Record<string, string>> | null = null;
const storedKeys = () => (keyCache ??= (() => { try { const v = setting('channel_keys'); return v ? JSON.parse(unseal(v)) : {}; } catch { return {}; } })());
/** One value for a channel: what the manager saved, or else the environment variable of the same meaning. */
export const cred = (channel: string, key: string) => storedKeys()[channel]?.[key] || env(CONNECT[channel]?.fields.find((f) => f.key === key)?.env || '');
const hasKeys = (channel: string) => CONNECT[channel].fields.every((f) => f.optional || !!cred(channel, f.key));
/** What a browser may know: which fields are filled, plain values as they are, secrets as their last four characters. */
export function connectionOf(channel: string) {
  const c = CONNECT[channel];
  if (!c) return null;
  return { provider: c.provider, where: c.where, connected: hasKeys(channel), fields: c.fields.map((f) => { const v = cred(channel, f.key); return { key: f.key, label: f.label, secret: !!f.secret, optional: !!f.optional, hint: f.hint || '', set: !!v, shown: !v ? '' : f.secret ? `••••${v.slice(-4)}` : v }; }) };
}
/** Saves a channel's keys. A field left blank keeps the value already saved, so one key can be replaced on its own. */
export function connectChannel(channel: string, values: Record<string, unknown>) {
  const c = CONNECT[channel];
  if (!c) throw new HttpError(400, 'cannot_connect_channel');
  const next = { ...storedKeys() };
  const mine = { ...(next[channel] || {}) };
  for (const f of c.fields) {
    const v = typeof values?.[f.key] === 'string' ? (values[f.key] as string).trim().slice(0, 600) : '';
    if (/[\r\n]/.test(v)) throw new HttpError(400, 'bad_key');
    if (v) mine[f.key] = v;
    if (!f.optional && !mine[f.key] && !env(f.env)) throw new HttpError(400, 'key_required');
  }
  next[channel] = mine;
  setSetting('channel_keys', seal(JSON.stringify(next)));
  keyCache = null;
}
export function disconnectChannel(channel: string) {
  if (!CONNECT[channel]) throw new HttpError(400, 'cannot_connect_channel');
  const next = { ...storedKeys() };
  delete next[channel];
  setSetting('channel_keys', seal(JSON.stringify(next)));
  keyCache = null;
}
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
/** The real request for a connected channel, in the provider's published format. */
function liveRequest(channel: string, to: { phone?: string; email?: string }, msg: { body: string; subject?: string }): { url: string; init: RequestInit } | null {
  const k = (key: string) => cred(channel, key);
  if (channel === 'whatsapp') return { url: `https://graph.facebook.com/v21.0/${k('phoneId')}/messages`, init: { method: 'POST', headers: { Authorization: `Bearer ${k('token')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ messaging_product: 'whatsapp', to: `91${to.phone}`, type: 'text', text: { body: msg.body } }) } };
  if (channel === 'sms') return { url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(k('sid'))}/Messages.json`, init: { method: 'POST', headers: { Authorization: basic(k('sid'), k('token')), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ To: `+91${to.phone}`, From: k('from'), Body: msg.body }).toString() } };
  if (channel === 'email') return { url: 'https://api.sendgrid.com/v3/mail/send', init: { method: 'POST', headers: { Authorization: `Bearer ${k('key')}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ personalizations: [{ to: [{ email: to.email }] }], from: { email: k('from') }, subject: msg.subject || 'From the admissions office', content: [{ type: 'text/plain', value: msg.body }] }) } };
  if (channel === 'call') return { url: `https://api.exotel.com/v1/Accounts/${encodeURIComponent(k('sid'))}/Calls/connect.json`, init: { method: 'POST', headers: { Authorization: basic(k('key'), k('token')), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ From: k('desk'), To: `0${to.phone}`, CallerId: k('callerId') }).toString() } };
  return null;
}

export const adapters: Record<Channel, Adapter> = {
  whatsapp: {
    label: 'WhatsApp', provider: 'WhatsApp Cloud API (Meta)', source: 'WhatsApp',
    parse(p) {
      const out: Inbound[] = [];
      for (const entry of p?.entry || []) for (const change of entry.changes || []) {
        const v = change.value || {};
        const names = new Map<string, string>((v.contacts || []).map((c: any) => [c.wa_id, c.profile?.name]));
        for (const m of v.messages || []) {
          out.push({ type: 'event', phone: m.from, name: names.get(m.from), kind: 'message', body: m.text?.body ?? `[${m.type}]`, ref: m.id, at: Number(m.timestamp) * 1000 || undefined });
        }
        for (const s of v.statuses || []) out.push({ type: 'status', ref: s.id, status: s.status });
      }
      return out;
    },
    build: (to, msg) => ({
      url: `https://graph.facebook.com/v21.0/${env('WHATSAPP_PHONE_ID') || '{phone-number-id}'}/messages`,
      payload: { messaging_product: 'whatsapp', to: `91${to.phone}`, type: 'text', text: { body: msg.body } },
    }),
    live: () => hasKeys('whatsapp'),
    sample: (w, text) => ({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA_ID', changes: [{ field: 'messages', value: {
        messaging_product: 'whatsapp', metadata: { display_phone_number: '911140000000', phone_number_id: 'PHONE_ID' },
        contacts: [{ profile: { name: w.name }, wa_id: `91${w.phone}` }],
        messages: [{ from: `91${w.phone}`, id: `wamid.${token().slice(0, 20)}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }],
      } }] }],
    }),
  },
  sms: {
    label: 'SMS', provider: 'SMS gateway (Twilio-style fields)', source: 'SMS',
    live: () => hasKeys('sms'),
    parse: (p) => (p?.Body ? [{ type: 'event', phone: p.From, kind: 'message', body: String(p.Body), ref: p.MessageSid }] : []),
    build: (to, msg) => ({ url: 'https://sms-provider.example/messages', payload: { To: `+91${to.phone}`, From: env('SMS_SENDER') || 'EDUCRM', Body: msg.body } }),
    sample: (w, text) => ({ MessageSid: `SM${token().slice(0, 16)}`, From: `+91${w.phone}`, To: '+911140000000', Body: text }),
  },
  call: {
    label: 'Calls', provider: 'Cloud telephony (Exotel-style fields)', source: 'Phone call',
    live: () => hasKeys('call'),
    parse(p) {
      if (!p?.CallSid) return [];
      const done = p.CallType === 'completed';
      const secs = Number(p.DialCallDuration || 0);
      return [{ type: 'event', phone: p.CallFrom, kind: 'call', body: '', status: done ? 'completed' : 'missed', meta: { durationSec: secs }, ref: p.CallSid }];
    },
    // Click-to-call: the provider rings the counsellor's desk phone, then the student. The browser never receives the number.
    build: (to) => ({ url: 'https://telephony-provider.example/calls/connect', payload: { From: env('DESK_NUMBER') || '{counsellor-desk-line}', To: `0${to.phone}`, CallerId: env('CALLER_ID') || '{virtual-number}' } }),
    sample: (w, text) => ({ CallSid: `CA${token().slice(0, 16)}`, CallFrom: `0${w.phone}`, CallTo: '01140000000', Direction: 'incoming', CallType: text === 'missed' ? 'incomplete' : 'completed', DialCallDuration: text === 'missed' ? 0 : 184 }),
  },
  email: {
    label: 'Email', provider: 'Inbound email webhook (SendGrid-style fields)', source: 'Email',
    live: () => hasKeys('email'),
    parse(p) {
      if (!p?.from) return [];
      const m = String(p.from).match(/^(.*?)<([^>]+)>\s*$/);
      const body = p.subject ? `${p.subject}\n\n${p.text || ''}` : String(p.text || '');
      return [{ type: 'event', email: (m ? m[2] : p.from).trim(), name: m?.[1].trim().replace(/^"|"$/g, '') || undefined, kind: 'message', body: body.trim(), meta: { subject: p.subject ? redact(String(p.subject).slice(0, 200)) : undefined }, ref: p['Message-Id'] || p.message_id || undefined }];
    },
    build: (to, msg) => ({ url: 'https://email-provider.example/send', payload: { to: to.email, from: env('MAIL_FROM') || 'admissions@college.example', subject: msg.subject || 'From the admissions office', text: msg.body } }),
    sample: (w, text) => ({ from: `${w.name} <${w.email}>`, to: 'admissions@college.example', subject: 'Admission enquiry', text }),
  },
  chat: {
    label: 'Web chat', provider: 'Built in', source: 'Web chat',
    parse: (p) => (p?.text ? [{ type: 'event', studentId: p.studentId, phone: p.phone, name: p.name, course: p.course, kind: 'message', body: String(p.text) }] : []),
    live: () => true,
    sample: (w, text) => ({ studentId: w.studentId, name: w.name, phone: w.phone, text }),
  },
  video: {
    label: 'Video', provider: 'Jitsi Meet (open source)', source: 'Video session',
    parse: (p) => (p?.studentId ? [{ type: 'event', studentId: p.studentId, kind: 'session', body: p.notes || 'Video session', status: 'completed', meta: { minutes: Number(p.minutes || 0), room: p.room } }] : []),
    live: () => true,
    sample: (w) => ({ studentId: w.studentId, room: `educrm-${token().slice(0, 10)}`, minutes: 25, notes: 'Joined from the link. Walked through the curriculum and fees.' }),
  },
  walkin: {
    label: 'Walk-ins', provider: 'Walk-in form', source: 'Walk-in',
    parse: (p) => (p?.name || p?.studentId ? [{ type: 'event', studentId: p.studentId, phone: p.phone, email: p.email, name: p.name, course: p.course, kind: 'visit', body: p.purpose || 'Visited the campus', status: 'completed', meta: { minutes: Number(p.minutes || 0) } }] : []),
    live: () => true,
    sample: (w) => ({ studentId: w.studentId, name: w.name, phone: w.phone, course: 'BBA', purpose: 'Came to reception to ask about hostel fees.', minutes: 20 }),
  },
};

// Channels a manager adds from Setup. Each gets its own webhook address on the same gateway and a plain message shape
// ({ from, name, text, id }); what arrives lands on the same timeline as every other channel. Replies still go out on
// the built-in channels until the provider's send call is written into an adapter above.
export type Extra = { id: string; label: string; provider: string };
export const extraChannels = (): Extra[] => { try { return JSON.parse(setting('extra_channels', '[]')) as Extra[]; } catch { return []; } };
const custom = (x: Extra): Adapter => ({
  label: x.label, provider: x.provider || 'Webhook', source: x.label,
  parse: (p) => (p?.text || p?.body ? [{ type: 'event', phone: p.phone || p.from, email: p.email, name: p.name, kind: 'message', body: String(p.text || p.body).slice(0, 2000), ref: p.id ? String(p.id) : undefined }] : []),
  sample: (w, text) => ({ id: `msg_${token().slice(0, 12)}`, from: w.phone, name: w.name, text }),
});
export function adapterFor(channel: string): Adapter | undefined {
  if (Object.hasOwn(adapters, channel)) return adapters[channel as Channel];
  const x = extraChannels().find((c) => c.id === channel);
  return x && custom(x);
}

export const channelMode = (c: Channel) => (adapters[c].live?.() ? 'live' : 'simulated');

/** Inbound: provider webhook or simulator → normalise → find or create the student → one timeline. */
export function receive(name: string, payload: unknown): { studentId: string; created: boolean }[] {
  const a = adapterFor(name);
  const channel = name as Channel;
  if (!a) throw new HttpError(404, 'unknown_channel');
  const out: { studentId: string; created: boolean }[] = [];
  for (const item of a.parse(payload)) {
    if (item.type === 'status') {
      const i = get<{ student_id: string }>('SELECT student_id FROM interactions WHERE provider_ref=?', item.ref);
      if (i) {
        run('UPDATE interactions SET status=? WHERE provider_ref=?', item.status, item.ref);
        tellStudent(i.student_id);
      }
      continue;
    }
    // Providers retry a webhook until it is acknowledged. A message id already on the timeline is not written twice.
    if (item.ref && get('SELECT 1 FROM interactions WHERE provider_ref=? AND channel=? LIMIT 1', String(item.ref), channel)) continue;
    let s: Student | undefined = item.studentId ? get<Student>('SELECT * FROM students WHERE id=?', item.studentId) : findByContact(item.phone, item.email);
    const created = !s;
    if (!s) {
      s = createStudent({ name: item.name || 'New enquiry', phone: item.phone, email: item.email, course: item.course, source: a.source, consentChannels: [channel] });
      autoAssign(s);
    }
    addInteraction({ studentId: s.id, channel, direction: 'in', kind: item.kind, body: item.body, status: item.status, meta: item.meta, ref: item.ref, at: item.at && item.at <= Date.now() ? item.at : undefined });
    out.push({ studentId: s.id, created });
  }
  if (out.length) publish('queue', {});
  return out;
}

const SENDABLE = ['whatsapp', 'sms', 'email', 'chat'];

/** Outbound: the counsellor names a student and a channel. The address is read and used here, on the server only. */
export function send(ctx: Ctx, s: Student, channel: Channel, body: string, subject?: string) {
  if (!SENDABLE.includes(channel)) throw new HttpError(400, 'cannot_send_on_channel');
  const text = body.trim();
  if (!text) throw new HttpError(400, 'empty_message');
  if (text.length > 4000) throw new HttpError(400, 'too_long');
  const consent = JSON.parse(s.consent_channels || '[]') as string[];
  if (!consent.includes(channel)) {
    audit(ctx, 'message.send', { type: 'student', id: s.id, name: s.name, detail: `No consent for ${adapters[channel].label}`, blocked: true });
    throw new HttpError(409, 'no_consent');
  }
  const to = { phone: s.phone_enc ? unseal(s.phone_enc) : undefined, email: s.email_enc ? unseal(s.email_enc) : undefined };
  if (channel === 'email' ? !to.email : channel !== 'chat' && !to.phone) throw new HttpError(409, 'no_address');
  const ref = `out_${token().slice(0, 18)}`;
  const id = addInteraction({ studentId: s.id, channel, direction: 'out', kind: 'message', body: text, status: 'sent', actorId: ctx.user?.id, ref, meta: subject ? { subject } : {} });
  if (channel === 'chat') {
    // Only the browser that started this enquiry holds its chat token, so only that browser receives the reply.
    const chat = get<{ token_hash: string }>('SELECT token_hash FROM chats WHERE student_id=? ORDER BY created_at LIMIT 1', s.id);
    if (chat) tellVisitor(chat.token_hash, text, Date.now());
  }
  else dispatch(channel, id, ref, to, { body: text, subject });
  audit(ctx, 'message.send', { type: 'student', id: s.id, name: s.name, detail: adapters[channel].label });
  return { id };
}

function dispatch(channel: Channel, interactionId: string, ref: string, to: { phone?: string; email?: string }, msg: { body: string; subject?: string }) {
  const a = adapters[channel];
  const built = a.build!(to, msg);
  const mode = channelMode(channel);
  // The stored copy keeps the provider's shape but masks the address.
  const shown = JSON.parse(JSON.stringify(built.payload), (k, v) => (typeof v === 'string' && ['to', 'To'].includes(k) ? (v.includes('@') ? maskEmail(v) : maskPhone(v)) : v));
  run('INSERT INTO outbox(id,channel,interaction_id,payload,mode,at) VALUES(?,?,?,?,?,?)', newId('out'), channel, interactionId, JSON.stringify({ url: built.url, body: shown }), mode, Date.now());
  const live = mode === 'live' ? liveRequest(channel, to, msg) : null;
  if (live) {
    fetch(live.url, live.init)
      .then(async (r) => { const j: any = r.ok ? await r.json().catch(() => null) : null; setStatus(ref, r.ok ? 'sent' : 'failed', j?.messages?.[0]?.id || j?.sid || undefined); })
      .catch(() => setStatus(ref, 'failed'));
    return;
  }
  // Simulated provider: delivery receipts arrive the way a real provider would post them.
  setTimeout(() => setStatus(ref, 'delivered'), 1200).unref();
  if (channel === 'whatsapp') setTimeout(() => setStatus(ref, 'read'), 4000).unref();
}

function setStatus(ref: string, status: string, providerRef?: string) {
  const i = get<{ student_id: string }>('SELECT student_id FROM interactions WHERE provider_ref=?', ref);
  if (!i) return;
  run('UPDATE interactions SET status=?, provider_ref=COALESCE(?,provider_ref) WHERE provider_ref=?', status, providerRef ?? null, ref);
  tellStudent(i.student_id);
}

/** Click-to-call by student id. */
export function placeCall(ctx: Ctx, s: Student) {
  if (!s.phone_enc) throw new HttpError(409, 'no_address');
  if (!(JSON.parse(s.consent_channels || '[]') as string[]).includes('call')) {
    audit(ctx, 'call.start', { type: 'student', id: s.id, name: s.name, detail: 'No consent for calls', blocked: true });
    throw new HttpError(409, 'no_consent');
  }
  const ref = `out_${token().slice(0, 18)}`;
  const id = addInteraction({ studentId: s.id, channel: 'call', direction: 'out', kind: 'call', body: '', status: 'ringing', actorId: ctx.user?.id, ref, meta: { durationSec: 0 } });
  const built = adapters.call.build!({ phone: unseal(s.phone_enc) }, { body: '' });
  const mode = channelMode('call');
  const live = mode === 'live' ? liveRequest('call', { phone: unseal(s.phone_enc) }, { body: '' }) : null;
  run('INSERT INTO outbox(id,channel,interaction_id,payload,mode,at) VALUES(?,?,?,?,?,?)', newId('out'), 'call', id, JSON.stringify({ url: live?.url || built.url, body: { ...built.payload, To: s.phone_mask } }), mode, Date.now());
  // Connected: the provider rings the office desk line first, then bridges the student in. The number never reaches a browser.
  if (live) fetch(live.url, live.init).then((r) => { if (!r.ok) setStatus(ref, 'failed'); }).catch(() => setStatus(ref, 'failed'));
  audit(ctx, 'call.start', { type: 'student', id: s.id, name: s.name });
  return { id };
}
export function endCall(ctx: Ctx, interactionId: string, seconds: number, notes: string) {
  const i = get<{ student_id: string; actor_id: string }>("SELECT student_id, actor_id FROM interactions WHERE id=? AND kind='call' AND status='ringing'", interactionId);
  if (!i || i.actor_id !== ctx.user?.id) throw new HttpError(404, 'not_found');
  const secs = Math.max(0, Math.min(4 * 3600, Math.round(seconds)));
  run('UPDATE interactions SET status=?, body=?, meta=? WHERE id=?', secs > 0 ? 'completed' : 'no-answer', notes.slice(0, 2000), JSON.stringify({ durationSec: secs }), interactionId);
  tellStudent(i.student_id);
}

/** Video session on Jitsi Meet (open source). The join link goes to the student through the gateway.
 *  JITSI_URL points at the office's own Jitsi server; the public service is the fallback for demos only. */
export function startVideo(ctx: Ctx, s: Student) {
  const room = `${(env('JITSI_URL') || 'https://meet.jit.si').replace(/\/+$/, '')}/educrm-${token().slice(0, 14)}`;
  const consent = JSON.parse(s.consent_channels || '[]') as string[];
  const via = (['whatsapp', 'sms'] as Channel[]).find((c) => consent.includes(c) && s.phone_enc);
  if (via) send(ctx, s, via, `Your counsellor has started a video session. Join here: ${room}`);
  addInteraction({ studentId: s.id, channel: 'video', direction: 'out', kind: 'session', body: 'Video session started', status: 'started', actorId: ctx.user?.id, meta: { room, sentVia: via ? adapters[via].label : null } });
  audit(ctx, 'video.start', { type: 'student', id: s.id, name: s.name });
  return { room };
}

export function channelHealth() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const counts = new Map(all<{ channel: string; n: number }>('SELECT channel, COUNT(*) n FROM interactions WHERE at>? GROUP BY channel', start.getTime()).map((r) => [r.channel, r.n]));
  return [
    ...(Object.keys(adapters) as Channel[]).map((c) => ({ channel: c as string, label: adapters[c].label, provider: adapters[c].provider, mode: channelMode(c), today: counts.get(c) || 0, custom: false })),
    ...extraChannels().map((x) => ({ channel: x.id, label: x.label, provider: x.provider || 'Webhook', mode: 'simulated', today: counts.get(x.id) || 0, custom: true })),
  ];
}
