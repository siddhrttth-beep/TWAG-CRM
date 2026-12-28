// Runs every check of the office screens, one script after another, each with a server and a browser of its own.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const scripts = fs.readdirSync(__dirname).filter((f) => f.endsWith('.cjs') && !['all.cjs', 'lib.cjs'].includes(f)).sort();
const failed = scripts.filter((f) => spawnSync(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' }).status !== 0);
console.log(failed.length ? `\nFailed: ${failed.join(', ')}` : `\nAll ${scripts.length} scripts passed`);
process.exit(failed.length ? 1 : 0);
