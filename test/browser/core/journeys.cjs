// Runs the two end-to-end journeys (flow.cjs, 29 steps; new.cjs, 24 steps), each against a server started from this
// checkout on an empty data folder. Usage: node test/browser/core/journeys.cjs   (after `cd web && npm run build`)
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { serve } = require('./serve.cjs');

(async () => {
  let failed = 0;
  for (const name of ['flow.cjs', 'new.cjs']) {
    const server = await serve();
    const run = spawnSync(process.execPath, [join(__dirname, name)], { env: { ...process.env, BASE: server.base }, encoding: 'utf8', timeout: 600_000 });
    await server.end();
    const out = `${run.stdout || ''}${run.stderr || ''}`;
    const bad = out.split('\n').filter((l) => /^(FAIL|CRASH|FAILED)/.test(l));
    console.log(`── ${name}: ${out.split('\n').filter((l) => /^ok/.test(l)).length} steps passed, ${bad.length} failed`);
    for (const l of out.split('\n').filter((l) => /^(FAIL|CRASH|FAILED|note|errors:|\d+ ok)/.test(l))) console.log('   ' + l);
    if (bad.length || run.status !== 0) failed++;
  }
  process.exit(failed ? 1 : 0);
})();
