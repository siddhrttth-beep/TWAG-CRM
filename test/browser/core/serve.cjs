// Starts the demo server from this checkout for a browser test: its own port, an empty data folder outside the
// repository, and the same settings the hosted demo runs with. `stop` ends it; `wipe` empties the data folder, which is
// what every restart on the demo host does.
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const ROOT = resolve(__dirname, '..', '..', '..');

async function serve(port = Number(process.env.PORT || 19705), env = {}) {
  const data = mkdtempSync(join(tmpdir(), 'educrm-browser-'));
  const base = `http://127.0.0.1:${port}`;
  let child = null;
  const up = async () => {
    for (let i = 0; i < 100; i++) {
      if (await fetch(`${base}/public/time`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`the server did not start on ${base}`);
  };
  const start = async () => {
    child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], {
      cwd: ROOT, stdio: 'ignore',
      env: { ...process.env, EDUCRM_DEMO: '1', EDUCRM_DEMO_ROAMING: '1', EDUCRM_IP_HEADER: 'x-forwarded-for', EDUCRM_DATA_DIR: data, PORT: String(port), ...env },
    });
    await up();
  };
  const stop = () => new Promise((done) => {
    if (!child || child.exitCode !== null) return done();
    child.once('exit', () => done());
    child.kill('SIGTERM');
  });
  const wipe = () => { rmSync(data, { recursive: true, force: true }); mkdirSync(data, { recursive: true }); };
  await start();
  return { base, data, start, stop, wipe, end: async () => { await stop(); rmSync(data, { recursive: true, force: true }); } };
}

module.exports = { serve, ROOT };
