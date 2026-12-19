/** Reproducible installation package: order-independent, byte-identical zip and checksums. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildEnv, buildPackage } from '../../scripts/package-extension.mjs';

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const FILES = [
  { path: 'manifest.json', bytes: enc('{"manifest_version":3,"version":"1.2.0"}') },
  { path: 'assets/b.js', bytes: enc('export const b = 2;\n') },
  { path: 'assets/a.js', bytes: enc('export const a = 1;\n') },
  { path: 'THIRD_PARTY_NOTICES.txt', bytes: enc('Synthetic notices.\n') },
];
const META = { name: 'synthetic-extension', version: '1.2.0' };

/** Reads local-file-header names, DOS time and date in archive order. */
function entries(zip: Buffer) {
  const out: { name: string; time: number; date: number }[] = [];
  let o = 0;
  while (zip.readUInt32LE(o) === 0x04034b50) {
    const size = zip.readUInt32LE(o + 18);
    const nameLen = zip.readUInt16LE(o + 26);
    const extraLen = zip.readUInt16LE(o + 28);
    out.push({ name: zip.toString('utf8', o + 30, o + 30 + nameLen), time: zip.readUInt16LE(o + 10), date: zip.readUInt16LE(o + 12) });
    o += 30 + nameLen + extraLen + size;
  }
  return out;
}

describe('buildPackage', () => {
  it('gives byte-identical output whatever the input order', () => {
    const a = buildPackage(FILES, META);
    const b = buildPackage([...FILES].reverse(), META);
    expect(Buffer.compare(a.zip, b.zip)).toBe(0);
    expect(a.sums.text).toBe(b.sums.text);
    expect(a.zipSha256).toBe(b.zipSha256);
    expect(a.zipSha256).toBe(sha(a.zip));
  });

  it('sorts entries by path and fixes every timestamp to 1980-01-01 00:00', () => {
    const e = entries(buildPackage(FILES, META).zip);
    expect(e.map((x) => x.name)).toEqual(['THIRD_PARTY_NOTICES.txt', 'assets/a.js', 'assets/b.js', 'manifest.json']);
    for (const x of e) expect([x.time, x.date]).toEqual([0, (1 << 5) | 1]);
  });

  it('writes sha256sum-compatible lines for the files and the zip', () => {
    const p = buildPackage(FILES, META);
    expect(p.zipName).toBe('synthetic-extension-1.2.0.zip');
    expect(p.zipSumLine).toBe(`${sha(p.zip)}  synthetic-extension-1.2.0.zip\n`);
    expect(p.sums.text.split('\n')[1]).toBe(`${sha(enc('export const a = 1;\n'))}  assets/a.js`);
    expect(p.sums.count).toBe(4);
  });

  it('changes the digest when any byte changes', () => {
    const changed = FILES.map((f) => (f.path === 'assets/a.js' ? { ...f, bytes: enc('export const a = 3;\n') } : f));
    expect(buildPackage(changed, META).sums.aggregate).not.toBe(buildPackage(FILES, META).sums.aggregate);
  });

  it('rejects duplicate or unsafe paths', () => {
    expect(() => buildPackage([...FILES, FILES[0]!], META)).toThrow(/duplicate/);
    expect(() => buildPackage([{ path: '../x.js', bytes: enc('') }], META)).toThrow(/unsafe/);
    expect(() => buildPackage([{ path: '/abs.js', bytes: enc('') }], META)).toThrow(/unsafe/);
  });
});

describe('buildEnv', () => {
  it('does not inject SOURCE_DATE_EPOCH, so a package build embeds what a plain build embeds', () => {
    expect(buildEnv({ PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
    expect(buildEnv({ PATH: '/usr/bin' })).not.toHaveProperty('SOURCE_DATE_EPOCH');
  });
  it('keeps a SOURCE_DATE_EPOCH the caller set', () => {
    expect(buildEnv({ SOURCE_DATE_EPOCH: '1700000000' })).toEqual({ SOURCE_DATE_EPOCH: '1700000000' });
  });
});
