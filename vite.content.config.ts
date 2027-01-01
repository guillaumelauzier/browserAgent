import { resolve } from 'node:path';
import { build, defineConfig, type Plugin } from 'vite';
import { buildInfoDefine, outDirFor, root } from './vite.shared.ts';

const alias = { '@': resolve(root, 'src') };

/**
 * Page scripts injected only when their feature runs, so ordinary pages do not load them. A self-contained IIFE
 * build takes one entry, so each is built on its own and added to this build's output.
 */
function onDemandScripts(entries: Record<string, string>, sourcemap: false | 'inline'): Plugin {
  return {
    name: 'bia-on-demand-scripts',
    async generateBundle() {
      for (const [fileName, entry] of Object.entries(entries)) {
        this.addWatchFile(resolve(root, entry));
        const out = await build({
          root, configFile: false, publicDir: false, logLevel: 'warn', resolve: { alias },
          build: { write: false, target: 'chrome116', sourcemap, copyPublicDir: false, rollupOptions: { input: resolve(root, entry), output: { format: 'iife', entryFileNames: fileName } } },
        });
        const chunk = (Array.isArray(out) ? out : [out]).flatMap((o) => ('output' in o ? o.output : [])).find((o) => o.type === 'chunk');
        if (!chunk) this.error(`${entry} produced no script`);
        this.emitFile({ type: 'asset', fileName, source: chunk.code });
      }
    },
  };
}

/** Content scripts cannot use ES module imports: build a single self-contained IIFE. */
export default defineConfig(({ mode }) => ({
  root,
  publicDir: false,
  // The content script answers a ping with this build (#144).
  define: buildInfoDefine(),
  plugins: [onDemandScripts({ 'qa-a11y.js': 'extension/content/qaA11y.ts', 'qa-content.js': 'extension/content/qaContent.ts' }, mode !== 'production' ? 'inline' : false)],
  resolve: { alias },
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
