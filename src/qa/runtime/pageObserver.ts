/**
 * Functions that run inside the page (#352), injected with
 * chrome.scripting.executeScript. Chrome sends their source text, so they must
 * not use anything from outside their own body: no imports, no constants.
 */
import type { ObserverOptions, PageCapture, PageErrorCapture, PixelState, SourceName } from './contract';

/**
 * Watches the page for one time window, then disconnects everything and
 * returns what it saw. Runs in the extension's isolated world: it changes no
 * page object and reads no request or response body.
 *
 * It never calls getContext() on a canvas of the page. On a canvas without a
 * context that would create one and break the page's own later call.
 */
export async function observePage(options: ObserverOptions): Promise<PageCapture | { refused: 'origin' | 'busy' }> {
  type Entry = PerformanceEntry & Record<string, unknown>;
  const scope = globalThis as typeof globalThis & { __biaQaStop?: () => void };
  if (location.origin !== options.origin) return { refused: 'origin' };
  if (scope.__biaQaStop) return { refused: 'busy' };

  const { limits } = options;
  const startedAtMs = performance.now();
  const kept: Partial<Record<SourceName, Entry[]>> = {};
  const sources = new Map<SourceName, { source: SourceName; supported: boolean; kept: number; dropped: number }>();
  const report = (source: SourceName, supported = true) => {
    const r = { source, supported, kept: 0, dropped: 0 };
    sources.set(source, r);
    return r;
  };
  /** Keeps `item` while there is room, and counts it either way. */
  const keep = <T>(source: SourceName, list: T[], item: T) => {
    const r = sources.get(source)!;
    if (list.length < limits.entries) {
      list.push(item);
      r.kept++;
    } else r.dropped++;
  };

  const undo: (() => void)[] = [];
  const listen = (target: EventTarget, type: string, handler: (e: Event) => void) => {
    target.addEventListener(type, handler, true);
    undo.push(() => target.removeEventListener(type, handler, true));
  };
  let finish!: (reason: PageCapture['ended']) => void;
  const finished = new Promise<PageCapture['ended']>((resolve) => (finish = resolve));
  scope.__biaQaStop = () => finish('stopped');

  const flush: (() => void)[] = [];
  const elementErrors: PageCapture['elementErrors'] = [];
  const contextEvents: { type: 'lost' | 'restored'; at: number; canvas: Element }[] = [];
  const videos = new Map<HTMLVideoElement, { time: number; run: number; longest: number; progressed: boolean }>();
  let hidden = document.visibilityState !== 'visible';
  // A picture that loads only when it comes into view may never have been asked for.
  const pending = new Set(Array.from(document.images).filter((i) => i.currentSrc && !i.complete && i.loading !== 'lazy'));
  let installMs = 0;
  let ended: PageCapture['ended'];

  try {
    const wanted: [SourceName, (e: Entry) => boolean][] = [
      ['largest-contentful-paint', () => true],
      ['layout-shift', (e) => !e.hadRecentInput],
      ['longtask', () => true],
      ['long-animation-frame', () => true],
      ['event', (e) => !!e.interactionId],
      ['resource', () => true],
    ];
    for (const [type, relevant] of wanted) {
      const supported = PerformanceObserver.supportedEntryTypes.includes(type);
      const r = report(type, supported);
      const list: Entry[] = (kept[type] = []);
      if (!supported) continue;
      const take = (entries: PerformanceEntryList) => {
        for (const e of entries as Entry[]) {
          if (!relevant(e)) continue;
          // Only the last paint candidate counts, so it replaces the one before.
          if (type === 'largest-contentful-paint') list.length = r.kept = 0;
          keep(type, list, e);
        }
      };
      const observer = new PerformanceObserver((l, _o, info?: { droppedEntriesCount?: number }) => {
        r.dropped += info?.droppedEntriesCount ?? 0;
        take(l.getEntries());
      });
      observer.observe({ type, buffered: true, ...(type === 'event' ? { durationThreshold: 16 } : {}) } as PerformanceObserverInit);
      flush.push(() => take(observer.takeRecords()));
      undo.push(() => observer.disconnect());
    }

    report('element-errors');
    listen(window, 'error', (e) => {
      // Errors thrown by the page's scripts do not reach this world; failed elements do.
      if (!(e.target instanceof Element)) return;
      const el = e.target as Element & { src?: unknown; href?: unknown; currentSrc?: unknown };
      const url = [el.currentSrc, el.src, el.href].find((u) => typeof u === 'string' && u) as string | undefined;
      keep('element-errors', elementErrors, { tag: el.localName, url: url ?? '' });
    });
    report('webgl-context');
    for (const type of ['lost', 'restored'] as const) {
      listen(document, `webglcontext${type}`, (e) => {
        if (e.target instanceof Element) keep('webgl-context', contextEvents, { type, at: performance.now(), canvas: e.target });
      });
    }
    listen(document, 'visibilitychange', () => (hidden ||= document.visibilityState !== 'visible'));
    listen(window, 'pagehide', () => finish('left-page'));

    const every = 250;
    let last = performance.now();
    const playing = document.getElementsByTagName('video');
    const watchVideos = () => {
      const now = performance.now();
      // A late timer says nothing about the video, so it adds at most two steps.
      const step = Math.min(now - last, every * 2);
      last = now;
      for (const v of Array.from(playing).slice(0, limits.videos)) {
        const s = videos.get(v);
        if (!s) {
          videos.set(v, { time: v.currentTime, run: 0, longest: 0, progressed: false });
          continue;
        }
        const moved = v.currentTime !== s.time;
        s.progressed ||= moved && !v.paused;
        s.time = v.currentTime;
        const starved = v.readyState < v.HAVE_FUTURE_DATA && !v.ended && !v.error && (!v.paused || (v.autoplay && v.networkState === v.NETWORK_LOADING));
        s.run = starved && !moved && document.visibilityState === 'visible' ? s.run + step : 0;
        s.longest = Math.max(s.longest, s.run);
      }
    };
    watchVideos();
    const timer = setInterval(watchVideos, every);
    undo.push(() => clearInterval(timer));
    const end = setTimeout(() => finish('duration'), options.durationMs);
    undo.push(() => clearTimeout(end));
    installMs = performance.now() - startedAtMs;
    ended = await finished;
    for (const f of flush) f();
  } finally {
    for (const u of undo.splice(0)) u();
    delete scope.__biaQaStop;
    if (options.stopEvent) window.dispatchEvent(new Event(options.stopEvent));
  }

  // Everything is disconnected: what follows cannot change the values above.
  const endedAtMs = performance.now();
  const elements = options.targets.map((t) => {
    try {
      return Array.from(document.querySelectorAll(t.selector));
    } catch {
      return [];
    }
  });
  /** The innermost declared target around a node. */
  const targetOf = (node: unknown): number | undefined => {
    if (!(node instanceof Node)) return undefined;
    let found: number | undefined;
    elements.forEach((list, i) => {
      const el = list.length === 1 ? list[0]! : undefined;
      if (el?.contains(node) && (found === undefined || elements[found]![0]!.contains(el))) found = i;
    });
    return found;
  };
  const text = (v: unknown) => (typeof v === 'string' ? v.slice(0, 2_000) : '');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

  const pixelsOf = (canvas: HTMLCanvasElement): PixelState => {
    if (!canvas.width || !canvas.height) return 'empty';
    try {
      const size = 32;
      const copy = new OffscreenCanvas(size, size).getContext('2d')!;
      copy.imageSmoothingQuality = 'high';
      copy.drawImage(canvas, 0, 0, size, size);
      const pixels = new Uint32Array(copy.getImageData(0, 0, size, size).data.buffer);
      return pixels.some((p) => p !== pixels[0]) ? 'drawn' : 'uniform';
    } catch {
      return 'unreadable';
    }
  };
  /** Reads within a few animation frames: a WebGL canvas can only be read in the frame that drew it. */
  const readPixels = async (canvas: HTMLCanvasElement): Promise<PixelState> => {
    let state: PixelState = 'uniform';
    for (let i = 0; i < 3 && state === 'uniform'; i++) {
      state = await new Promise<PixelState>((resolve) => {
        const late = setTimeout(() => resolve(pixelsOf(canvas)), 200);
        requestAnimationFrame(() => {
          clearTimeout(late);
          resolve(pixelsOf(canvas));
        });
      });
    }
    return state;
  };

  const targets: PageCapture['targets'] = [];
  for (const [i, t] of options.targets.entries()) {
    const el = elements[i]!.length === 1 ? elements[i]![0]! : undefined;
    const moving = el ? el.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length : 0;
    const signal = el && t.signalAttribute ? (el.getAttribute(t.signalAttribute) ?? undefined) : undefined;
    const pixels = ended !== 'left-page' && t.pixels && el instanceof HTMLCanvasElement ? await readPixels(el) : undefined;
    targets.push({ matches: elements[i]!.length, moving, ...(signal !== undefined ? { signal: text(signal) } : {}), ...(pixels ? { pixels } : {}) });
  }
  report('animations');

  const fonts = report('fonts', 'fonts' in document);
  const fontList: PageCapture['fonts'] = [];
  if (fonts.supported) for (const f of document.fonts) if (f.status !== 'unloaded') keep('fonts', fontList, { family: text(f.family), status: f.status });

  /** Counts what a fixed cap leaves out. */
  const capped = <T>(source: SourceName, all: T[], max: number): T[] => {
    const r = report(source);
    r.kept = Math.min(all.length, max);
    r.dropped = all.length - r.kept;
    return all.slice(0, max);
  };
  const images = capped('images', Array.from(document.images).filter((i) => i.currentSrc), limits.images);
  capped('video', Array.from(document.getElementsByTagName('video')), limits.videos);

  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  report('navigation', !!nav).kept = nav ? 1 : 0;
  const canvases = [...new Set(contextEvents.map((e) => e.canvas))];
  const lcp = kept['largest-contentful-paint']![0];
  const result: PageCapture = {
    startedAtMs,
    endedAtMs,
    ended,
    viewport: { width: innerWidth, height: innerHeight },
    hidden,
    reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
    sources: [...sources.values()],
    ...(nav ? { navigation: { responseStart: nav.responseStart, status: num(nav.responseStatus) } } : {}),
    ...(lcp ? { lcp: { at: lcp.startTime, url: text(lcp.url), target: targetOf(lcp.element) } } : {}),
    shifts: kept['layout-shift']!.map((e) => ({
      at: e.startTime,
      value: num(e.value),
      targets: [...new Set((e.sources as { node?: Node }[] | undefined)?.map((s) => targetOf(s.node)).filter((t) => t !== undefined))],
    })),
    longTasks: kept.longtask!.map((e) => ({ at: e.startTime, duration: e.duration })),
    frames: kept['long-animation-frame']!.map((e) => ({
      at: e.startTime,
      duration: e.duration,
      scripts: ((e.scripts as { sourceURL?: string; duration: number }[] | undefined) ?? []).slice(0, 10).map((s) => ({ url: text(s.sourceURL), duration: s.duration })),
    })),
    interactions: kept.event!.map((e) => ({ at: e.startTime, duration: e.duration, id: num(e.interactionId), target: targetOf(e.target) })),
    resources: kept.resource!.map((e) => ({
      url: text(e.name),
      initiator: text(e.initiatorType),
      at: e.startTime,
      duration: e.duration,
      status: num(e.responseStatus),
      cached: e.transferSize === 0 && num(e.decodedBodySize) > 0,
    })),
    elementErrors: elementErrors.map((e) => ({ tag: e.tag, url: text(e.url) })),
    contextEvents: contextEvents.map((e) => ({ type: e.type, at: e.at, canvas: canvases.indexOf(e.canvas), target: targetOf(e.canvas) })),
    targets,
    images: images.map((i) => ({ target: targetOf(i), url: text(i.currentSrc), complete: i.complete, width: i.naturalWidth, ...(!i.complete && pending.has(i) ? { waitedMs: endedAtMs - startedAtMs } : {}) })),
    videos: [...videos].map(([v, s]) => {
      const captions = Array.from(v.textTracks).filter((t) => t.kind === 'captions' || t.kind === 'subtitles');
      return {
        target: targetOf(v),
        url: text(v.currentSrc),
        paused: v.paused,
        ended: v.ended,
        autoplay: v.autoplay,
        readyState: v.readyState,
        errorCode: v.error?.code ?? 0,
        stalledMs: s.longest,
        progressed: s.progressed,
        captionTracks: captions.length,
        captionErrors: Array.from(v.querySelectorAll('track')).filter((t) => t.readyState === 3 && captions.includes(t.track)).length,
      };
    }),
    fonts: fontList,
    observer: { installMs, collectMs: 0 },
  };
  result.observer.collectMs = performance.now() - endedAtMs;
  return result;
}

