// Talks to the server. Every request is signed with a key that was made in this browser and cannot be exported from it,
// so a copied cookie or password is useless on any other machine. This is also the one place that knows what to do when
// the server does not answer: reads try again by themselves, writes never do, and the rest of the app is told when the
// connection is in trouble and when it is back.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, backoff, explain, passing, read, unreached, wire } from './net';

export { ApiError, backoff, explain, passing };

type Device = { id: string; label: string; keys: CryptoKeyPair };
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
const stored = () => store<Device | undefined>('readonly', (s) => s.get('current')).then((d) => d || null, () => null);
export async function getDevice() {
  if (device === undefined) device = await stored();
  return device;
}
/** Reads the device from the browser's store again. Every tab of a browser shares one device, and another tab may have
 *  registered since this one last looked: signing with the old key would get this tab refused and, once someone has
 *  signed in on the new one, would look to the server like a stolen session. True when the device changed. */
export async function rereadDevice() {
  const was = device?.id;
  device = await stored();
  return device?.id !== was;
}

// ── Other tabs of this browser ───────────────────────────────────────────────────────────────────────────────────
// They share the device key and the session cookie, so what one tab does to either is told to the rest at once.
export type Word = 'device' | 'restarted' | 'in' | 'out' | 'paused';
const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('educrm') : null;
export const tell = (word: Word) => { try { tabs?.postMessage(word); } catch { /* the other tabs find out on their next request */ } };
export function onWord(fn: (word: Word) => void) {
  const on = (e: MessageEvent) => fn(e.data as Word);
  tabs?.addEventListener('message', on);
  return () => tabs?.removeEventListener('message', on);
}

// ── The server's clock ───────────────────────────────────────────────────────────────────────────────────────────
// Each signature carries the time, and the server refuses one that is more than a minute and a half off. A browser
// whose clock is wrong therefore signs with the server's time: its own clock plus a measured difference. The
// difference is kept between visits, so a returning browser can sign its very first request.
const CLOCK = 'educrm.clock';
let clockOffset = 0;
let clockKnown = false;
try { const kept = localStorage.getItem(CLOCK); if (kept !== null && Number.isFinite(Number(kept))) { clockOffset = Number(kept); clockKnown = true; } } catch { /* storage is off: measured again on each visit */ }

/** Takes one reading of the server's clock and says how far it moved the difference in use. A reading is only as good
 *  as its round trip is short, so a slow one is kept out of storage, and is used at all only when it shows the
 *  difference in use to be wrong by more than the reading's own uncertainty. */
function readClock(serverNow: unknown, sent: number, received: number): number {
  if (typeof serverNow !== 'number') return 0;
  const trip = received - sent;
  const fresh = serverNow - (sent + received) / 2;
  const moved = Math.abs(fresh - clockOffset);
  if (trip < 2000) {
    clockOffset = fresh;
    clockKnown = true;
    try { localStorage.setItem(CLOCK, String(Math.round(fresh))); } catch { /* kept for this visit only */ }
  } else if (moved > trip / 2 + 2000) clockOffset = fresh;
  else return 0;
  return moved;
}

/** Asks the server the time. True when it answered. */
export async function syncClock() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  const sent = Date.now();
  try {
    const res = await fetch('/public/time', { signal: ctl.signal, cache: 'no-store' });
    const now = read(res.status, await res.text())?.now;
    if (typeof now !== 'number') return false;
    readClock(now, sent, Date.now());
    return true;
  } catch { return false; } finally { clearTimeout(timer); }
}

/** The time by the server's clock, for anything on screen that counts down to a time the server named. */
export const serverNow = () => Date.now() + clockOffset;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const b64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));

/** Signs one attempt. `path` is the address exactly as it goes on the wire; the time and the one-time number are new
 *  each call, so a request that is tried again is signed again. */
async function sign(method: string, path: string, body: string): Promise<Record<string, string>> {
  const d = await getDevice();
  if (!d) return {};
  const ts = String(Math.round(Date.now() + clockOffset));
  const nonce = crypto.randomUUID();
  const hash = hex(await crypto.subtle.digest('SHA-256', enc.encode(body)));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, d.keys.privateKey, enc.encode(`${method}\n${path}\n${ts}\n${nonce}\n${hash}`));
  return { 'x-device-id': d.id, 'x-ts': ts, 'x-nonce': nonce, 'x-sig': b64(sig) };
}

