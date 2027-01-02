/**
 * Turns what the page observer returned into a sample that may be kept (#352):
 * addresses become a kind and a path without identifiers, page text is
 * redacted with the rules of the findings model, and the raw entries are
 * reduced to one value per metric.
 */
import { redactText, routeTemplate, UNKNOWN_ROUTE } from '../findings/text';
import { METRICS, SOURCES, type AssetRef, type Contributor, type LabValue, type LoadProfile, type MetricName, type PageCapture, type PageErrorCapture, type RuntimeSample, type RuntimeTarget, type SourceName, type SourceReport } from './contract';

const ms = (n: number) => Math.round(n * 10) / 10;

const EXTENSIONS: [RegExp, string][] = [
  [/\.(?:woff2?|ttf|otf)$/i, 'font'],
  [/\.(?:png|jpe?g|gif|webp|avif|svg|ico)$/i, 'image'],
  [/\.(?:mp4|webm|mov|m4v|m3u8|mpd|ogv)$/i, 'video'],
  [/\.vtt$/i, 'captions'],
  [/\.m?js$/i, 'script'],
  [/\.css$/i, 'stylesheet'],
];
const INITIATORS: Record<string, string> = { img: 'image', image: 'image', script: 'script', link: 'stylesheet', video: 'video', audio: 'audio', source: 'media', track: 'captions', iframe: 'frame', frame: 'frame', fetch: 'request', xmlhttprequest: 'request', beacon: 'request' };

function parsed(url: string, base: string): URL | undefined {
  try {
    return new URL(url, base);
  } catch {
    return undefined;
  }
}

/** Requests made by scripts are not assets: a page may expect a 404 from them. */
function assetKind(initiator: string, pathname: string): string {
  const known = INITIATORS[initiator];
  if (known === 'request') return known;
  return EXTENSIONS.find(([re]) => re.test(pathname))?.[1] ?? known ?? 'file';
}

/**
 * Chromium asks for a tab icon by itself, and only sometimes lists the request.
 * A site without one has no fault. The page's own uses name an element or `css`.
 */
const isTabIcon = (r: PageCapture['resources'][number], page: URL): boolean => {
  const u = parsed(r.url, page.href);
  return r.initiator === 'other' && u?.origin === page.origin && u.pathname === '/favicon.ico';
};

function assetRef(kind: string, url: string, page: URL): AssetRef {
  const u = parsed(url, page.href);
  if (!u || !/^https?:$/.test(u.protocol)) return { kind, path: u && /^(?:data|blob):$/.test(u.protocol) ? '(inline)' : UNKNOWN_ROUTE, external: false };
  return { kind, path: routeTemplate(u.href), external: u.origin !== page.origin };
}

export const assetName = (a: AssetRef): string => `${a.kind} ${a.path}${a.external ? ' (other site)' : ''}`;

/** The largest sum of shifts in one session: gaps under 1 s, at most 5 s long. */
export function sessionShift(shifts: readonly { at: number; value: number }[]): { value: number; from: number; to: number } {
  let best = { value: 0, from: 0, to: 0 };
  let now = { value: 0, from: 0, to: -Infinity };
  for (const s of [...shifts].sort((a, b) => a.at - b.at)) {
    now = s.at - now.to < 1_000 && s.at - now.from < 5_000 ? { value: now.value + s.value, from: now.from, to: s.at } : { value: s.value, from: s.at, to: s.at };
    if (now.value > best.value) best = now;
  }
  return best;
}

/** Pictures up to this width only count visits. */
const MAX_COUNTER_PX = 2;

const add = (map: Map<string, number>, name: string, amount: number) => map.set(name, (map.get(name) ?? 0) + amount);
const top = (metric: MetricName, map: Map<string, number>): Contributor[] =>
  [...map]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, amount]) => ({ metric, name, amount: metric === 'layoutShift' ? Math.round(amount * 10_000) / 10_000 : ms(amount) }));

const UNSUPPORTED: Partial<Record<SourceName, string>> = {
  'page-errors': 'Uncaught script errors do not reach the extension’s own world. Watching them in the page’s world is off unless asked for.',
};
const NOTES: Partial<Record<SourceName, string>> = {
  'element-errors': 'Failures before the check started are seen only through the state of images, fonts and tracks and the HTTP status of files.',
  'webgl-context': 'A context lost before the check started is not seen.',
  'page-errors': 'Reported in the page’s own world, which the page can influence. Errors before the check started are not seen.',
  animations: 'Movement drawn by scripts, such as on a canvas, is not seen.',
};
const LIVE_ONLY = new Set<SourceName>(['element-errors', 'webgl-context', 'images', 'video', 'fonts', 'animations', 'page-errors']);

