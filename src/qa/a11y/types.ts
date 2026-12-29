/** Types of the accessibility checks (#351). They extend the shared QA types; nothing here says "conforms". */
import type { QaCheckResult, QaElement, QaEnvironment, QaOutcome } from '../types';

export interface A11yResult extends QaCheckResult {
  /** Good practice, not a WCAG requirement. Always `uncertain`, never a failure. */
  advice?: true;
}

/** A frame the page draws. Its document is read only when it is same-origin and the scope allowed its address. */
export interface FrameSeen {
  selector: string;
  /** Full address, for the scope check only: an excluded path can sit in the fragment (#/route). Empty when the browser hides it. */
  url: string;
  readable: boolean;
}

export interface FocusStop extends QaElement {
  /** tabindex as computed by the browser. */
  tabIndex: number;
}

export interface FocusOrder {
  stops: FocusStop[];
  /** Selector of the modal dialog that currently holds the whole order. */
  modal?: string;
  /** Why the real order may differ from the computed one. */
  caveats: string[];
}

export interface PageScan {
  url: string;
  viewport: QaEnvironment['viewport'];
  colorScheme: 'light' | 'dark';
  reducedMotion: boolean;
  locale?: string;
  /** `text` is only compared, never reported. */
  language?: { declared: string; text: string };
  results: A11yResult[];
  /** Rules that found nothing on the page to check. */
  notApplicable: string[];
  focus: FocusOrder;
  /** What the page contains, to choose the manual tasks. */
  present: { images: boolean; forms: boolean; dialogs: boolean; media: boolean; live: boolean };
}

export interface ScanOptions {
  /** Full addresses of same-origin frames that may be read. */
  frames: string[];
  /** Stop when the document is no longer at this full address. */
  expectUrl?: string;
  /** Exceptions only a person can grant. Selectors; matches are reported as uncertain, never as passing. */
  exceptions?: { logo?: string[]; essential?: string[] };
  /** Elements read per page before the scan stops. */
  maxElements?: number;
}

/** What the page says about the focused element. */
export interface FocusProbe extends QaElement {
  /** Computed styles of the element, then of what surrounds it: they change when a focus style applies. */
  style: string[];
  obscured: 'no' | 'partly' | 'fully' | 'unknown';
  /** Contrast of a solid author outline with the colour behind it. */
  outlineContrast?: number;
  invalid: boolean;
  /** The focus is inside a document the extension cannot read. */
  opaqueFrame: boolean;
}

export interface ElementState {
  exists: boolean;
  visible: boolean;
  hasFocus: boolean;
  /** Focus is on the element or inside it. */
  containsFocus: boolean;
  /** Focus is later in the document. */
  focusAfter: boolean;
  invalid: boolean;
}

export interface ManualTask {
  id: string;
  title: string;
  criterion: string;
  steps: string[];
  expected: string;
  /** Needs a screen reader. */
  screenReader: boolean;
}

export interface A11ySummary {
  counts: Record<QaOutcome, number>;
  advice: number;
  manualOpen: number;
  /** Never empty: automated checks cover a part of WCAG only. */
  notCovered: string[];
  statement: string;
}

export interface A11yReport {
  environment: QaEnvironment;
  results: A11yResult[];
  notApplicable: string[];
  /** `computed`: from the markup, no key was pressed. */
  focusOrder: FocusOrder & { source: 'computed' };
  manual: ManualTask[];
  summary: A11ySummary;
}
