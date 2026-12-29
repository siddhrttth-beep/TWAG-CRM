// Runs every browser check of the app, several at a time, each against a server, a data folder and a browser of its own.
//   cd web && npm run build && cd .. && node test/browser/all.cjs
// JOBS=2 runs fewer at once. A word after the command runs only the suites whose name contains it: all.cjs work/
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const HELPERS = new Set(['all', 'lib', 'kit', 'serve', 'flow', 'new']); // flow and new are run by core/journeys
const only = process.argv[2] || '';
const suites = ['core', 'work', 'admin', 'public'].flatMap((dir) => fs.readdirSync(path.join(__dirname, dir))
  .filter((f) => f.endsWith('.cjs') && !HELPERS.has(f.slice(0, -4))).map((f) => `${dir}/${f.slice(0, -4)}`)).filter((s) => s.includes(only));
const jobs = Math.max(1, Number(process.env.JOBS) || Math.min(4, os.availableParallelism()));
const logs = fs.mkdtempSync(path.join(os.tmpdir(), 'educrm-browser-'));
const freePort = () => new Promise((done, fail) => { const s = net.createServer().on('error', fail).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });

async function run(suite) {
  const began = Date.now();
  const log = path.join(logs, `${suite.replace('/', '-')}.log`);
  const out = fs.openSync(log, 'w');
  const port = String(await freePort());
  const code = await new Promise((done) => spawn(process.execPath, [path.join(__dirname, `${suite}.cjs`)], { stdio: ['ignore', out, out], env: { ...process.env, PORT: port, EDUCRM_TEST_PORT: port } }).on('exit', done));
  fs.closeSync(out);
  console.log(`${code === 0 ? 'ok    ' : 'FAILED'} ${suite}  ${Math.round((Date.now() - began) / 1000)} s${code === 0 ? '' : `\n${fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() && !/^\s*(ok\b|✓|PASS\b)/i.test(l)).slice(0, 40).join('\n')}\n  full log: ${log}`}`);
  return code === 0;
}
(async () => {
  const queue = [...suites];
  const results = [];
  await Promise.all(Array.from({ length: jobs }, async () => { while (queue.length) results.push(await run(queue.shift())); }));
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `\n${failed} of ${suites.length} suites failed` : `\nAll ${suites.length} suites passed`);
  process.exit(failed ? 1 : 0);
})();
