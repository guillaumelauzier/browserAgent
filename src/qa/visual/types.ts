/** Visual checks (#350): what the page script measures, what a run is asked to do and what it reports. */
import type { ActionResult } from '../../shared/types/results';
import type { BrowserAction } from '../../shared/types/actions';
import type { Redactor, Rect } from '../../vision/screenshotBoundary';
import type { RgbaImage } from '../../vision/ocrPreprocess';
import type { BaselineRepository } from './baselines';
import type { QaCheckResult, QaEnvironment, QaScope } from '../types';

export type { Rect, RgbaImage };
/** The part of the browser controller the live port uses, so policy and audit apply to every read and capture. */
export type ExecuteAction = (action: BrowserAction) => Promise<ActionResult>;

/** One browser setting to check. The CSS viewport is `width / zoom` by `height / zoom`. */
export interface VisualConfig {
  id: string;
  width: number;
  height: number;
  /** 1 = 100%. */
  zoom?: number;
  dpr?: number;
  colorScheme?: 'light' | 'dark';
  reducedMotion?: boolean;
  /** Page texts replaced by longer ones, as a translation would be. */
  longStrings?: boolean;
}

export type MaskKind = 'password' | 'otp' | 'payment' | 'contact' | 'owner' | 'frame' | 'dynamic';

/** An area hidden in the evidence and left out of the comparison. CSS pixels in the viewport. */
export interface MaskRegion {
  kind: MaskKind;
  rect: Rect;
  selector: string;
  /** Why it was hidden, for the person reading the evidence. */
  reason: string;
}

/** `expandable`: a control on the page opens the rest. `ellipsis`, `moving` and `maybe-expandable` are often meant; `page` is cut by a page that cannot scroll there. */
export type ClipHint = 'ellipsis' | 'moving' | 'expandable' | 'maybe-expandable' | 'page';

export interface ElementFact {
  selector: string;
  kind: 'control' | 'text' | 'media';
  role?: string;
  name?: string;
  rect: Rect;
  /** Union of the lines of the element's own text. */
  textRect?: Rect;
  lineHeight?: number;
  /** Selector of the control this text belongs to. */
  control?: string;
  /** Inside a fixed or sticky element. */
  pinned?: true;
  /** Inside a container that scrolls on its own. */
  scroller?: true;
  behindModal?: true;
  /** Placed by fixed/absolute position or a transform (closed menus are parked outside the page this way). */
  placed?: true;
  /** Pixels hidden by a clipping ancestor, per axis. */
  clip?: { x: number; y: number; by: string; hint?: ClipHint; whole?: true };
  /** The cut text is readable in full elsewhere (title or label). */
  fullText?: true;
  /** Pixels by which a control's text runs outside its visible box. */
  spill?: { x: number; y: number };
  /** Hit test of points spread over the visible part. Absent: outside the viewport, not tested. */
  hit?: { tested: number; blocked: number; centre: boolean; by?: string; pinned?: 'fixed' | 'sticky'; barRect?: Rect; layer?: true; popup?: true };
  media?: { state: 'ok' | 'broken' | 'loading'; upscale: number; distortion: number };
}

export interface BarFact {
  selector: string;
  position: 'fixed' | 'sticky';
  rect: Rect;
  opaque: boolean;
  /** Where the bar's top edge sticks, in the viewport. Sticky bars only stay until `until` (document Y). */
  stuckTop?: number;
  until?: number;
}

export interface DialogFact {
  selector: string;
  name?: string;
  rect: Rect;
  modal: boolean;
  /** Pixels beyond each viewport edge that no scrolling brings into view. */
  cut: { top: number; right: number; bottom: number; left: number };
}

