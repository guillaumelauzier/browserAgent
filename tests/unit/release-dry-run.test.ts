/** Release dry run (#51): version sync, changelog evidence, deterministic digests and zip. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { certificationStatus, changelogEntry, checkVersions, checksumManifest, crc32, evaluateRelease, storeZip } from '../../scripts/release-dry-run.mjs';

const enc = (s: string) => new TextEncoder().encode(s);
const CHANGELOG = '# Changelog\n\n## [Unreleased]\n\n## [1.2.0] - 2027-01-15\n### Added\n- Synthetic feature.\n\n## [1.1.0] - not released\n### Fixed\n- Synthetic fix.\n\n## [1.0.0] - 2026-12-01\n';
const base = {
  packageVersion: '1.2.0',
  sourceManifestVersion: '0.0.0',
  distManifestVersion: '1.2.0',
  changelog: CHANGELOG,
  certification: '# Production release certification\n\nStatus: CERTIFIED. Evidence recorded.\n',
  license: true,
  packageProblems: [] as string[],
  notices: true,
};

describe('version synchronisation', () => {
  it('accepts the build-injected placeholder or an equal source version', () => {
    expect(checkVersions(base)).toEqual([]);
    expect(checkVersions({ ...base, sourceManifestVersion: '1.2.0' })).toEqual([]);
  });

  it('rejects drift, stale builds, missing builds and non-numeric versions', () => {
    expect(checkVersions({ ...base, sourceManifestVersion: '1.1.0' })[0]).toMatch(/must be the 0\.0\.0 placeholder/);
    expect(checkVersions({ ...base, distManifestVersion: '1.1.0' })[0]).toMatch(/stale build/);
    expect(checkVersions({ ...base, distManifestVersion: undefined })[0]).toMatch(/run npm run build/);
    expect(checkVersions({ ...base, packageVersion: '1.2.0-beta.1', distManifestVersion: '1.2.0-beta.1' })[0]).toMatch(/MAJOR\.MINOR\.PATCH/);
    expect(checkVersions({ ...base, packageVersion: '01.2.0', distManifestVersion: '01.2.0' })).toHaveLength(1);
  });
});

describe('changelog evidence', () => {
  it('finds dated, undated and missing entries', () => {
    expect(changelogEntry(CHANGELOG, '1.2.0')).toEqual({ present: true, date: '2027-01-15', hasUnreleased: true, hasContent: true });
    expect(changelogEntry(CHANGELOG, '1.1.0')).toEqual({ present: true, hasUnreleased: true, hasContent: true });
    expect(changelogEntry(CHANGELOG, '1.0.0')).toMatchObject({ present: true, hasContent: false });
    expect(changelogEntry(CHANGELOG, '1.2')).toMatchObject({ present: false });
    expect(changelogEntry(CHANGELOG, '9.9.9').present).toBe(false);
  });

  it('the repository changelog has an entry for the package version', () => {
    const root = resolve(import.meta.dirname, '../..');
    const version = (JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }).version;
    expect(changelogEntry(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'), version)).toMatchObject({ present: true, hasUnreleased: true, hasContent: true });
  });
});

describe('release evaluation', () => {
  it('blocks publication without approval even when all evidence is present', () => {
    expect(evaluateRelease(base)).toEqual({ problems: [], blockers: ['owner approval to publish is required and is never inferred by automation'] });
  });

  it('fails on missing evidence and blocks on uncertified or undated releases', () => {
    const r = evaluateRelease({ ...base, changelog: CHANGELOG.replace('## [1.2.0] - 2027-01-15', '## [1.3.0] - 2027-01-15'), license: false, packageProblems: ['package contains a.map: source map'] });
    expect(r.problems).toEqual(['CHANGELOG.md has no "## [1.2.0]" entry', 'LICENSE is missing', 'package contains a.map: source map']);
    expect(evaluateRelease({ ...base, changelog: undefined, certification: undefined }).problems).toEqual(['CHANGELOG.md is missing', 'docs/RELEASE-CERTIFICATION.md is missing']);
    const blocked = evaluateRelease({ ...base, packageVersion: '1.1.0', distManifestVersion: '1.1.0', certification: 'Status: NOT CERTIFIED. Pending.', notices: false });
    expect(blocked.problems).toEqual([]);
    expect(blocked.blockers).toEqual([
      'CHANGELOG.md entry for 1.1.0 has no release date',
      'release certification status is "NOT CERTIFIED", not CERTIFIED',
      'package has no THIRD_PARTY_NOTICES.txt (see docs/SUPPLY-CHAIN.md)',
      'owner approval to publish is required and is never inferred by automation',
    ]);
    expect(certificationStatus('# T\n\nStatus: **NOT CERTIFIED**. Baseline x.')).toBe('NOT CERTIFIED');
  });
});

describe('deterministic package digest and zip', () => {
  const files = [
    { path: 'manifest.json', bytes: enc('{"version":"1.2.0"}') },
    { path: 'background.js', bytes: enc('console.log("synthetic")') },
    { path: 'icons/icon-16.png', bytes: new Uint8Array([137, 80, 78, 71, 0, 1, 2]) },
  ];

  it('produces a sorted sha256sum manifest whose aggregate ignores input order', () => {
    const a = checksumManifest(files);
    expect(a.text.split('\n').filter(Boolean).map((l) => l.split('  ')[1])).toEqual(['background.js', 'icons/icon-16.png', 'manifest.json']);
    expect(a.text.split('\n')[0]).toBe(`${createHash('sha256').update('console.log("synthetic")').digest('hex')}  background.js`);
    expect(checksumManifest([...files].reverse()).aggregate).toBe(a.aggregate);
    expect(checksumManifest([...files.slice(1), { path: 'background.js', bytes: enc('changed') }]).aggregate).not.toBe(a.aggregate);
  });

  it('computes standard CRC-32', () => {
    expect(crc32(enc('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('writes a byte-identical store-only zip with a valid structure', () => {
    const z = storeZip(files);
    expect(Buffer.compare(z, storeZip([...files].reverse()))).toBe(0);
    expect(z.readUInt32LE(0)).toBe(0x04034b50);
    expect(z.readUInt16LE(8)).toBe(0); // stored
    expect(z.readUInt16LE(12)).toBe(0x21); // 1980-01-01
    expect(z.subarray(30, 30 + 'background.js'.length).toString()).toBe('background.js');
    const end = z.length - 22;
    expect(z.readUInt32LE(end)).toBe(0x06054b50);
    expect(z.readUInt16LE(end + 10)).toBe(3);
    const cdOffset = z.readUInt32LE(end + 16);
    expect(z.readUInt32LE(cdOffset)).toBe(0x02014b50);
    expect(z.readUInt32LE(cdOffset + 16)).toBe(crc32(files[1]!.bytes));
  });
});
