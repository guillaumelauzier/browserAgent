/** Synthetic runtime samples and page captures for the unit tests (#352). Fictional site, no real data. */
import { SOURCES, type LabValue, type PageCapture, type RuntimeSample, type RuntimeTarget } from '../../../src/qa/runtime/contract';
import type { RunContext } from '../../../src/qa/runtime/observations';
import { toSample } from '../../../src/qa/runtime/sample';

export const PAGE_URL = 'https://shop.example.test/gallery?ref=mail';
export const PROFILE = { name: 'cold', how: 'cache cleared' } as const;

export const RUN: RunContext = {
  projectKey: 'qp_00000000000000000000000000000352',
  runId: 'run-1',
  checkId: 'check-1',
  area: 'gallery-page',
  url: PAGE_URL,
  userState: 'anonymous',
  audience: { label: 'visitors', reach: 'all' },
};

export function capture(over: Partial<PageCapture> = {}): PageCapture {
  return {
    startedAtMs: 100,
    endedAtMs: 3_100,
    ended: 'duration',
    viewport: { width: 1280, height: 720 },
    hidden: false,
    reducedMotion: false,
    sources: SOURCES.filter((s) => s !== 'page-errors').map((source) => ({ source, supported: true, kept: 0, dropped: 0 })),
    navigation: { responseStart: 50, status: 200 },
    lcp: { at: 400, url: '' },
    shifts: [],
    longTasks: [],
    frames: [],
    interactions: [],
    resources: [],
    elementErrors: [],
    contextEvents: [],
    targets: [],
    images: [],
    videos: [],
    fonts: [],
    observer: { installMs: 1, collectMs: 1 },
    ...over,
  };
}

export const sampleOf = (over: Partial<PageCapture> = {}, targets: RuntimeTarget[] = [], more: { profile?: RuntimeSample['profile']; build?: string } = {}): RuntimeSample =>
  toSample(capture(over), undefined, { url: PAGE_URL, build: 'build-1', profile: PROFILE, targets, observedAt: 1_000, ...more });

export const valueOf = (s: RuntimeSample, metric: LabValue['metric']) => s.values.find((v) => v.metric === metric)?.value;