// ── Is the server answering? ─────────────────────────────────────────────────────────────────────────────────────
// 'reconnecting' from the first request that got no answer until one does; 'slow' while a request has been on its way
// for several seconds. The shell shows a slim banner for both. A failed write cannot bring the banner down by itself
// (it is not sent again), so while the state is 'reconnecting' the server is asked the time until it answers.
export type Connection = 'fine' | 'slow' | 'reconnecting';
let down = false;
let waiting = 0;
let probe = 0;
let probes = 0;
let connection: Connection = 'fine';
const watchers = new Set<() => void>();
function settle() {
  const next: Connection = down ? 'reconnecting' : waiting > 0 ? 'slow' : 'fine';
  if (next === connection) return;
  connection = next;
  for (const w of watchers) w();
}
const announce = (event: string) => window.dispatchEvent(new CustomEvent('educrm', { detail: { event, data: {} } }));
// When every screen was last told to load again, and how long the next time has to wait after it.
const CALM_MS = 60_000;
let synced = -Infinity;
let gap = 0;
let next = 0;
/**
 * Tells every mounted useData to load again: sent when the connection or the live stream comes back, because the live
 * events of the time in between were missed. The first time it is sent at once. A host that fails some requests and
 * answers others makes the connection go and come back over and over, and reloading everything each time would be the
 * flood that keeps a small server down, so until a minute has passed quietly each further time waits longer: 3 seconds
 * after the one before it, then 6, up to 30.
 */
export function resync() {
  if (next) return; // one is already on its way
  const since = performance.now() - synced;
  if (since > CALM_MS) gap = 0;
  const send = () => {
    next = 0;
    synced = performance.now();
    gap = Math.min(30_000, Math.max(3000, gap * 2));
    announce('resync');
  };
  if (since >= gap) send(); else next = window.setTimeout(send, gap - since);
}

function trouble() {
  if (down) return;
  down = true;
  probes = 0;
  settle();
  ask();
}
function ask(at = backoff(probes++, 1000, 15_000)) {
  clearTimeout(probe);
  probe = window.setTimeout(async () => { if (await syncClock()) reached(); else if (down) ask(); }, at);
}
/** The server answered. True when that ended an outage, in which case every screen has been told to load again. */
function reached() {
  if (!down) return false;
  down = false;
  clearTimeout(probe);
  settle();
  resync();
  return true;
}
window.addEventListener('online', () => { if (down) ask(0); });
document.addEventListener('visibilitychange', () => { if (down && document.visibilityState === 'visible') ask(0); });

/** 'fine', 'slow' or 'reconnecting', for the banner in the shell. */
export const useConnection = () => useSyncExternalStore((w) => { watchers.add(w); return () => watchers.delete(w); }, () => connection);

/** Counts a request as slow once it has been on its way for six seconds, until it ends. */
function timed<T>(p: Promise<T>): Promise<T> {
  let counted = false;
  const timer = setTimeout(() => { counted = true; waiting++; settle(); }, 6000);
  return p.finally(() => { clearTimeout(timer); if (counted) { waiting--; settle(); } });
}

type Guard = (e: ApiError) => void;
let guard: Guard = () => {};
/** The app registers one handler for "you are outside the perimeter", "signed out" and "paused". */
export const onLockout = (g: Guard) => { guard = g; };
export const lockedOut = (e: unknown) => e instanceof ApiError && (e.code === 'perimeter' || e.code === 'signed_out' || e.code === 'paused');

// How long one attempt may take. A read is asked again, so it gives up sooner. A write is not, and the server may
// still carry it out after the browser stopped waiting, so it is given as long as a sleeping host needs to wake.
const READ_MS = 20_000;
const WRITE_MS = 90_000;
const FIRST_MS = 45_000;

type How = { ms?: number; alone?: boolean; quiet?: boolean };
/**
 * One request. A read that gets no answer (the server is restarting, out of reach or busy) is tried twice more, a
 * little later each time and signed afresh; a read that timed out has already waited long enough and is left to its
 * caller. A write is sent once: sent twice it could be recorded twice.
 * `alone`: no further tries here, the caller has its own. `quiet`: a failure changes nothing on screen.
 */
