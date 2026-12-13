import { build } from 'esbuild';
import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('.', import.meta.url));
await build({
  absWorkingDir: web,
  entryPoints: ['src/app.jsx'],
  outfile: '../internal/static/dist/assets/app.js',
  bundle: true,
  minify: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  target: ['es2022', 'safari16'],
  legalComments: 'eof',
});
await copyFile(new URL('index.html', import.meta.url), new URL('../internal/static/dist/index.html', import.meta.url));
await copyFile(new URL('node_modules/lucide-preact/LICENSE', import.meta.url), new URL('../internal/static/dist/assets/lucide-license.txt', import.meta.url));
