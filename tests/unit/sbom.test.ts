/** Lockfile-derived dependency inventory and supply-chain gate (#52), on a synthetic lockfile. */
import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledNotices, checkComponents, embeddedNotices, EMBEDDED_NOTICES_REQUIRED, classifyLicense, inventory, nameFromPath, packageLicense, purl, summarize, thirdPartyNotices, toCycloneDX } from '../../scripts/sbom.mjs';

const SRI = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
const reg = (n: string, v: string) => `https://registry.npmjs.org/${n}/-/${n.split('/').pop()}-${v}.tgz`;
const lock = {
  lockfileVersion: 3,
  packages: {
    '': { name: 'example-app', version: '1.0.0', dependencies: { 'lib-a': '^1.0.0' }, devDependencies: { '@scope/tool': '^2.0.0' } },
    'node_modules/lib-a': { version: '1.2.0', resolved: reg('lib-a', '1.2.0'), integrity: SRI, license: 'MIT' },
    'node_modules/lib-b': { version: '0.1.0', resolved: reg('lib-b', '0.1.0'), integrity: SRI, license: '(MIT OR GPL-3.0-only)' },
    'node_modules/@scope/tool': { version: '2.0.0', resolved: reg('@scope/tool', '2.0.0'), integrity: SRI, dev: true, license: 'Apache-2.0' },
    'node_modules/@scope/tool/node_modules/lib-a': { version: '0.9.0', resolved: reg('lib-a', '0.9.0'), integrity: SRI, dev: true, license: 'ISC' },
    'node_modules/native-win32': { version: '2.0.0', resolved: reg('native-win32', '2.0.0'), integrity: SRI, dev: true, optional: true, license: 'MPL-2.0' },
    'node_modules/local-link': { resolved: 'packages/local', link: true },
  },
};
type Installed = { version?: string; license?: unknown };
const installed: Record<string, Installed> = {
  'node_modules/lib-a': { version: '1.2.0', license: 'MIT' },
  'node_modules/lib-b': { version: '0.1.0' },
  'node_modules/@scope/tool': { version: '2.0.0', license: { type: 'Apache-2.0' } },
  'node_modules/@scope/tool/node_modules/lib-a': { version: '0.9.0', license: 'ISC' },
};
const read = (p: string) => installed[p];

describe('license classification', () => {
  it('classifies SPDX identifiers and expressions', () => {
    expect(classifyLicense('MIT')).toBe('permissive');
    expect(classifyLicense('BlueOak-1.0.0')).toBe('permissive');
    expect(classifyLicense('MPL-2.0')).toBe('weak-copyleft');
    expect(classifyLicense('GPL-3.0-only')).toBe('strong-copyleft');
    expect(classifyLicense('(MIT OR GPL-3.0-only)')).toBe('permissive');
    expect(classifyLicense('MIT AND GPL-2.0-or-later')).toBe('strong-copyleft');
    expect(classifyLicense('Apache-2.0 WITH LLVM-exception')).toBe('permissive');
    expect(classifyLicense('SEE LICENSE IN LICENSE.txt')).toBe('unknown');
    expect(classifyLicense('')).toBe('unknown');
  });

  it('reads package.json license fields in their historical shapes', () => {
    expect(packageLicense({ license: 'MIT' })).toBe('MIT');
    expect(packageLicense({ license: { type: 'BSD-3-Clause' } })).toBe('BSD-3-Clause');
    expect(packageLicense({ licenses: [{ type: 'MIT' }, { type: 'Apache-2.0' }] })).toBe('MIT OR Apache-2.0');
    expect(packageLicense(undefined)).toBe('');
  });
});