async function request<T>(method: string, url: string, body: unknown, how: How = {}): Promise<T> {
  const path = wire(url, location.origin);
  const raw = body === undefined ? '' : JSON.stringify(body);
  const reading = method === 'GET';
  for (let n = 0; ; n++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), how.ms ?? (reading ? READ_MS : WRITE_MS));
    try {
      const headers = await sign(method, path, raw);
      if (raw) headers['content-type'] = 'application/json';
      const answer = await timed(fetch(path, { method, headers, body: raw || undefined, credentials: 'same-origin', signal: ctl.signal }).then(async (res) => ({ status: res.status, text: await res.text() })))
        .catch(() => { throw new ApiError(0, ctl.signal.aborted ? 'timeout' : 'offline'); });
      const json = read(answer.status, answer.text) as T;
      reached();
      return json;
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      err.write = !reading;
      if (how.quiet) throw err;
      if (unreached(err)) trouble(); else reached();
      if (reading && !how.alone && n < 2 && passing(err) && err.code !== 'timeout') { await sleep(backoff(n, 400, 2000)); continue; }
      if (lockedOut(err)) guard(err);
      throw err;
    } finally { clearTimeout(timer); }
  }
}

export const api = <T = any>(method: string, url: string, body?: unknown) => request<T>(method, url, body);

/** Tells the server about a fault in the app itself, for the access log. Never shown, never tried again. */
export const report = (detail: string) => { request('POST', '/api/client-event', { type: 'error', detail: detail.slice(0, 160) }, { quiet: true }).catch(() => {}); };

/**
 * The one request the app makes when it opens: the two gate checks, the server's clock and time zone, and who is
 * signed in. It is tried once here; the opening screen waits and asks again by itself.
 * A registered browser that has never read the server's clock reads it first, so its signature cannot be refused over
 * a wrong clock. Otherwise the answer itself is the reading, and the question is asked a second time only when the
 * device was refused and the reading shows the clock was the reason: after a restart with an empty disk the device is
 * refused too, and there a second try would only cost time.
 */
export async function startUp<T extends { device: boolean; now?: number }>(): Promise<T> {
  const mine = await getDevice();
  if (mine && !clockKnown) await syncClock();
  const once = async () => {
    const sent = Date.now();
    const answer = await request<T>('GET', '/api/gate', undefined, { ms: FIRST_MS, alone: true });
    return { answer, moved: readClock(answer.now, sent, Date.now()) };
  };
  const first = await once();
  return mine && !first.answer.device && first.moved > 5000 ? (await once()).answer : first.answer;
}

/** Registers this browser as an office device. The private key never leaves it. One tab at a time: a second tab that
 *  was waiting finds the first one's device in the store and uses it, instead of registering the browser twice. */
export async function enrol(code: string, label: string): Promise<Device> {
  const register = async () => {
    const was = (await getDevice())?.id;
    const other = await stored();
    if (other && other.id !== was) return (device = other);
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
    const r = await api<{ deviceId: string; label: string }>('POST', '/api/gate/enrol', { code, label, publicKey: { kty: publicKey.kty, crv: publicKey.crv, x: publicKey.x, y: publicKey.y } });
    if (device && device.id === r.deviceId) return device;
    const made = (device = { id: r.deviceId, label: r.label, keys });
    await store('readwrite', (s) => s.put(made, 'current')).catch(() => { /* the store is closed to this window: registered until the page is reloaded */ });
    tell('device');
    return made;
  };
  return navigator.locks ? navigator.locks.request('educrm-enrol', register) : register();
}

/**
 * Live updates. A signed fetch stream is used instead of EventSource, which cannot send the device signature.
 * The stream is reopened whenever it ends, fails or goes quiet: the server sends a ping every 25 seconds, so a minute
 * of silence means the connection is dead even though nothing closed it. After every reopening the screens are told to
 * load again, since the events in between were missed. A refusal (signed out, device revoked, account paused) goes to
 * the same handler a refused request goes to; the loop carries on, because the app may recover without leaving.
 * A stream that breaks is not yet an outage (a proxy may simply have cut it): the outage starts when it cannot be reopened.
 */
