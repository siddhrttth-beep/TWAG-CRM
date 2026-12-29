// Builds what the container runs into a new folder:  node scripts/build.mjs <folder>
//
//   <folder>/server/*.js   the server with its TypeScript types taken out. Node can take them out itself at every
//                          start, but on a tenth of a processor that is about two seconds of each cold start.
//   <folder>/web/dist      the built web app, with a Brotli and a gzip copy beside every file that compresses, so
//                          the server never spends processor time compressing while someone waits.
//   <folder>/package.json
//
// The layout is the repository's own, because the server finds the web app relative to itself. Development and the
// tests keep running the .ts sources; nothing here changes them. Node's built-in modules only.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stop = (message) => { console.error(message); process.exit(1); };
const filesIn = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name));

if (!process.argv[2]) stop('Say where to build:  node scripts/build.mjs <folder>');
const out = resolve(process.argv[2]);
if (existsSync(out) && readdirSync(out).length) stop(`${out} is not empty. Give a new folder, so nothing old is left in what gets run.`);
if (!existsSync(join(root, 'web', 'dist', 'index.html'))) stop('The web app is not built yet. Run:  cd web && npm ci && npm run build');

// ── The server ───────────────────────────────────────────────────────────────────────────────────────────────────
// Types are replaced by spaces, so every line and column stays where it was and an error in the logs still points
// at the right place in the .ts source. The only other change: './x.ts' in an import becomes './x.js'.
const IMPORT = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\n]+?)\.ts\2/g;
const IMPORTED = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\n]+)\1/g;
const written = [];
for (const file of filesIn(join(root, 'server'))) {
  const to = join(out, relative(root, file)).replace(/\.ts$/, '.js');
  mkdirSync(dirname(to), { recursive: true });
  if (extname(file) !== '.ts') { cpSync(file, to); continue; }
  writeFileSync(to, stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' }).replace(IMPORT, '$1$2$3.js$2'));
  written.push(to);
}
// Every file a built file imports must be there too; a missing one would only show when the container starts.
for (const file of written) {
  for (const [, , path] of readFileSync(file, 'utf8').matchAll(IMPORTED)) {
    if (!existsSync(resolve(dirname(file), path))) stop(`${relative(out, file)} imports ${path}, which is not in the build.`);
  }
}
cpSync(join(root, 'package.json'), join(out, 'package.json'));

// ── The web app ──────────────────────────────────────────────────────────────────────────────────────────────────
const COMPRESSES = new Set(['.html', '.js', '.css', '.svg', '.json', '.webmanifest', '.txt']);
const dist = join(out, 'web', 'dist');
// Copied from the folder itself, also when web/dist is a link to one. A link would be copied as a link, and the
// compressed copies below would then be written through it, into the folder this build was made from.
cpSync(realpathSync(join(root, 'web', 'dist')), dist, { recursive: true, filter: (from) => !(/\.(br|gz)$/.test(from) && existsSync(from.replace(/\.(br|gz)$/, ''))) });
let plain = 0;
let smallest = 0;
for (const file of filesIn(dist)) {
  const data = readFileSync(file);
  plain += data.length;
  let best = data.length;
  if (COMPRESSES.has(extname(file))) {
    const copies = {
      '.br': brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
      '.gz': gzipSync(data, { level: 9 }),
    };
    // A copy that is not smaller than the file is not worth choosing, so it is not written.
    for (const [ext, copy] of Object.entries(copies)) if (copy.length < data.length) { writeFileSync(file + ext, copy); best = Math.min(best, copy.length); }
  }
  smallest += best;
}
const kb = (n) => `${(n / 1024).toFixed(0)} KB`;
console.log(`Built ${relative(process.cwd(), out) || '.'}: ${written.length} server files; web app ${kb(plain)}, ${kb(smallest)} when sent compressed.`);
