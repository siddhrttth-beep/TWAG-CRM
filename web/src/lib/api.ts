// Talks to the server. Every request is signed with a key that was made in this browser and cannot be exported from it,
// so a copied cookie or password is useless on any other machine.
import { useCallback, useEffect, useRef, useState } from 'react';

type Device = { id: string; label: string; keys: CryptoKeyPair };
const enc = new TextEncoder();

function store<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('educrm', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('device');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const r = fn(open.result.transaction('device', mode).objectStore('device'));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    };
  });
}

let device: Device | null | undefined;
export async function getDevice() {
  if (device === undefined) device = (await store<Device | undefined>('readonly', (s) => s.get('current')).catch(() => undefined)) || null;
  return device;
}

let clockOffset = 0;
export async function syncClock() {
  const t0 = Date.now();
  const r = await fetch('/public/time').then((x) => x.json()).catch(() => null);
  if (r?.now) clockOffset = r.now - (t0 + Date.now()) / 2;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));

async function sign(method: string, url: string, body: string): Promise<Record<string, string>> {
  const d = await getDevice();
  if (!d) return {};
  const ts = String(Math.round(Date.now() + clockOffset));
  const nonce = crypto.randomUUID();
  const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(body)));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, enc.encode(`${method}\n${url}\n${ts}\n${nonce}\n${hash}`));
  return { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': b64(sig) };
}

export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, any>;
  constructor(status: number, code: string, extra: Record<string, any> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

type Guard = (e: ApiError) => void;
let guard: Guard = () => {};
/** The app registers one handler for "you are outside the perimeter", "signed out" and "paused". */
export const onLockout = (g: Guard) => { guard = g; };

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = await sign(method, url, raw);
  if (raw) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: raw || undefined, credentials: 'same-origin' });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const e = new ApiError(res.status, json?.error || 'error', json || {});
    if (e.code === 'perimeter' || e.code === 'signed_out' || e.code === 'paused') guard(e);
    throw e;
  }
  return json as T;
}

/** Registers this browser as an office device. The private key never leaves it. */
export async function enrol(code: string, label: string) {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const r = await api<{ deviceId: string; label: string }>('POST', '/api/gate/enrol', { code, label, publicKey: { kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y } });
  const current = await getDevice();
  if (current && current.id === r.deviceId) return current;
  device = { id: r.deviceId, label: r.label, keys };
  await store('readwrite', (s) => s.put(device, 'current'));
  return device;
}

/** Live updates. A signed fetch stream is used instead of EventSource, which cannot send the device signature. */
export function openStream() {
  const ctl = new AbortController();
  let stopped = false;
  (async () => {
    let wait = 1000;
    while (!stopped) {
      try {
        const res = await fetch('/api/events', { headers: await sign('GET', '/api/events', ''), signal: ctl.signal, credentials: 'same-origin' });
        if (!res.ok || !res.body) { if (res.status === 401 || res.status === 403 || res.status === 423) return; throw new Error('stream'); }
        wait = 1000;
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            let event = '';
            let data = '';
            for (const line of block.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice(7);
              else if (line.startsWith('data: ')) data += line.slice(6);
            }
            if (event) window.dispatchEvent(new CustomEvent('educrm', { detail: { event, data: data ? JSON.parse(data) : {} } }));
          }
        }
      } catch { if (stopped) return; }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 2, 15_000);
    }
  })();
  return () => { stopped = true; ctl.abort(); };
}

/** A key for the `once` field of a write: the server carries out a write with the same key a single time. */
export const newKey = () => crypto.randomUUID();

