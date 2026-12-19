import { describe, expect, it } from 'vitest';
import { LookStore } from '../../src/vision/LookStore';
import type { PageLook } from '../../src/vision/PageVisualizer';

const look = (url: string): PageLook => ({
  image: `data:image/jpeg;base64,${url}`,
  width: 10,
  height: 10,
  url,
  refs: ['e1', 'e2'],
  maskedFields: 0,
  maskedFrames: 1,
  masks: [],
  view: { documentId: 'd', width: 10, height: 10, scrollX: 0, scrollY: 0 },
  capturedAt: 1,
});

describe('LookStore', () => {
  it('keeps the last screenshot per task for the most recent tasks only', () => {
    const s = new LookStore(2, () => 42);
    s.record('a', look('https://a.test/1'));
    s.record('a', look('https://a.test/2'));
    expect(s.get('a')).toEqual({ taskId: 'a', image: 'data:image/jpeg;base64,https://a.test/2', url: 'https://a.test/2', at: 42, width: 10, height: 10, marked: 2, maskedFields: 0, maskedFrames: 1 });
    s.record('b', look('https://b.test/'));
    s.record('a', look('https://a.test/3')); // a is now the most recent
    s.record('c', look('https://c.test/'));
    expect(s.get('b')).toBeNull();
    expect(s.get('a')?.url).toBe('https://a.test/3');
    s.forget('a');
    expect(s.get('a')).toBeNull();
    s.clear();
    expect(s.get('c')).toBeNull();
  });
});
