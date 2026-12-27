import { createServer } from 'node:http';
import { BootError, prepare } from './boot.ts';
import { config } from './config.ts';
import { handle } from './http.ts';
import './routes-core.ts';
import './routes-team.ts';
import './routes-admin.ts';
import './routes-work.ts';
import { refreshDemoData } from './seed.ts';

try {
  prepare();
} catch (e) {
  if (!(e instanceof BootError)) throw e;
  console.error(e.message);
  process.exit(1);
}
if (config.demo) setInterval(() => { if (refreshDemoData()) console.log('Demo data refreshed for today.'); }, 10 * 60_000).unref();

export const server = createServer(handle);
server.on('error', (e) => { console.error(e); process.exit(1); }); // cannot listen: say so and stop
server.listen(config.port, () => console.log(`EduCRM listening on :${config.port}${config.demo ? ' (demo mode)' : ''}`));

// Once the server is up, one failed request must not take every other user down with it: log the fault and keep serving.
process.on('uncaughtException', (e) => console.error('Unexpected error (still serving):', e));
process.on('unhandledRejection', (e) => console.error('Unexpected rejection (still serving):', e));