/** Loads a resource and reloads it when a matching live event arrives or the window regains focus. */
export function useData<T = any>(url: string | null, events: string[] = [], match?: (data: any) => boolean) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const current = useRef(url);
  current.current = url;
  const reload = useCallback(() => {
    if (!url) return Promise.resolve();
    return api<T>('GET', url).then(
      (d) => { if (current.current === url) { setData(d); setError(null); } },
      (e) => { if (current.current === url) setError(e); },
    );
  }, [url]);
  useEffect(() => { reload(); }, [reload]);
  const matchRef = useRef(match);
  matchRef.current = match;
  const key = events.join(',');
  useEffect(() => {
    let timer = 0;
    const later = () => { clearTimeout(timer); timer = window.setTimeout(reload, 150); };
    const onEvent = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (key.split(',').includes(d.event) && (!matchRef.current || matchRef.current(d.data))) later();
    };
    const onFocus = () => { if (document.visibilityState === 'visible') later(); };
    window.addEventListener('educrm', onEvent);
    document.addEventListener('visibilitychange', onFocus);
    return () => { clearTimeout(timer); window.removeEventListener('educrm', onEvent); document.removeEventListener('visibilitychange', onFocus); };
  }, [reload, key]);
  // `loading`: nothing to show yet and nothing has failed. `stale`: what is on screen is from an earlier load, because the
  // latest one failed. A screen shows <Waiting> until there is data; the shell says when the connection is in trouble.
  return { data, error, reload, loading: !!url && data === null && error === null, stale: data !== null && error !== null };
}

const MESSAGES: Record<string, string> = {
  top_level: 'There is no one above a manager to escalate to.',
  note_required: 'Add a line saying what needs deciding.',
  already_escalated: 'This student already has an open escalation.',
  channel_exists: 'A channel with that name is already there.',
  empty: 'Write a message first.',
  no_consent: 'This student has not agreed to be contacted on that channel.',
  no_address: 'There is no number or address on file for that channel.',
  empty_message: 'Write a message first.',
  slot_taken: 'That time overlaps another session.',
  bad_time: 'Choose a time in the future.',
  too_long: 'That is too long. Shorten it and try again.',
  busy: 'The server is busy for a moment. Try again shortly.',
  reason_required: 'Give a reason of at least 8 characters.',
  reveal_limit: 'You have reached today\'s limit for revealing contact details.',
  consent_required: 'Confirm that the student agreed to be contacted.',
  name_required: 'Enter the student\'s name.',
  bad_code: 'That code is wrong or has expired.',
  outside_network: 'That code cannot be used outside the office network.',
  bad_credentials: 'Wrong email or password.',
  slow_down: 'Too many tries. Wait a few minutes and try again.',
  bad_path: 'That link is not valid.',
  paused: 'This account is paused. A team lead has been alerted.',
  forbidden: 'You do not have access to that.',
  own_device: 'You cannot revoke the device you are using.',
  bad_cidr: 'Enter a network like 203.0.113.0/24.',
  bad_limit: 'That value is outside the allowed range.',
  key_required: 'Fill in every key this provider needs.',
  bad_key: 'A key cannot contain a line break. Paste it again.',
  cannot_connect_channel: 'This channel does not take provider keys.',
  bad_assignee: 'That person cannot be given students.',
  not_found: 'That no longer exists.',
  deactivated: 'This account has been switched off. Ask your manager.',
  rank: 'You can change only the accounts of team leads and counsellors.',
  own_account: 'You can edit your own name, team and desk. Your role and sign-in are changed where the server is installed.',
  bad_network: 'Enter a network like 203.0.113.0/24, or a single address.',
  network_too_wide: 'That range is wider than an office. Use a /16 or smaller.',
  network_exists: 'That network is already on the list.',
  college_exists: 'That college is already on the list.',
  own_network: 'This is the network you are on. Removing it would lock you out.',
  email_in_use: 'Someone already signs in with that email.',
  bad_email: 'Enter a work email address.',
  demo_account: 'The sample sign-in accounts stay as they are in demo mode. Add a new person to try this.',
  bad_amount: 'Enter an amount in rupees.',
  bad_phone: 'Enter a 10-digit mobile number.',
  phone_on_file: 'That number already belongs to another student.',
  not_yours_to_edit: 'This visitor was already on file, so only the reason can be changed here.',
  bad_form: 'Check the name and the mobile number.',
};
export const explain = (e: unknown) => (e instanceof ApiError ? MESSAGES[e.code] || 'Something went wrong. Try again.' : 'Could not reach the server. Check the connection.');
