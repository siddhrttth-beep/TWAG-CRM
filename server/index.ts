import { createServer } from 'node:http';
import { config } from './config.ts';
import { handle } from './http.ts';
import './routes-core.ts';
import './routes-team.ts';
import { seedIfEmpty } from './seed.ts';

if (seedIfEmpty()) console.log('Seeded synthetic data.');
export const server = createServer(handle);
server.listen(config.port, () => console.log(`EduCRM listening on :${config.port}${config.demo ? ' (demo mode)' : ''}`));
