// Keeps a hosted demo from being put to sleep.
//
// Some hosts stop a web service that has had no visitors for a while (Render's free plan: 15 minutes), need up to a
// minute to start it again, and wipe its disk when they do. When the service knows its own public address, it asks for
// its own health page every few minutes. The request leaves the machine and comes back in through the host's front
// door, so it counts as a visit. It carries no data and touches no student record.
//
// Off unless EDUCRM_KEEP_AWAKE=1. The address is EDUCRM_PUBLIC_URL, or RENDER_EXTERNAL_URL, which Render sets itself.
const MINUTE = 60_000;

/** The address to visit, or '' when keep-awake is off or the address is missing or malformed. */
export function keepAwakeTarget(env: NodeJS.ProcessEnv = process.env): string {
  if (env.EDUCRM_KEEP_AWAKE !== '1') return '';
  const base = (env.EDUCRM_PUBLIC_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/\s?#]+$/.test(base) ? base : '';
}

/** One visit. Resolves true when the health page answered 200; never throws. */
export async function visit(base: string, timeoutMs = 20_000): Promise<boolean> {
  try {
    const res = await fetch(`${base}/public/time`, { headers: { 'user-agent': 'educrm-keep-awake' }, signal: AbortSignal.timeout(timeoutMs) });
    await res.arrayBuffer();
    return res.ok;
  } catch {
    return false;
  }
}

export function keepAwake(log: (line: string) => void = console.log, env: NodeJS.ProcessEnv = process.env) {
  if (env.EDUCRM_KEEP_AWAKE !== '1') return null;
  const base = keepAwakeTarget(env);
  if (!base) {
    log('Keep-awake is on but no public address is set (EDUCRM_PUBLIC_URL). It will not run.');
    return null;
  }
  const minutes = Number(env.EDUCRM_KEEP_AWAKE_MINUTES);
  const every = (Number.isFinite(minutes) && minutes >= 1 && minutes <= 14 ? minutes : 4) * MINUTE;
  let misses = 0;
  let seen = false;
  const round = async (secondTry = false) => {
    if (await visit(base)) {
      if (misses) log(`Keep-awake: ${base} is answering again.`);
      else if (!seen) log('Keep-awake: the first visit was answered.');
      seen = true;
      misses = 0;
      return;
    }
    misses++;
    if (misses === 1 || misses % 30 === 0) log(`Keep-awake: ${base} did not answer.`);
    if (!secondTry) setTimeout(() => round(true), 30_000).unref(); // one more try inside the same window
  };
  const timer = setInterval(round, every);
  timer.unref();
  setTimeout(round, 45_000).unref(); // once soon after the start, so a start nobody visited still counts as visited
  log(`Keep-awake: visiting ${base}/public/time every ${every / MINUTE} minutes.`);
  return timer;
}
