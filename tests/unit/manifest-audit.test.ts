/** Chrome Web Store readiness audit (#60): permission justifications and package contents. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditManifest, cspProblems, declared, inspectPackage } from '../../scripts/manifest-audit.mjs';

const root = resolve(import.meta.dirname, '../..');
const read = (f: string) => {
  try {
    return readFileSync(resolve(root, f), 'utf8');
  } catch {
    return undefined;
  }
};
const manifest = JSON.parse(read('extension/manifest.json')!) as Record<string, unknown>;
const table = JSON.parse(read('scripts/manifest-permissions.json')!);
const doc = read('docs/CHROME-WEB-STORE.md')!;

describe('manifest permission justification', () => {
  it('justifies every permission of the current manifest with live source evidence', () => {
    expect(auditManifest(manifest, table, read, doc)).toEqual([]);
  });

  it('fails when the manifest gains an unjustified permission, host permission or content script', () => {
    const grown = {
      ...manifest,
      permissions: [...(manifest.permissions as string[]), 'cookies'],
      host_permissions: ['https://*.example.com/*'],
      content_scripts: [{ matches: ['https://example.com/*'], js: ['content.js'] }],
    };
    const problems = auditManifest(grown, table, read, doc);
    expect(problems).toEqual([
      'permissions: "cookies" is declared in the manifest but has no justification in scripts/manifest-permissions.json',
      'host_permissions: "https://*.example.com/*" is declared in the manifest but has no justification in scripts/manifest-permissions.json',
      'content_scripts: "https://example.com/*" is declared in the manifest but has no justification in scripts/manifest-permissions.json',
    ]);
  });

  it('fails on stale entries, missing evidence, undocumented entries and a weakened CSP', () => {
    const t = structuredClone(table);
    t.permissions.bookmarks = { feature: 'Synthetic stale entry for the test.', evidence: [{ file: 'src/none.ts', pattern: 'x' }] };
    t.permissions.alarms.evidence = [{ file: 'extension/background/index.ts', pattern: 'chrome.alarms.neverCalled' }];
    const m = { ...manifest, permissions: [...(manifest.permissions as string[]), 'bookmarks'], content_security_policy: { extension_pages: "script-src 'self' 'unsafe-eval'" } };
    const problems = auditManifest(m, t, read, doc.replaceAll('`alarms`', 'alarms'));
    expect(problems).toContain('permissions: "alarms" evidence "chrome.alarms.neverCalled" not found in extension/background/index.ts');
    expect(problems).toContain('permissions: "alarms" is not named (in backticks) in docs/CHROME-WEB-STORE.md');
    expect(problems).toContain('permissions: "bookmarks" evidence file src/none.ts does not exist');
    expect(problems).toContain('permissions: "bookmarks" is not named (in backticks) in docs/CHROME-WEB-STORE.md');
    expect(problems).toContain('content_security_policy.extension_pages must not allow unsafe-eval, unsafe-inline or remote script hosts');
    const removed = auditManifest({ ...manifest, permissions: (manifest.permissions as string[]).filter((p) => p !== 'tabs') }, table, read, doc);
    expect(removed).toEqual(['permissions: "tabs" is justified but no longer declared; remove the stale entry']);
  });

  it("allows exactly 'self' and 'wasm-unsafe-eval' in script-src (local OCR WebAssembly, #3)", () => {
    expect(cspProblems("script-src 'self' 'wasm-unsafe-eval'; object-src 'self'")).toEqual([]);
    expect(cspProblems("script-src 'self'; object-src 'self'")).toEqual([]);
    for (const bad of ["'unsafe-eval'", "'unsafe-inline'", "'unsafe-hashes'", 'https://cdn.example.test', 'data:', 'blob:', '*', "'sha256-AAAA'"]) {
      expect(cspProblems(`script-src 'self' 'wasm-unsafe-eval' ${bad}; object-src 'self'`).length, bad).toBeGreaterThan(0);
    }
    expect(cspProblems("object-src 'self'")).toContain("content_security_policy.extension_pages must set script-src 'self'");
    expect(cspProblems("script-src 'wasm-unsafe-eval'")).toContain("content_security_policy.extension_pages script-src must include 'self'");
    expect(manifest.content_security_policy).toEqual({ extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" });
  });

  it('keys content scripts by their sorted match patterns', () => {
    expect(declared({ content_scripts: [{ matches: ['https://b.example/*', 'https://a.example/*'] }] }).content_scripts).toEqual(['https://a.example/*,https://b.example/*']);
  });
});

describe('package inspection (synthetic package)', () => {
  const packaged = { ...manifest, version: '1.2.3' };
  const ok = ['assets/sidepanel-abc.js', 'assets/sidepanel-abc.css', 'background.js', 'content.js', 'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png', 'manifest.json', 'sidepanel/index.html'];

  it('passes a clean production package', () => {
    expect(inspectPackage(ok, packaged, manifest, () => 'console.log(1)')).toEqual([]);
  });

  it('rejects source maps, env files, tests, sources, keys and E2E manifests', () => {
    const files = [...ok, 'assets/sidepanel-abc.js.map', '.env.local', 'tests/unit/a.test.ts', 'src/x.ts', 'key.pem', 'assets/.DS_Store'];
    const e2e = { ...packaged, name: 'Browser Intelligence Agent (E2E)', host_permissions: ['http://127.0.0.1/*'] };
    const problems = inspectPackage(files, e2e, manifest, (f) => (f === 'content.js' ? '//# sourceMappingURL=data:application/json;base64,AAAA' : ''));
    expect(problems).toEqual([
      'package file content.js references a source map',
      'package contains assets/sidepanel-abc.js.map: source map (production packages ship without source maps)',
      'package contains .env.local: environment file',
      'package contains tests/unit/a.test.ts: test directory',
      'package contains src/x.ts: TypeScript source',
      'package contains key.pem: key or signed package',
      'package contains assets/.DS_Store: OS metadata',
      'packaged manifest host_permissions ["http://127.0.0.1/*"] differs from extension/manifest.json [] (an e2e or modified build?)',
      'packaged manifest is an E2E build',
    ]);
  });

  it('requires a manifest and every file it references', () => {
    expect(inspectPackage(['background.js'], undefined, manifest)).toEqual(['package has no manifest.json']);
    expect(inspectPackage(ok.filter((f) => f !== 'background.js' && f !== 'icons/icon-48.png'), packaged, manifest)).toEqual(['manifest references background.js, which is not in the package', 'manifest references icons/icon-48.png, which is not in the package']);
  });
});