export function openStream() {
  let stopped = false;
  let ctl: AbortController | null = null;
  (async () => {
    let fails = 0;
    let opened = false;
    while (!stopped) {
      ctl = new AbortController();
      const connect = setTimeout(() => ctl?.abort(), READ_MS); // for the headers only: the body is meant to stay open
      let quiet = 0;
      let open = false;
      try {
        const res = await fetch('/api/events', { headers: await sign('GET', '/api/events', ''), signal: ctl.signal, credentials: 'same-origin' });
        clearTimeout(connect);
        // Only the server's own stream counts as open. A proxy page or a stray answer with status 200 is no stream.
        const live = res.ok && !!res.body && (res.headers.get('content-type') || '').includes('text/event-stream');
        if (!live) read(res.ok ? 502 : res.status, await res.text().catch(() => ''));
        if (!reached() && opened) resync();
        open = opened = true;
        fails = 0;
        const reader = res.body!.getReader();
        const heard = () => { clearTimeout(quiet); quiet = window.setTimeout(() => { reader.cancel().catch(() => {}); }, 60_000); };
        const dec = new TextDecoder();
        let buf = '';
        heard();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          heard();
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
            if (!event) continue;
            let detail: unknown = {};
            try { if (data) detail = JSON.parse(data); } catch { continue; } // half a message: the next reload has it
            window.dispatchEvent(new CustomEvent('educrm', { detail: { event, data: detail } }));
          }
        }
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && lockedOut(e)) guard(e);
        else if (!open && (!(e instanceof ApiError) || unreached(e))) trouble();
      } finally { clearTimeout(connect); clearTimeout(quiet); }
      if (stopped) return;
      await sleep(backoff(fails++, 1000, 15_000));
    }
  })();
  return () => { stopped = true; ctl?.abort(); };
}

/** While a signed-in tab is on screen, asks the server the time every few minutes. The host puts an idle server to
 *  sleep, and a tab that is only being looked at (someone presenting from it) sends nothing by itself. Each answer
 *  also keeps the clock difference fresh; no answer starts the reconnecting state. A hidden tab stays silent. */
export function keepAwake(every = 4 * 60_000) {
  const timer = setInterval(async () => {
    if (document.visibilityState !== 'visible') return;
    if (await syncClock()) reached(); else trouble();
  }, every);
  return () => clearInterval(timer);
}

/** A key for the `once` field of a write: the server carries out a write with the same key a single time. */
export const newKey = () => crypto.randomUUID();

// The last answer for each address, so a screen that was open a moment ago paints at once when it is opened again and
// is refreshed behind. Held in memory only, and emptied whenever the person at the screen may have changed.
const kept = new Map<string, unknown>();
let era = 0;
/** Empties what useData remembers: on sign-out, on a lockout, when another person signs in, when the data was replaced. */
export function forget() { kept.clear(); era++; }
function keep(url: string, data: unknown) {
  kept.delete(url);
  kept.set(url, data);
  if (kept.size > 40) kept.delete(kept.keys().next().value!);
}
/** For a screen that loads by its own rules (the students list): what was kept for an address, and a way to keep an
 *  answer. Take `keeping()` before asking: an answer that arrives after the memory was emptied is not kept. */
export const recall = <T>(url: string): T | null => (kept.has(url) ? (kept.get(url) as T) : null);
export function keeping() { const from = era; return (url: string, data: unknown) => { if (from === era) keep(url, data); }; }
/** Two addresses that differ only after the `?` are one list with other filters: the rows on screen stay while the new
 *  ones load. Any other change of address is another record, and nothing of the old one is shown under it. */
const sameList = (a: string | null, b: string | null) => !!a && !!b && a.split('?')[0] === b.split('?')[0];

/** What a screen holds: the address it last asked for, the rows it has, and the address those rows really came from. */
type Loaded<T> = { url: string | null; data: T | null; from: string | null; error: ApiError | null };
const NOTHING = { data: null, from: null };
const remembered = <T>(url: string | null) => (url !== null && kept.has(url) ? { data: kept.get(url) as T, from: url } : null);
const onScreen = <T>(s: Loaded<T>, url: string | null) => (s.url === url || (!(url !== null && kept.has(url)) && sameList(s.url, url)) ? { data: s.data, from: s.from } : remembered<T>(url) ?? NOTHING);