describe('inventory', () => {
  const inv = inventory(lock, read);

  it('lists every non-link package with scope, directness and provenance', () => {
    expect(nameFromPath('node_modules/a/node_modules/@s/b')).toBe('@s/b');
    expect(inv.map((c) => `${c.name}@${c.version} ${c.scope} ${c.direct ? 'direct' : 'transitive'}${c.optional ? ' optional' : ''}`)).toEqual([
      '@scope/tool@2.0.0 dev direct',
      'lib-a@0.9.0 dev transitive',
      'lib-a@1.2.0 prod direct',
      'lib-b@0.1.0 prod transitive',
      'native-win32@2.0.0 dev transitive optional',
    ]);
    expect(inv.find((c) => c.name === '@scope/tool')).toMatchObject({ license: 'Apache-2.0', licenseSource: 'installed', installed: true });
    expect(inv.find((c) => c.name === 'lib-b')).toMatchObject({ license: '(MIT OR GPL-3.0-only)', licenseSource: 'lockfile', licenseClass: 'permissive' });
    expect(() => inventory({ lockfileVersion: 1 } as never)).toThrow(/lockfileVersion/);
  });

  it('passes the gate when install matches and optional platform packages are absent', () => {
    expect(checkComponents(inv, { installedTree: true })).toEqual([]);
    const s = summarize(inv);
    expect(s).toMatchObject({ total: 5, prod: 2, dev: 3, direct: 2, optional: 1, installed: 4 });
    expect(s.byClass).toEqual({ permissive: 4, 'weak-copyleft': 1, 'strong-copyleft': 0, unknown: 0 });
    expect(s.review).toEqual(['native-win32@2.0.0 MPL-2.0 dev optional not-installed']);
  });

  it('fails on drift, missing install, unknown or strong copyleft license and missing provenance', () => {
    const bad = inventory(
      {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/drift': { version: '1.0.0', resolved: reg('drift', '1.0.0'), integrity: SRI, license: 'MIT' },
          'node_modules/absent': { version: '1.0.0', resolved: reg('absent', '1.0.0'), integrity: SRI, license: 'MIT' },
          'node_modules/nolicense': { version: '1.0.0', resolved: reg('nolicense', '1.0.0'), integrity: SRI },
          'node_modules/gpl': { version: '1.0.0', resolved: reg('gpl', '1.0.0'), integrity: SRI, license: 'AGPL-3.0-only' },
          'node_modules/git': { version: '1.0.0', resolved: 'git+ssh://git@example.com/x.git', license: 'MIT' },
        },
      },
      (p) => ({ 'node_modules/drift': { version: '1.0.1' }, 'node_modules/nolicense': { version: '1.0.0' }, 'node_modules/gpl': { version: '1.0.0' }, 'node_modules/git': { version: '1.0.0' } })[p],
    );
    const problems = checkComponents(bad, { installedTree: true }).join('\n');
    expect(problems).toMatch(/drift@1\.0\.0.*installed version 1\.0\.1 differs/);
    expect(problems).toMatch(/absent@1\.0\.0.*not installed/);
    expect(problems).toMatch(/nolicense@1\.0\.0.*unknown license/);
    expect(problems).toMatch(/gpl@1\.0\.0.*strong copyleft/);
    expect(problems).toMatch(/git@1\.0\.0.*not resolved from/);
    expect(problems).toMatch(/git@1\.0\.0.*missing sha512 integrity/);
    expect(checkComponents([], { installedTree: false })).toEqual(['node_modules is not installed: run npm ci before the check']);
  });
});