/** Ends a running {@link observePage} early. Same world, so the page cannot see the handle. */
export function stopObserving(): void {
  (globalThis as { __biaQaStop?: () => void }).__biaQaStop?.();
}

/**
 * Opt-in, in the page's own world: uncaught errors and rejections are not
 * delivered to an extension's isolated world. Adds two listeners and nothing
 * else. The page can see and imitate what is reported here, so it is untrusted.
 */
export async function watchPageErrors(origin: string, durationMs: number, max: number, stopEvent: string): Promise<PageErrorCapture | null> {
  if (location.origin !== origin) return null;
  const out: PageErrorCapture = { errors: [], dropped: 0, startedAtMs: performance.now() };
  const add = (kind: 'error' | 'rejection', message: unknown, url: unknown, line: unknown) => {
    if (out.errors.length >= max) out.dropped++;
    else out.errors.push({ kind, message: String(message).slice(0, 2_000), url: String(url ?? '').slice(0, 2_000), line: Number(line) || 0 });
  };
  const onError = (e: ErrorEvent) => add('error', e.message, e.filename, e.lineno);
  const onRejection = (e: PromiseRejectionEvent) => {
    let message = 'Unhandled rejection';
    try {
      message = e.reason instanceof Error ? `${e.reason.name}: ${e.reason.message}` : 'Unhandled rejection with a value that is not an error';
    } catch {
      /* the page's object threw while being read */
    }
    add('rejection', message, '', 0);
  };
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      removeEventListener('error', onError);
      removeEventListener('unhandledrejection', onRejection);
      removeEventListener(stopEvent, done);
      removeEventListener('pagehide', done);
      resolve();
    };
    const timer = setTimeout(done, durationMs);
    addEventListener('error', onError);
    addEventListener('unhandledrejection', onRejection);
    addEventListener(stopEvent, done);
    addEventListener('pagehide', done);
  });
  return out;
}
