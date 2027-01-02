/**
 * Runtime checks of a web page (#352): what the caller asks for, what the page
 * observer returns, and the sample that is kept.
 *
 * All values are lab observations: one tab, one machine, one time window. They
 * are not field data. Times spent by the extension itself are in
 * {@link AgentTiming}, never among the page's values.
 */

/** What the owner declares about one part of the page. Nothing is guessed about undeclared parts. */
export interface RuntimeTarget {
  /** Stable name for findings, such as `hero-canvas`. */
  component: string;
  /** Must match exactly one element of the top document. */
  selector: string;
  kind: 'canvas' | 'image' | 'video' | 'other';
  /** An attribute the site sets itself to say that this part works or has failed. */
  signal?: { attribute: string; ready: string; failed: string };
  /** Canvas: it is drawn with WebGL, whose pixels often read back as blank. */
  webgl?: boolean;
  /** Video: it should be playing during the check. */
  playing?: boolean;
  /** Video: it needs a captions or subtitles track. */
  captions?: boolean;
  /** Nothing in it may keep moving when the user prefers reduced motion. */
  stillWithReducedMotion?: boolean;
  /** A failure stops visitors from doing what the page is for. */
  critical?: boolean;
}

export const PROFILES = ['cold', 'warm', 'slow-network'] as const;
/** How the page was loaded. The caller arranges it: the extension cannot clear the cache or slow the network. */
export type ProfileName = (typeof PROFILES)[number];
export interface LoadProfile {
  name: ProfileName;
  /** How it was arranged, such as `500 ms delay per file in the test server`. */
  how: string;
}

export const LIMITS = {
  minDurationMs: 500,
  maxDurationMs: 30_000,
  /** Entries kept per source; later ones are only counted. */
  entries: 200,
  targets: 30,
  images: 200,
  videos: 10,
  /** Playback without progress for this long is a stall. */
  stallMs: 2_000,
  /** A lost WebGL context gets this long to come back. */
  recoverMs: 1_000,
} as const;

export const SOURCES = ['navigation', 'largest-contentful-paint', 'layout-shift', 'longtask', 'long-animation-frame', 'event', 'resource', 'element-errors', 'webgl-context', 'images', 'fonts', 'video', 'animations', 'page-errors'] as const;
export type SourceName = (typeof SOURCES)[number];

export interface SourceReport {
  source: SourceName;
  supported: boolean;
  /** Why it is not supported, or what it cannot see. */
  note?: string;
  /** Start of what it covers, in ms since the navigation started. */
  fromMs: number;
  kept: number;
  /** Entries that were seen but not kept, or that the browser had already discarded. */
  dropped: number;
}

export interface ObserverOptions {
  /** The page stops the check itself when it is on another origin. */
  origin: string;
  durationMs: number;
  targets: { selector: string; pixels: boolean; signalAttribute?: string }[];
  limits: { entries: number; images: number; videos: number };
  /** Tells the opt-in error listener in the page's own world to stop too. */
  stopEvent?: string;
}

export interface CapturedVideo {
  target?: number;
  url: string;
  paused: boolean;
  ended: boolean;
  autoplay: boolean;
  readyState: number;
  errorCode: number;
  /** Longest time it should have been playing without data to play. */
  stalledMs: number;
  progressed: boolean;
  captionTracks: number;
  captionErrors: number;
}

/** `uniform`: every sampled pixel is the same. `unreadable`: the browser refused to give the pixels. */
export type PixelState = 'drawn' | 'uniform' | 'unreadable' | 'empty';

