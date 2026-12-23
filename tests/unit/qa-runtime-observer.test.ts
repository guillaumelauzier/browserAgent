import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ObserverOptions, PageCapture, PageErrorCapture } from '../../src/qa/runtime/contract';
import { observePage, stopObserving, watchPageErrors } from '../../src/qa/runtime/pageObserver';

/** As Chrome does it: from the source text, so anything used from outside the function fails here. */
const injected = <F>(f: F): F => new Function(`return (${String(f)})`)() as F;
const observe = injected(observePage) as (o: ObserverOptions) => Promise<PageCapture>;

type Callback = (list: { getEntries(): unknown[] }, observer: unknown, info: { droppedEntriesCount: number }) => void;
let observers: { type: string; emit(entries: unknown[], dropped?: number): void; connected: boolean }[] = [];
let failOn: string | undefined;

class FakeObserver {
  static supportedEntryTypes = ['largest-contentful-paint', 'layout-shift', 'longtask', 'event', 'resource'];
  private own?: (typeof observers)[number];
  constructor(private readonly callback: Callback) {}
  observe({ type }: { type: string }) {
    if (type === failOn) throw new Error('synthetic failure');
    this.own = { type, connected: true, emit: (entries, dropped = 0) => this.callback({ getEntries: () => entries }, this, { droppedEntriesCount: dropped }) };
    observers.push(this.own);
  }
  takeRecords() {
    return [];
  }
  disconnect() {
    this.own!.connected = false;
  }
}

const options = (over: Partial<ObserverOptions> = {}): ObserverOptions => ({ origin: location.origin, durationMs: 1_000, targets: [], limits: { entries: 5, images: 2, videos: 1 }, ...over });
const emit = (type: string, entries: unknown[], dropped?: number) => observers.find((o) => o.type === type)!.emit(entries, dropped);
const source = (c: PageCapture, name: string) => c.sources.find((s) => s.source === name)!;

beforeEach(() => {
  vi.useFakeTimers();
  observers = [];
  failOn = undefined;
  vi.stubGlobal('PerformanceObserver', FakeObserver);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  document.body.innerHTML = '';
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('page observer', () => {
  it('keeps a bounded number of entries and counts the rest', async () => {
    const running = observe(options());
    emit('longtask', Array.from({ length: 12 }, (_, i) => ({ startTime: i, duration: 60 })), 3);
    emit('largest-contentful-paint', [{ startTime: 1, url: '' }, { startTime: 9, url: '' }]);
    await vi.advanceTimersByTimeAsync(1_000);
    const c = await running;
    expect(c.longTasks).toHaveLength(5);
    expect(source(c, 'longtask')).toMatchObject({ kept: 5, dropped: 10 });
    expect(c.lcp?.at).toBe(9);
    expect(source(c, 'largest-contentful-paint')).toMatchObject({ kept: 1, dropped: 0 });
    expect(source(c, 'long-animation-frame').supported).toBe(false);
  });

  it('bounds images and videos', async () => {
    document.body.innerHTML = '<video></video><video></video><video></video>' + '<img src="/a.png">'.repeat(4);
    for (const i of Array.from(document.images)) Object.defineProperty(i, 'currentSrc', { value: i.src });
    const running = observe(options());
    await vi.advanceTimersByTimeAsync(1_000);
    const c = await running;
    expect(source(c, 'images')).toMatchObject({ kept: 2, dropped: 2 });
    expect(source(c, 'video')).toMatchObject({ kept: 1, dropped: 2 });
    expect(c.videos).toHaveLength(1);
  });

  it('ignores shifts right after input and events that are not interactions', async () => {
    const running = observe(options());
    emit('layout-shift', [{ startTime: 1, value: 0.2, hadRecentInput: true }, { startTime: 2, value: 0.1, hadRecentInput: false }]);
    emit('event', [{ startTime: 1, duration: 300, interactionId: 0 }, { startTime: 2, duration: 80, interactionId: 7 }]);
    await vi.advanceTimersByTimeAsync(1_000);
    const c = await running;
    expect(c.shifts.map((s) => s.value)).toEqual([0.1]);
    expect(c.interactions.map((i) => i.duration)).toEqual([80]);
  });

  it.each([
    ['the end of the window', () => vi.advanceTimersByTimeAsync(1_000), 'duration'],
    ['a stop', () => injected(stopObserving)(), 'stopped'],
    ['leaving the page', () => window.dispatchEvent(new Event('pagehide')), 'left-page'],
  ])('disconnects everything after %s', async (_name, end, ended) => {
    const removed = vi.spyOn(document, 'removeEventListener');
    const running = observe(options());
    expect(observers.every((o) => o.connected)).toBe(true);
    await end();
    expect((await running).ended).toBe(ended);
    expect(observers.some((o) => o.connected)).toBe(false);
    expect(removed.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['webglcontextlost', 'webglcontextrestored', 'visibilitychange']));
    expect(vi.getTimerCount()).toBe(0);
    expect('__biaQaStop' in globalThis).toBe(false);
  });

  it('disconnects everything after an error, and can run again', async () => {
    failOn = 'event';
    await expect(observe(options())).rejects.toThrow('synthetic failure');
    expect(observers.length).toBeGreaterThan(0);
    expect(observers.some((o) => o.connected)).toBe(false);
    failOn = undefined;
    const again = observe(options());
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await again).ended).toBe('duration');
  });

  it('refuses another origin and a second check at once', async () => {
    expect(await observe(options({ origin: 'https://other.example.test' }))).toEqual({ refused: 'origin' });
    const first = observe(options());
    expect(await observe(options())).toEqual({ refused: 'busy' });
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
  });

  it('asks no canvas for a context', async () => {
    document.body.innerHTML = '<canvas id="c"></canvas>';
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    Object.assign(document.getElementById('c')!, { getAnimations: () => [] });
    const running = observe(options({ targets: [{ selector: '#c', pixels: true }] }));
    await vi.advanceTimersByTimeAsync(3_000);
    // jsdom has no OffscreenCanvas, so the pixels cannot be read here.
    expect((await running).targets[0]).toMatchObject({ matches: 1, pixels: 'unreadable' });
    expect(getContext).not.toHaveBeenCalled();
  });
});

describe('error listener in the page’s world', () => {
  const watch = injected(watchPageErrors) as (...args: Parameters<typeof watchPageErrors>) => Promise<PageErrorCapture>;

  it('is bounded and stops on the stop event', async () => {
    const running = watch(location.origin, 5_000, 2, 'stop-test');
    const raise = (message: string) => window.dispatchEvent(new ErrorEvent('error', { message, filename: 'https://shop.example.test/app.js', lineno: 3, cancelable: true }));
    raise('TypeError: a');
    raise('TypeError: b');
    raise('TypeError: c');
    window.dispatchEvent(new Event('stop-test'));
    raise('TypeError: d');
    expect(await running).toMatchObject({ errors: [{ message: 'TypeError: a', line: 3 }, { message: 'TypeError: b' }], dropped: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
