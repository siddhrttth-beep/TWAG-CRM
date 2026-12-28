import { createServer } from 'node:http';
import { BootError, prepare } from './boot.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { handle } from './http.ts';
import { keepAwake } from './keepawake.ts';
import './routes-core.ts';
import './routes-team.ts';
import './routes-admin.ts';
import './routes-work.ts';
import { refreshDemoData } from './seed.ts';
import { endStreams } from './sse.ts';

try {
  prepare();
} catch (e) {
  if (!(e instanceof BootError)) throw e;
  console.error(e.message);
  process.exit(1);
}
if (config.demo) setInterval(() => { if (refreshDemoData()) console.log('Demo data refreshed for today.'); }, 10 * 60_000).unref();

export const server = createServer(handle);
// The host's proxy keeps idle connections to this server open and reuses them. Node closes an idle connection after
// 5 seconds by default; a request the proxy sends at that moment is reset and the visitor gets a 502. Outlive the proxy.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.on('error', (e) => { console.error(e); process.exit(1); }); // cannot listen: say so and stop
server.listen(config.port, () => {
  console.log(`EduCRM listening on :${config.port}${config.demo ? ' (demo mode)' : ''}`);
  keepAwake();
});

// Once the server is up, one failed request must not take every other user down with it: log the fault and keep serving.
process.on('uncaughtException', (e) => console.error('Unexpected error (still serving):', e));
process.on('unhandledRejection', (e) => console.error('Unexpected rejection (still serving):', e));

// Stopping. As process 1 of a container Node ignores SIGTERM and SIGINT unless a listener is installed, so the host
// would wait out its grace period and kill it. Stop taking requests, let open ones finish, end the live streams,
// fold the write-ahead log into the database file and leave.
let stopping = false;
function stop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: finishing open requests, then stopping.`);
  const leave = () => { try { db.close(); } catch { /* already closed */ } process.exit(0); };
  server.close(leave);
  endStreams();
  server.closeIdleConnections();
  setTimeout(() => { server.closeAllConnections(); leave(); }, 8_000).unref(); // inside the 10 seconds `docker stop` allows
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
