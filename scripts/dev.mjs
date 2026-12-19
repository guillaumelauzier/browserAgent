#!/usr/bin/env node
// Development build with watch (#144). Builds BOTH bundles into dist/: the
// extension (side panel, background, offscreen) and the content script, so a
// dev build never lacks content.js. The first main build empties dist/; the
// watchers then rebuild without emptying it, so neither erases the other.
//
// Usage: npm run dev   (then reload the extension on chrome://extensions after a rebuild)
import { resolve } from 'node:path';
import { build } from 'vite';

const root = resolve(import.meta.dirname, '..');
const mode = 'development';
const main = resolve(root, 'vite.config.ts');
const content = resolve(root, 'vite.content.config.ts');

await build({ configFile: main, mode, logLevel: 'warn' });
await build({ configFile: content, mode, logLevel: 'warn' });
console.log('dev: initial build done (dist/ has the extension and content.js); watching for changes…');
await Promise.all([
  build({ configFile: main, mode, build: { watch: {}, emptyOutDir: false } }),
  build({ configFile: content, mode, build: { watch: {} } }),
]);
