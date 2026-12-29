import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * The opening screen written into index.html has to be painted before the app's style sheets have arrived. So in the
 * built page its own small sheet (src/boot.css) is the only one in the head, and the app's sheets are linked at the
 * end of the body: a browser paints what stands above a style sheet link while that sheet loads, and still holds the
 * script back until it has, so the app itself is never drawn unstyled.
 * Left alone, Vite folds boot.css into the app's sheet. It is therefore taken out of the page before Vite reads it and
 * put back afterwards as a file of its own, named by its content like every other asset so it can be cached for good.
 */
function openingFirst(): Plugin[] {
  const link = '<link rel="stylesheet" href="/src/boot.css">';
  const css = readFileSync(new URL('./src/boot.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n+/g, '');
  const file = `assets/boot-${createHash('sha256').update(css).digest('hex').slice(0, 8)}.css`;
  return [
    { name: 'opening-first:take', apply: 'build', transformIndexHtml: { order: 'pre', handler: (html) => html.replace(`${link}\n`, '') } },
    {
      name: 'opening-first:place',
      apply: 'build',
      generateBundle() { this.emitFile({ type: 'asset', fileName: file, source: css }); },
      transformIndexHtml: {
        order: 'post',
        handler(html) {
          if (!html.includes('class="opening"')) return html; // the two public pages have no opening screen
          const sheets: string[] = [];
          const rest = html.replace(/[ \t]*<link rel="stylesheet"[^>]*>\n?/g, (tag) => { sheets.push(tag.trim()); return ''; });
          return rest.replace('</head>', `<link rel="stylesheet" href="/${file}">\n</head>`).replace('</body>', `${sheets.join('\n')}\n</body>`);
        },
      },
    },
  ];
}

export default defineConfig({
  plugins: [react(), openingFirst()],
  build: { assetsInlineLimit: 0, rollupOptions: { input: { main: 'index.html', chat: 'chat.html', book: 'book.html' } } },
  server: { proxy: { '/api': 'http://localhost:8080', '/public': 'http://localhost:8080', '/gateway': 'http://localhost:8080' } },
});
