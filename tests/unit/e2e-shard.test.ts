import { describe, expect, it } from 'vitest';
import { shardFiles, shards, specFiles } from '../../scripts/e2e-shard.mjs';

const spec = (name: string) => `tests/e2e/${name}.spec.ts`;

describe('e2e-shard (#414)', () => {
  it('puts every file in exactly one shard, whatever the number of shards or the order of the listing', () => {
    const files = specFiles();
    expect(files).toContain(spec('qa-visual'));
    for (const n of [1, 2, 3, 4, 5, 9, files.length]) {
      const split = shards(files, n);
      expect(split).toHaveLength(n);
      expect(split.flat().sort()).toEqual([...files].sort());
      expect(split.every((s: string[]) => s.length > 0)).toBe(true);
      expect(shards([...files].reverse(), n)).toEqual(split);
    }
  });

  it('separates the slow files, and still runs a file without a known duration', () => {
    const split = shards([spec('brand-new'), spec('qa-visual'), spec('research-pool-wave'), spec('another')], 2);
    expect(split).toEqual([[spec('qa-visual')], [spec('another'), spec('brand-new'), spec('research-pool-wave')]]);
  });

  it('refuses a bad shard number and an empty shard, which would run the whole suite', () => {
    for (const bad of [undefined, '', '0/4', '5/4', '1', '1/0', '1/4x', 'a/b', '-1/4']) expect(() => shardFiles(bad), String(bad)).toThrow('usage');
    expect(() => shardFiles('1/3', [spec('a'), spec('b')])).toThrow('3 shards for 2 files');
  });
});