/** What the observer hands back. Still holds page addresses and text: ./sanitize.ts makes the sample from it. */
export interface PageCapture {
  startedAtMs: number;
  endedAtMs: number;
  ended: 'duration' | 'stopped' | 'left-page';
  viewport: { width: number; height: number };
  /** The page was in the background for part of the window. */
  hidden: boolean;
  reducedMotion: boolean;
  sources: { source: SourceName; supported: boolean; kept: number; dropped: number }[];
  navigation?: { responseStart: number; status: number };
  lcp?: { at: number; url: string; target?: number };
  shifts: { at: number; value: number; targets: number[] }[];
  longTasks: { at: number; duration: number }[];
  frames: { at: number; duration: number; scripts: { url: string; duration: number }[] }[];
  interactions: { at: number; duration: number; id: number; target?: number }[];
  resources: { url: string; initiator: string; at: number; duration: number; status: number; cached: boolean }[];
  elementErrors: { tag: string; url: string }[];
  contextEvents: { type: 'lost' | 'restored'; at: number; canvas: number; target?: number }[];
  targets: { matches: number; signal?: string; pixels?: PixelState; moving: number }[];
  /** `waitedMs`: it was missing for the whole window although the page had asked for it. */
  images: { target?: number; url: string; complete: boolean; width: number; waitedMs?: number }[];
  videos: CapturedVideo[];
  fonts: { family: string; status: string }[];
  observer: { installMs: number; collectMs: number };
}

export interface PageErrorCapture {
  errors: { kind: 'error' | 'rejection'; message: string; url: string; line: number }[];
  dropped: number;
  startedAtMs: number;
}

/** A page address without host, query or identifiers. */
export interface AssetRef {
  kind: string;
  path: string;
  /** Loaded from another origin than the page. */
  external: boolean;
}

export const METRICS = {
  lcp: { label: 'largest content paint', unit: 'ms', source: 'largest-contentful-paint' },
  layoutShift: { label: 'layout shift', unit: 'score', source: 'layout-shift' },
  blockingTime: { label: 'main thread blocking time', unit: 'ms', source: 'longtask' },
  interactionLatency: { label: 'slowest interaction', unit: 'ms', source: 'event' },
  fontLoad: { label: 'slowest font file', unit: 'ms', source: 'resource' },
} as const satisfies Record<string, { label: string; unit: 'ms' | 'score'; source: SourceName }>;
export type MetricName = keyof typeof METRICS;

/** One lab value with everything needed to read it on its own. */
export interface LabValue {
  label: 'lab observation';
  metric: MetricName;
  value: number;
  unit: 'ms' | 'score';
  source: SourceName;
  build: string;
  viewport: { width: number; height: number };
  window: { fromMs: number; toMs: number };
  /** Entries were dropped, so the real value may be higher. */
  lowerBound: boolean;
}

/** Something that took part in a slow value. Never a proven cause. */
export interface Contributor {
  metric: MetricName;
  /** A declared component, or an asset kind and path. */
  name: string;
  /** Its share, in the unit of the metric. */
  amount: number;
}

export interface RuntimeSample {
  label: 'lab observation';
  build: string;
  route: string;
  profile: LoadProfile;
  viewport: { width: number; height: number };
  window: { fromMs: number; toMs: number };
  /** Milliseconds since the epoch. */
  observedAt: number;
  hidden: boolean;
  reducedMotion: boolean;
  sources: SourceReport[];
  values: LabValue[];
  /** Metrics without a value, and why. */
  missing: { metric: MetricName; reason: string }[];
  /** Measured parts of the largest content paint, in order. */
  steps: { name: string; ms: number }[];
  contributors: Contributor[];
  assets: { seen: number; cached: number; failed: AssetRef[] };
  /** Fetch/XHR HTTP errors observed by Resource Timing. Whether a request was required is unknown. */
  requestErrors?: { asset: AssetRef; status: number }[];
  errors: { type: string; message: string; file: string; line: number }[];
  targets: (Omit<PageCapture['targets'][number], 'signal'> & { signal?: 'ready' | 'failed' | 'other' })[];
  images: { target?: number; asset: AssetRef; state: 'shown' | 'broken' | 'loading' }[];
  /** Time from the request of each picture to its end. `stored`: it came from the browser's own store. `waiting`: it had not arrived. */
  pictures: { asset: AssetRef; ms: number; stored?: true; waiting?: true }[];
  videos: (Omit<CapturedVideo, 'url'> & { asset: AssetRef })[];
  contextEvents: PageCapture['contextEvents'];
  fonts: { family: string; status: string }[];
}

/** Time spent by the extension. Kept apart from the sample on purpose. */
export interface AgentTiming {
  /** From the call to the answer, the observation window included. */
  totalMs: number;
  /** Main-thread time in the page to start observing. */
  installMs?: number;
  /** Time in the page after observing stopped: reading element state and canvas pixels. */
  collectMs?: number;
}
