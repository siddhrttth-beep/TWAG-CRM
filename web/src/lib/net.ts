// The parts of the API client that need no browser: which address goes on the wire, how a reply becomes an answer or an
// error, how long to wait before trying again, and the sentence a person reads for each failure. Nothing is imported
// here, so the server's test run can load this file as it is.

export class ApiError extends Error {
  status: number;
  code: string;
  extra: Record<string, any>;
  /** True when the failed request was a write, so its failure means something may not have been saved. */
  write = false;
  constructor(status: number, code: string, extra: Record<string, any> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** The path and query exactly as the browser will send them. The signature covers this string, and the browser rewrites
 *  some characters on the way out (an apostrophe becomes %27), so the address is serialised before it is signed. */
export function wire(url: string, origin: string): string {
  const u = new URL(url, origin);
  return u.pathname + u.search;
}

/**
 * Reads a reply. The status comes first: a proxy standing in front of a stopped or starting server answers with an HTML
 * page (502, 503, 504) or with nothing at all, and that is the error `unavailable`, never a parsing fault. A reply from
 * the server itself is JSON; when it is an error its `error` field is the code.
 */
export function read(status: number, text: string): any {
  let json: any;
  let parsed = true;
  try { json = text ? JSON.parse(text) : null; } catch { parsed = false; }
  if (status >= 200 && status < 300) {
    if (!parsed) throw new ApiError(status, 'unavailable');
    return json;
  }
  const code = parsed && json && typeof json.error === 'string' ? json.error : '';
  if (code) throw new ApiError(status, code, json);
  if (!parsed || !text || status >= 500) throw new ApiError(status, status === 429 ? 'slow_down' : 'unavailable');
  throw new ApiError(status, 'error', json && typeof json === 'object' ? json : {});
}

/** Failures that pass by themselves: the server is restarting, slow, saturated or out of reach for a moment. */
export const passing = (e: unknown) => e instanceof ApiError && (e.code === 'unavailable' || e.code === 'timeout' || e.code === 'offline' || e.code === 'busy');
/** The same, without `busy`: the server did not answer at all, as opposed to answering that it has too much to do. */
export const unreached = (e: unknown) => passing(e) && (e as ApiError).code !== 'busy';

/** How long to wait before retry number `n` (0 is the first): doubling from `first` up to `most`, with a random part so
 *  that many tabs cut off at the same moment do not all come back in the same instant. */
export function backoff(n: number, first = 1000, most = 15_000, random: () => number = Math.random): number {
  return Math.round(Math.min(most, first * 2 ** Math.min(n, 16)) * (0.75 + 0.5 * random()));
}

export const MESSAGES: Record<string, string> = {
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
  too_large: 'That is too much to send at once. Shorten it and try again.',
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
  signed_out: 'You were signed out. Sign in to carry on.',
  perimeter: 'This browser needs to be registered again.',
  server_error: 'The server hit a problem. Try again in a moment.',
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

// What a person reads when the server could not be reached. A failed read loads again by itself; a failed write is
// never sent twice, so its sentence says the change was not saved, or that it may not have been when the request could
// have arrived before the connection went, and leaves trying again to the person.
const READS: Record<string, string> = {
  unavailable: 'EduCRM is restarting. This will load by itself in a moment.',
  timeout: 'The server is taking a long time to answer. Still trying.',
  offline: 'The server could not be reached. Still trying.',
  busy: 'The server is busy for a moment. Still trying.',
};
const WRITES: Record<string, string> = {
  unavailable: 'EduCRM is restarting, so that may not have been saved. Try again in a moment.',
  timeout: 'The server took too long to answer, so that may not have been saved. Check before you try again.',
  offline: 'The server could not be reached, so that may not have been saved. Try again.',
  busy: 'The server is busy for a moment, so that was not saved. Try again shortly.',
};
const NO_CONNECTION = { read: 'You are offline. This will load when the connection is back.', write: 'You are offline, so that was not saved. Try again when the connection is back.' };

/** Any failure as one plain sentence. `online` is false only when the browser itself reports no connection: only then
 *  is the person asked to look at their own connection. */
export function explain(e: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): string {
  if (!(e instanceof ApiError)) return 'Something went wrong. Try again.';
  if (e.code === 'offline' && !online) return e.write ? NO_CONNECTION.write : NO_CONNECTION.read;
  return (e.write ? WRITES : READS)[e.code] || MESSAGES[e.code] || 'Something went wrong. Try again.';
}
