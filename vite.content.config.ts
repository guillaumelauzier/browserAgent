import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { buildDefine, outDirFor, root } from './vite.shared.ts';

/** Content scripts cannot use ES module imports: build a single self-contained IIFE. */
export default defineConfig(({ mode }) => ({
  root,
  publicDir: false,
  define: buildDefine,
  resolve: { alias: { '@': resolve(root, 'src') } },
  build: {
    outDir: outDirFor(mode),
    emptyOutDir: false,
    target: 'chrome116',
    sourcemap: mode !== 'production' ? 'inline' : false,
    copyPublicDir: false,
    rollupOptions: {
      input: resolve(root, 'extension/content/index.ts'),
      output: { format: 'iife', entryFileNames: 'content.js', inlineDynamicImports: true },
    },
  },
}));