/**
 * Loads a resource and reloads it when a matching live event arrives, the window comes back into view or the
 * connection returns. A load that failed because the server did not answer is tried again by itself, further apart
 * each time, for as long as the screen is open.
 * `data` stays null until the first answer; `error` is set when the latest load failed; keep showing `data` when `stale`.
 * `fresh` says that `data` is an answer to this very address, and not the rows of the filter or week before it.
 */
export function useData<T = any>(url: string | null, events: string[] = [], match?: (data: any) => boolean) {
  const [state, setState] = useState<Loaded<T>>(() => ({ url, ...(remembered<T>(url) ?? NOTHING), error: null }));
  const turn = useRef(0);
  const again = useRef({ timer: 0, tries: 0 });
  const reload = useCallback((): Promise<void> => {
    clearTimeout(again.current.timer);
    if (!url) return Promise.resolve();
    const mine = ++turn.current;
    const from = era;
    return api<T>('GET', url).then(
      (data) => {
        if (from === era) keep(url, data);
        if (turn.current !== mine) return;
        again.current.tries = 0;
        setState({ url, data, from: url, error: null });
      },
      (error) => {
        if (turn.current !== mine) return;
        setState((s) => ({ url, ...onScreen(s, url), error }));
        // No answer, or a fault on the server's side: ask again by itself. A fault is given three more chances; an
        // answer such as "not found" or "not yours" is final.
        const faults = error instanceof ApiError && error.status >= 500 && !passing(error);
        if (passing(error) || (faults && again.current.tries < 3)) again.current.timer = window.setTimeout(() => { if (turn.current === mine) reload(); }, backoff(again.current.tries++, 2000, 15_000));
      },
    );
  }, [url]);
  useEffect(() => { again.current.tries = 0; reload(); }, [reload]);
  useEffect(() => () => { turn.current++; clearTimeout(again.current.timer); }, []);
  const matchRef = useRef(match);
  matchRef.current = match;
  const key = events.join(',');
  useEffect(() => {
    // A burst of live events (one inbound message causes several) reloads once, 150 ms after the first. A list or a
    // count is open in every tab of the office and hears every event, so after that it reloads at most once in two
    // seconds: that is what keeps a busy room from flooding a small server. A hook with `match` is one record hearing
    // only its own events, so it follows each of them. A hidden tab does not reload at all: it catches up when it is
    // looked at again.
    let timer = 0;
    let last = 0;
    const later = () => {
      if (timer) return;
      const gap = matchRef.current ? 0 : 2000;
      timer = window.setTimeout(() => { timer = 0; last = Date.now(); reload(); }, Math.max(150, last + gap - Date.now()));
    };
    const onEvent = (e: Event) => {
      const d = (e as CustomEvent).detail;
      if (d.event === 'resync') { clearTimeout(timer); timer = 0; last = Date.now(); reload(); }
      else if (document.visibilityState === 'visible' && key.split(',').includes(d.event) && (!matchRef.current || matchRef.current(d.data))) later();
    };
    const onFocus = () => { if (document.visibilityState === 'visible') later(); };
    window.addEventListener('educrm', onEvent);
    document.addEventListener('visibilitychange', onFocus);
    return () => { clearTimeout(timer); window.removeEventListener('educrm', onEvent); document.removeEventListener('visibilitychange', onFocus); };
  }, [reload, key]);
  // What is shown belongs to the address asked for now: the state when it is for this address, else what was kept for
  // it, else (the same list with other filters) the rows already on screen, else nothing.
  const { data, from } = onScreen(state, url);
  const error = state.url === url ? state.error : null;
  // `loading`: nothing to show yet and nothing has failed. `stale`: what is on screen is from an earlier load, because the
  // latest one failed. A screen shows <Waiting> until there is data; the shell says when the connection is in trouble.
  return { data, fresh: data !== null && from === url, error, reload, loading: !!url && data === null && error === null, stale: data !== null && error !== null };
}
