import { describe, expect, it } from 'vitest';
import { redactObservation } from '../../src/qa/findings/redact';
import type { PageCapture, RuntimeSample } from '../../src/qa/runtime/contract';
import { needsAnotherLoad, pictureObservation } from '../../src/qa/runtime/pictureTime';
import { parseSmokeSettings } from '../../src/capabilities/quickSmoke';
import { RUN, sampleOf } from '../fixtures/qa-runtime/capture';

const at = 'https://shop.example.test/';
type Shot = { file?: string; ms?: number; cached?: boolean; width?: number; waitedMs?: number };
const load = (shots: Shot[], over: Partial<PageCapture> = {}): RuntimeSample => sampleOf({
  resources: shots.filter((s) => s.ms !== undefined).map(({ file = 'hero.jpg', ms, cached = false }) => ({ url: at + file, initiator: 'img', at: 10, duration: ms!, status: 200, cached })),
  images: shots.map(({ file = 'hero.jpg', width = 640, waitedMs }) => ({ url: at + file, complete: waitedMs === undefined, width: waitedMs === undefined ? width : 0, ...(waitedMs !== undefined && { waitedMs }) })),
  ...over,
});
const LIMIT = 1_000;
const judge = (...loads: RuntimeSample[]) => {
  const o = pictureObservation(loads, LIMIT, RUN);
  return o && [o.attempts, o.failures];
};
const again = (...loads: RuntimeSample[]) => needsAnotherLoad(loads, LIMIT);
const [SLOW, QUICK, STORED] = [load([{ ms: 1_500 }]), load([{ ms: 80 }]), load([{ ms: 1, cached: true }])];

describe('time of pictures', () => {
  it('one quick load is enough; the limit itself is allowed', () => {
    expect([again(QUICK), judge(QUICK)]).toEqual([false, [1, 0]]);
    expect(judge(load([{ ms: LIMIT }]))).toEqual([1, 0]);
  });

  it('one slow load is no finding, two are', () => {
    expect([again(SLOW), judge(SLOW)]).toEqual([true, [0, 0]]);
    expect([again(SLOW, SLOW), judge(SLOW, SLOW)]).toEqual([false, [1, 1]]);
    expect([again(SLOW, QUICK), judge(SLOW, QUICK)]).toEqual([true, [0, 0]]);
    expect(judge(SLOW, QUICK, SLOW)).toEqual([1, 1]);
    expect(judge(SLOW, QUICK, QUICK)).toEqual([1, 0]);
    expect(again(SLOW, QUICK, SLOW)).toBe(false);
  });

  it('a stored picture is not a quick one', () => {
    expect([again(STORED), judge(STORED)]).toEqual([true, [0, 0]]);
    expect(judge(STORED, QUICK)).toEqual([1, 0]);
    expect(judge(STORED, SLOW, SLOW)).toEqual([1, 1]);
    // Reloading did not help, so it is not tried a third time.
    expect(again(STORED, STORED)).toBe(false);
  });

  it('names the picture and its times, without address or identifiers', () => {
    const slow = load([{ file: 'art/8412345/hero.jpg?token=synthetic', ms: 1_504 }, { file: 'logo.png', ms: 20 }]);
    const o = pictureObservation([slow, slow], LIMIT, RUN)!;
    expect(o).toMatchObject({ rule: 'image-in-time', basis: 'observed', expected: 'Every picture arrives within 1 s, the limit set by the owner' });
    expect(o.actual).toContain('(1.5 s, 1.5 s)');
    expect(o.actual).not.toMatch(/token|8412345|logo|shop\.example/);
    expect(redactObservation(o).ok).toBe(true);
  });

  it('one that never came counts by the time it was waited for', () => {
    const gone = load([{ waitedMs: 3_000 }]);
    expect(judge(gone, gone)).toEqual([1, 1]);
    expect(pictureObservation([gone, gone], LIMIT, RUN)!.actual).toContain('not there after 3 s');
    expect(judge(load([{ waitedMs: 900 }]))).toEqual([0, 0]);
  });

  it('leaves out visit counters, broken pictures, and a page without pictures', () => {
    expect(judge(load([{ ms: 5_000, width: 1 }]))).toBeUndefined();
    expect(judge(load([{ ms: 5_000, width: 0 }]))).toBeUndefined();
    expect(judge(load([]))).toBeUndefined();
  });

  it('says nothing about a page in the background', () => {
    const hidden = load([{ ms: 1_500 }], { hidden: true });
    expect([again(hidden), judge(hidden, hidden)]).toEqual([false, [0, 0]]);
  });

  it('has no default limit, and refuses one it could not measure', () => {
    expect(parseSmokeSettings({})).toEqual({ ok: true, settings: { watchSeconds: 3 } });
    expect(parseSmokeSettings({ pictureSeconds: 1.5 })).toEqual({ ok: true, settings: { watchSeconds: 3, pictureSeconds: 1.5 } });
    for (const bad of [{ pictureSeconds: 0 }, { pictureSeconds: NaN }, { pictureSeconds: '1' }, { pictureSeconds: 4 }, { pictureSeconds: 1, background: true }]) expect(parseSmokeSettings(bad).ok).toBe(false);
  });
});
