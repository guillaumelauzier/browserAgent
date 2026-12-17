import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { outDirFor, pkg, root } from './vite.shared.ts';

/**
 * Emits manifest.json with the package version. The `e2e` mode adds host
 * permissions for the local fixture server, because optional permissions
 * cannot be granted without a user gesture in automated tests.
 */
function manifestPlugin(mode: string): Plugin {
  return {
    name: 'bia-manifest',
    generateBundle() {
      const manifest = JSON.parse(readFileSync(resolve(root, 'extension/manifest.json'), 'utf8')) as Record<string, unknown>;
      manifest.version = pkg.version;
      if (mode === 'e2e') {
        manifest.name = `${String(manifest.name)} (E2E)`;
        manifest.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*'];
      }
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) });
    },
  };
}

export default defineConfig(({ mode }) => ({
  root: resolve(root, 'extension'),
  publicDir: resolve(root, 'extension/public'),
  base: '/',
  plugins: [react(), manifestPlugin(mode)],
  resolve: { alias: { '@': resolve(root, 'src') } },
  build: {
    outDir: outDirFor(mode),
    emptyOutDir: true,
    target: 'chrome116',
    sourcemap: mode !== 'production',
    // The modulepreload polyfill touches `document`, which does not exist in the service worker.
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        sidepanel: resolve(root, 'extension/sidepanel/index.html'),
        background: resolve(root, 'extension/background/index.ts'),
      },
      output: {
        entryFileNames: (chunk) => (chunk.name === 'background' ? 'background.js' : 'assets/[name]-[hash].js'),
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
}));
