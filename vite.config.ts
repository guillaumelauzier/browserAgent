import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { buildInfoDefine, currentBuildInfo, outDirFor, pkg, root } from './vite.shared.ts';
import { bundledNotices } from './scripts/sbom.mjs';

/**
 * Emits manifest.json with the package version, and a version_name naming the
 * commit it was built from (#144). The `e2e` mode adds host
 * permissions for the local fixture server, because optional permissions
 * cannot be granted without a user gesture in automated tests.
 */
function manifestPlugin(mode: string): Plugin {
  return {
    name: 'bia-manifest',
    generateBundle() {
      const manifest = JSON.parse(readFileSync(resolve(root, 'extension/manifest.json'), 'utf8')) as Record<string, unknown>;
      manifest.version = pkg.version;
      // #144: chrome://extensions shows version_name, so the owner can see which commit Chrome loaded.
      const b = currentBuildInfo();
      manifest.version_name = `${pkg.version} (${b.commit === 'unknown' ? 'unknown' : b.commit.slice(0, 12)}${b.dirty ? ', modified' : ''})`;
      // Optional: a "Chrome extension" OAuth client for chrome.identity.getAuthToken. Without it, the
      // user enters a web client ID in Settings and sign-in uses launchWebAuthFlow. Never a secret.
      const clientId = process.env.BIA_GOOGLE_CLIENT_ID;
      if (clientId) manifest.oauth2 = { client_id: clientId, scopes: ['https://www.googleapis.com/auth/spreadsheets'] };
      if (mode === 'e2e') {
        manifest.name = `${String(manifest.name)} (E2E)`;
        manifest.host_permissions = ['http://127.0.0.1/*', 'http://localhost/*'];
      }
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) });
    },
  };
}

/**
 * Emits THIRD_PARTY_NOTICES.txt with the license texts of the bundled
 * production dependencies (#52, #51): the minified bundle drops their license
 * comments, and MIT requires the notice in every copy. The build fails rather
 * than ship a package whose notices are incomplete.
 */
function noticesPlugin(): Plugin {
  return {
    name: 'bia-third-party-notices',
    generateBundle() {
      const { text, missing } = bundledNotices(root);
      if (missing.length) this.error(`third-party notices incomplete: no license id or text for ${missing.join(', ')}`);
      this.emitFile({ type: 'asset', fileName: 'THIRD_PARTY_NOTICES.txt', source: text });
    },
  };
}

/**
 * Copies the local OCR engine (#3) into the package under ocr/: the
 * Tesseract.js worker script, one WASM core (SIMD + LSTM; Chrome 116+ always
 * has WebAssembly SIMD) and the English language data (tessdata_best int,
 * from @tesseract.js-data/eng). Nothing is fetched at runtime: the offscreen
 * document points Tesseract.js at these files (src/vision/ocrRunner.ts). The
 * worker's sourceMappingURL comment is dropped (the store package has no maps).
 */
function ocrAssetsPlugin(): Plugin {
  const files: { from: string; to: string; strip?: boolean }[] = [
    { from: 'node_modules/tesseract.js/dist/worker.min.js', to: 'ocr/worker.min.js', strip: true },
    // License comments of the code bundled into worker.min.js (buffer, ieee754, regenerator-runtime, zlib.js).
    { from: 'node_modules/tesseract.js/dist/worker.min.js.LICENSE.txt', to: 'ocr/worker.min.js.LICENSE.txt' },
    { from: 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js', to: 'ocr/tesseract-core-simd-lstm.wasm.js', strip: true },
    { from: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', to: 'ocr/eng.traineddata.gz' },
  ];
  return {
    name: 'bia-ocr-assets',
    generateBundle() {
      for (const f of files) {
        const buf = readFileSync(resolve(root, f.from));
        const source = f.strip ? buf.toString('utf8').replace(/\n?\/\/[#@]\s*sourceMappingURL=\S*\s*$/, '\n') : buf;
        this.emitFile({ type: 'asset', fileName: f.to, source });
      }
    },
  };
}

export default defineConfig(({ mode }) => ({
  root: resolve(root, 'extension'),
  publicDir: resolve(root, 'extension/public'),
  base: '/',
  define: buildInfoDefine(),
  plugins: [react(), manifestPlugin(mode), noticesPlugin(), ocrAssetsPlugin()],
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
        offscreen: resolve(root, 'extension/offscreen/ocr.html'),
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