export interface SampleContext {
  url: string;
  build: string;
  profile: LoadProfile;
  targets: readonly RuntimeTarget[];
  observedAt: number;
}

export function toSample(raw: PageCapture, pageErrors: PageErrorCapture | undefined, ctx: SampleContext): RuntimeSample {
  const page = new URL(ctx.url);
  const name = (i: number | undefined) => (i === undefined ? undefined : ctx.targets[i]?.component);
  const sources: SourceReport[] = SOURCES.map((source) => {
    const s = raw.sources.find((x) => x.source === source);
    const watched = source === 'page-errors' && pageErrors ? { supported: true, kept: pageErrors.errors.length, dropped: pageErrors.dropped } : s;
    const supported = watched?.supported ?? false;
    const note = supported ? NOTES[source] : (UNSUPPORTED[source] ?? 'This browser does not offer it.');
    const fromMs = source === 'page-errors' && pageErrors ? pageErrors.startedAtMs : LIVE_ONLY.has(source) ? raw.startedAtMs : 0;
    return { source, supported, ...(note ? { note } : {}), fromMs: ms(fromMs), kept: watched?.kept ?? 0, dropped: watched?.dropped ?? 0 };
  });
  const source = (s: SourceName) => sources.find((x) => x.source === s)!;

  const window = { fromMs: 0, toMs: ms(raw.endedAtMs) };
  const values: LabValue[] = [];
  const missing: RuntimeSample['missing'] = [];
  /** A value, or the reason there is none. */
  const record = (metric: MetricName, value: number | undefined, absent: string) => {
    const m = METRICS[metric];
    const s = source(m.source);
    if (!s.supported) missing.push({ metric, reason: s.note! });
    else if (raw.hidden) missing.push({ metric, reason: 'The page was in the background, where the browser delays drawing and timers.' });
    else if (value === undefined) missing.push({ metric, reason: absent });
    else {
      values.push({
        label: 'lab observation',
        metric,
        value: m.unit === 'score' ? Math.round(value * 10_000) / 10_000 : ms(value),
        unit: m.unit,
        source: m.source,
        build: ctx.build,
        viewport: raw.viewport,
        window,
        lowerBound: s.dropped > 0,
      });
    }
  };

  const resources = raw.resources.filter((r) => !isTabIcon(r, page)).map((r) => ({ ...r, kind: assetKind(r.initiator, parsed(r.url, page.href)?.pathname ?? '') }));
  const filesSeen = resources.filter((resource) => resource.kind !== 'request');
  const contributors: Contributor[] = [];

  record('lcp', raw.lcp?.at, 'Nothing was painted in the window.');
  const steps: RuntimeSample['steps'] = [];
  if (raw.lcp && raw.navigation) {
    const { lcp, navigation } = raw;
    const file = resources.find((r) => r.url === lcp.url && lcp.url);
    const wait = Math.min(navigation.responseStart, lcp.at);
    steps.push({ name: 'waiting for the server', ms: ms(wait) });
    if (file) {
      const start = Math.min(Math.max(file.at, wait), lcp.at);
      const end = Math.min(Math.max(file.at + file.duration, start), lcp.at);
      steps.push({ name: 'before its file was requested', ms: ms(start - wait) }, { name: 'loading its file', ms: ms(end - start) }, { name: 'from its file to the paint', ms: ms(lcp.at - end) });
    } else steps.push({ name: 'from the first response to the paint', ms: ms(lcp.at - wait) });
    const parts = new Map<string, number>();
    const owner = name(lcp.target);
    if (owner) add(parts, owner, lcp.at);
    if (file) add(parts, assetName(assetRef(file.kind, file.url, page)), file.duration);
    contributors.push(...top('lcp', parts));
  }

  const session = sessionShift(raw.shifts);
  record('layoutShift', session.value, '');
  const shifted = new Map<string, number>();
  for (const s of raw.shifts) if (s.at >= session.from && s.at <= session.to) for (const t of s.targets) add(shifted, name(t) ?? '', s.value);
  shifted.delete('');
  contributors.push(...top('layoutShift', shifted));

  record('blockingTime', raw.longTasks.reduce((sum, t) => sum + Math.max(0, t.duration - 50), 0), '');
  const scriptsDuring = (from: number, to: number) => {
    const found = new Map<string, number>();
    for (const f of raw.frames) if (f.at < to && f.at + f.duration > from) for (const s of f.scripts) if (s.url) add(found, assetName(assetRef('script', s.url, page)), s.duration);
    return found;
  };
  contributors.push(...top('blockingTime', scriptsDuring(0, Infinity)));

  const slowest = raw.interactions.reduce<PageCapture['interactions'][number] | undefined>((a, b) => (a && a.duration >= b.duration ? a : b), undefined);
  record('interactionLatency', slowest?.duration, 'No interaction of 16 ms or longer happened in the window.');
  if (slowest) {
    const parts = scriptsDuring(slowest.at, slowest.at + slowest.duration);
    const owner = name(slowest.target);
    if (owner) add(parts, owner, slowest.duration);
    contributors.push(...top('interactionLatency', parts));
  }

  const files = resources.filter((r) => r.kind === 'font');
  record('fontLoad', files.length ? Math.max(...files.map((r) => r.duration)) : undefined, 'No font file was loaded.');
  const fontFiles = new Map<string, number>();
  for (const r of files) add(fontFiles, assetName(assetRef('font', r.url, page)), r.duration);
  contributors.push(...top('fontLoad', fontFiles));

  // Images, fonts and captions have checks of their own; a failed file of theirs is reported there once.
  const failed = new Map<string, AssetRef>();
  const shown = new Set(raw.images.map((i) => i.url));
  const fail = (kind: string, url: string) => {
    if (['request', 'font', 'captions', 'video', 'media', 'audio'].includes(kind) || (kind === 'image' && shown.has(url))) return;
    failed.set(url, assetRef(kind, url, page));
  };
  for (const r of filesSeen) if (r.status >= 400) fail(r.kind, r.url);
  for (const e of raw.elementErrors) if (e.url) fail(assetKind(e.tag, parsed(e.url, page.href)?.pathname ?? ''), e.url);
  const requestErrors = new Map<string, NonNullable<RuntimeSample['requestErrors']>[number]>();
  for (const r of resources) {
    if (r.kind !== 'request' || !Number.isInteger(r.status) || r.status < 400 || r.status > 599) continue;
    const asset = assetRef(r.kind, r.url, page);
    requestErrors.set(`${assetName(asset)} ${r.status}`, { asset, status: r.status });
  }

  return {
    label: 'lab observation',
    build: ctx.build,
    route: routeTemplate(ctx.url),
    profile: ctx.profile,
    viewport: raw.viewport,
    window,
    observedAt: ctx.observedAt,
    hidden: raw.hidden,
    reducedMotion: raw.reducedMotion,
    sources,
    values,
    missing,
    steps,
    contributors,
    assets: { seen: filesSeen.length, cached: filesSeen.filter((r) => r.cached).length, failed: [...failed.values()] },
    ...(requestErrors.size > 0 && { requestErrors: [...requestErrors.values()] }),
    errors: (pageErrors?.errors ?? []).map((e) => ({
      type: errorType(e.message),
      message: redactText(e.message, 300),
      file: e.url ? assetName(assetRef('script', e.url, page)) : '',
      line: e.line,
    })),
    targets: raw.targets.map(({ signal, ...t }, i) => {
      const expected = ctx.targets[i]?.signal;
      if (signal === undefined || !expected) return t;
      return { ...t, signal: signal === expected.failed ? 'failed' : signal === expected.ready ? 'ready' : 'other' };
    }),
    images: raw.images.map((i) => ({
      ...(i.target !== undefined ? { target: i.target } : {}),
      asset: assetRef('image', i.url, page),
      state: !i.complete ? 'loading' : i.width > 0 ? 'shown' : 'broken',
    })),
    pictures: raw.images.flatMap((i): RuntimeSample['pictures'] => {
      const asset = assetRef('image', i.url, page);
      if (i.waitedMs !== undefined) return [{ asset, ms: ms(i.waitedMs), waiting: true }];
      const file = resources.find((r) => r.url === i.url);
      // Broken ones have a check of their own. One of a pixel or two is there to count visits.
      return file && i.complete && i.width > MAX_COUNTER_PX ? [{ asset, ms: ms(file.duration), ...(file.cached ? { stored: true as const } : {}) }] : [];
    }),
    videos: raw.videos.map(({ url, ...v }) => ({ ...v, stalledMs: ms(v.stalledMs), asset: assetRef('video', url, page) })),
    contextEvents: raw.contextEvents.map((e) => ({ ...e, at: ms(e.at) })),
    fonts: raw.fonts.map((f) => ({ family: redactText(f.family.replace(/^["']|["']$/g, ''), 60), status: f.status })),
  };
}

const ERROR_TYPES = ['TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'SecurityError', 'AggregateError', 'URIError', 'EvalError'];
/** A standard error name, or `Error`. Never text chosen by the page. */
function errorType(message: string): string {
  const named = /^(?:Uncaught )?(?:\(in promise\) )?(\w+)/.exec(message)?.[1];
  return ERROR_TYPES.find((t) => t === named) ?? 'Error';
}
