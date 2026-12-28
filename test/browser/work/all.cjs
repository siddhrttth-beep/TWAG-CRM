// Runs every browser check of the working screens, one after the other, each against its own fresh server.
//   node test/browser/work/all.cjs
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const failed = [];
for (const name of ['loads', 'saves', 'people', 'search', 'record', 'layout']) {
  console.log(`\n── ${name} ──`);
  const run = spawnSync(process.execPath, [path.join(__dirname, `${name}.cjs`)], { stdio: 'inherit' });
  if (run.status !== 0) failed.push(name);
}
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : '\nEvery check passed.');
process.exitCode = failed.length ? 1 : 0;