describe('CycloneDX output', () => {
  it('is deterministic and carries purl, license, hash and source', () => {
    const inv = inventory(lock, read);
    const meta = { name: 'example-app', version: '1.0.0', license: 'Apache-2.0', lockText: JSON.stringify(lock) };
    const a = toCycloneDX(inv, meta);
    expect(JSON.stringify(a)).toBe(JSON.stringify(toCycloneDX(inventory(lock, read), meta)));
    expect(a).toMatchObject({ bomFormat: 'CycloneDX', specVersion: '1.5' });
    expect(a.serialNumber).toMatch(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    const tool = a.components.find((c) => c.name === '@scope/tool')!;
    expect(tool.purl).toBe(purl('@scope/tool', '2.0.0'));
    expect(tool.purl).toBe('pkg:npm/%40scope/tool@2.0.0');
    expect(tool.licenses).toEqual([{ license: { id: 'Apache-2.0' } }]);
    expect(tool.hashes[0]).toEqual({ alg: 'SHA-512', content: '01'.repeat(64) });
    expect(a.components.find((c) => c.name === 'lib-b')!.licenses).toEqual([{ expression: '(MIT OR GPL-3.0-only)' }]);
    expect(a.components.find((c) => c.name === 'native-win32')!.scope).toBe('optional');
  });
});

describe('third-party notices', () => {
  it('includes only bundled (prod) packages and their license text', () => {
    const text = thirdPartyNotices(inventory(lock, read), (p) => (p === 'node_modules/lib-a' ? 'MIT License\nCopyright (c) Example Authors' : undefined));
    expect(text).toContain('lib-a@1.2.0 (MIT)');
    expect(text).toContain('Copyright (c) Example Authors');
    expect(text).toContain('lib-b@0.1.0');
    expect(text).toMatch(/License text not found in node_modules\/lib-b/);
    expect(text).not.toContain('@scope/tool');
  });
});

describe('bundled notices (build-time THIRD_PARTY_NOTICES.txt)', () => {
  /** A synthetic project on disk: lockfile plus an installed tree with the given license files. */
  function project(licenseFiles: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'bia-notices-'));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
    for (const [path, meta] of Object.entries(installed)) {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, 'package.json'), JSON.stringify(meta));
    }
    for (const [path, text] of Object.entries(licenseFiles)) writeFileSync(join(root, path, 'LICENSE'), text);
    return root;
  }

  it('includes every production package with its license text and reports none missing', () => {
    const root = project({ 'node_modules/lib-a': 'MIT License\nCopyright (c) Example Authors', 'node_modules/lib-b': 'MIT License\nCopyright (c) Other Authors' });
    try {
      const n = bundledNotices(root);
      expect(n.packages).toEqual(['lib-a@1.2.0', 'lib-b@0.1.0']);
      expect(n.missing).toEqual([]);
      expect(n.text).toContain('Copyright (c) Example Authors');
      expect(n.text).toContain('Copyright (c) Other Authors');
      expect(n.text).not.toContain('@scope/tool');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports a production package without license text as missing, so the build can refuse it', () => {
    const root = project({ 'node_modules/lib-a': 'MIT License' });
    try {
      expect(bundledNotices(root).missing).toEqual(['lib-b@0.1.0']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts LICENSE-MIT style files, and a reviewed text for the exact name@version of a package that ships none (#3)', () => {
    const root = project({});
    try {
      writeFileSync(join(root, 'node_modules/lib-a/LICENSE-MIT'), 'MIT License\nCopyright (c) Example Authors');
      // lib-b ships no license file: a reviewed text for another version does not count.
      mkdirSync(join(root, 'scripts/license-texts'), { recursive: true });
      writeFileSync(join(root, 'scripts/license-texts/lib-b@0.0.9.txt'), 'Old review');
      expect(bundledNotices(root).missing).toEqual(['lib-b@0.1.0']);
      writeFileSync(join(root, 'scripts/license-texts/lib-b@0.1.0.txt'), 'MIT License\nCopyright (c) Reviewed Example');
      const n = bundledNotices(root);
      expect(n.missing).toEqual([]);
      expect(n.text).toContain('Copyright (c) Reviewed Example');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the real lockfile yields notices for the bundled packages with nothing missing', () => {
    const n = bundledNotices(join(import.meta.dirname, '..', '..'));
    expect(n.missing).toEqual([]);
    expect(n.packages.map((p) => p.replace(/@[^@]+$/, ''))).toEqual(expect.arrayContaining(['react', 'react-dom', 'tesseract.js', 'tesseract.js-core', '@tesseract.js-data/eng']));
    // The bundled English model's upstream license (tessdata_best, Apache-2.0) is in the notices.
    expect(n.text).toContain('tesseract-ocr/tessdata_best');
    expect(JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')).dependencies).toBeDefined();
  });
});

describe('notices of components compiled into a bundled WASM core (#3)', () => {
  /** A synthetic project bundling a package that must list its embedded components. */
  function wasmProject(): string {
    const root = mkdtempSync(join(tmpdir(), 'bia-embedded-'));
    const name = EMBEDDED_NOTICES_REQUIRED[0]!;
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'example-app', version: '1.0.0', dependencies: { [name]: '9.9.9' } }, [`node_modules/${name}`]: { version: '9.9.9', resolved: reg(name, '9.9.9'), integrity: SRI, license: 'Apache-2.0' } } }));
    mkdirSync(join(root, 'node_modules', name), { recursive: true });
    writeFileSync(join(root, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '9.9.9', license: 'Apache-2.0' }));
    writeFileSync(join(root, 'node_modules', name, 'LICENSE'), 'Apache License 2.0 (synthetic)');
    return root;
  }
  const listDir = (root: string) => join(root, 'scripts/license-texts/embedded', `${EMBEDDED_NOTICES_REQUIRED[0]}@9.9.9`);

  it('fails while the bundled core has no reviewed list of embedded components, or a listed text is missing', () => {
    const root = wasmProject();
    try {
      expect(bundledNotices(root).missing).toEqual([expect.stringMatching(/embedded components \(no reviewed list/)]);
      mkdirSync(listDir(root), { recursive: true });
      writeFileSync(join(listDir(root), 'components.json'), JSON.stringify({ components: [{ name: 'Example zlib', version: '1.0', license: 'Zlib', source: 'example.test', file: 'zlib.txt' }, { name: 'Example png', version: '1.0', license: 'libpng-2.0', source: 'example.test', file: 'png.txt' }] }));
      writeFileSync(join(listDir(root), 'zlib.txt'), 'Synthetic zlib notice');
      expect(bundledNotices(root).missing).toEqual([expect.stringMatching(/Example png: license text png\.txt missing/)]);
      writeFileSync(join(listDir(root), 'png.txt'), 'Synthetic png notice');
      const n = bundledNotices(root);
      expect(n.missing).toEqual([]);
      expect(n.text).toContain('Components compiled into');
      expect(n.text).toContain('Synthetic png notice');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the real tesseract.js-core lists every library its WASM build links, each with its license text in the notices', () => {
    const root = join(import.meta.dirname, '..', '..');
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')) as { packages: Record<string, { version?: string }> };
    const version = lock.packages['node_modules/tesseract.js-core']!.version!;
    const e = embeddedNotices(root, 'tesseract.js-core', version);
    expect(e.problems).toEqual([]);
    // From tesseract.js-core's .gitmodules / build.sh at its release tag, plus the Emscripten runtime and system libraries.
    for (const lib of ['Tesseract OCR', 'Leptonica', 'libpng', 'zlib', 'libjpeg', 'libtiff', 'libwebp', 'giflib', 'OpenLibm', 'Emscripten runtime', 'musl libc', 'libc++', 'libc++abi', 'compiler-rt']) {
      expect(e.components.some((c) => c.startsWith(lib)), lib).toBe(true);
    }
    const n = bundledNotices(root);
    expect(n.missing).toEqual([]);
    for (const needle of [`Components compiled into tesseract.js-core@${version}`, 'Leptonica', 'Independent JPEG Group', 'Sam Leffler', 'Jean-loup Gailly', 'Eric S. Raymond', 'LLVM Exceptions']) expect(n.text).toContain(needle);
  });
});