export interface PageMeasure {
  /** Without query and fragment. */
  url: string;
  /** Changes on reload, navigation and address change. */
  documentId: string;
  viewport: { width: number; height: number; dpr: number; clientWidth: number };
  scroll: { x: number; y: number; maxY: number };
  contentWidth: number;
  /** The page hides overflow sideways, so content past the edge cannot be reached. */
  clipsX: boolean;
  rtl: boolean;
  locale: string;
  browser: string;
  colorScheme: 'light' | 'dark';
  reducedMotion: boolean;
  fontsReady: boolean;
  modalOpen: boolean;
  elements: ElementFact[];
  /** Outermost boxes that make the page wider than the screen. */
  wide: { selector: string; rect: Rect }[];
  /** Candidates left out because of the size limit. */
  truncated: number;
  textOverlaps: { a: string; b: string; rect: Rect }[];
  bars: BarFact[];
  dialogs: DialogFact[];
  /** Same-page links whose target would land under a bar need these. `y`: document Y of the target's first text. */
  anchors: { link: string; target: string; y: number; textOffset: number; margin: number }[];
  shift: { supported: boolean; score: number; sources: string[]; windowMs: number };
  masks: MaskRegion[];
  /** Why a mask cannot be placed reliably. Not empty: no screenshot is taken. */
  maskProblems: string[];
  /** Embedded documents that were not looked into. */
  frames: number;
}

export interface MeasureOptions {
  /** How long the page is watched for shifts, changing text and unfinished animations. */
  observeMs: number;
  /** Selectors whose areas must be hidden. One that matches nothing blocks the capture. */
  ownerMasks?: string[];
  /** Selectors of areas that change on every visit. */
  dynamic?: string[];
}

export interface VisualEnvironment extends QaEnvironment {
  orientation: 'portrait' | 'landscape';
  fontsReady: boolean;
  zoom?: number;
  longStrings?: boolean;
}

export interface VisualCheckResult extends QaCheckResult {
  configId: string;
  /** Not in the approved baseline. Absent: no baseline to compare with. */
  isNew?: boolean;
}

/** What the runner needs from a browser. The extension and the Playwright fixtures each have one. */
export interface VisualBrowserPort {
  /** Full address, used only for the scope check. */
  url(): Promise<string>;
  /** Applies a setting. Absent or refused: the setting is reported as untested. */
  configure?(config: VisualConfig): Promise<{ ok: true } | { ok: false; reason: string }>;
  measure(options: MeasureOptions): Promise<PageMeasure>;
  /** Scrolls the page to a document Y. Absent: only the visible part is hit-tested. */
  scrollTo?(y: number): Promise<void>;
  /** PNG of the viewport, unmasked: it never leaves the runner. */
  capture?(): Promise<string>;
}

export interface VisualPixels {
  redactor: Redactor;
  decode(dataUrl: string): Promise<RgbaImage>;
}

/** What a baseline is pinned to. Every part must match. */
export interface BaselineKey {
  /** Name of the tested deployment, e.g. "staging". */
  environment: string;
  /** Origin and path. */
  page: string;
  revision: string;
  /** Page or component state, e.g. "cart-open". */
  state: string;
  width: number;
  height: number;
  dpr: number;
  browser: string;
  colorScheme: 'light' | 'dark';
  reducedMotion: boolean;
  locale: string;
  longStrings: boolean;
}

export interface VisualRunRequest {
  runId: string;
  /** Settings to check; `current` is the browser as it is. Default: only that. */
  configs?: ('current' | VisualConfig)[];
  measure?: Partial<MeasureOptions>;
  /** Scroll through the page so that controls below the fold are hit-tested too. Needs `interact`. */
  scroll?: boolean;
  /** Permission to take screenshots, given by the owner for exactly this run. */
  capture?: { allowed: true; runId: string };
  baseline?: {
    environment: string;
    state: string;
    /** Revision under test. */
    revision: string;
    /** Revision whose approved baseline is the reference. */
    against: string;
  };
}

export interface VisualRunPorts {
  scope?: QaScope;
  browser: VisualBrowserPort;
  pixels?: VisualPixels;
  baselines?: BaselineRepository;
  now(): number;
  signal?: AbortSignal;
}

export interface VisualConfigReport {
  configId: string;
  environment?: VisualEnvironment;
  masks: MaskRegion[];
  /** Share of the picture hidden, 0–1. */
  maskedShare?: number;
  /** The redacted picture, stored locally as a candidate that a person may approve. */
  candidate?: { key: BaselineKey; digest: string; image: string };
  /** Digest of the approved baseline it was compared with. */
  comparedWith?: string;
}

export interface VisualReport {
  runId: string;
  results: VisualCheckResult[];
  configs: VisualConfigReport[];
  /** The run ended early. */
  stopped?: string;
}
