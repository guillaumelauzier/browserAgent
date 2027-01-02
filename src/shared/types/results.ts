import type { BrowserAction } from './actions';

export type ErrorCode =
  | 'TARGET_NOT_FOUND'
  | 'AMBIGUOUS_TARGET'
  | 'TARGET_NOT_INTERACTABLE'
  | 'TARGET_OCCLUDED'
  | 'TIMEOUT'
  | 'NAVIGATION_FAILED'
  | 'RESTRICTED_PAGE'
  | 'PERMISSION_REQUIRED'
  | 'POLICY_BLOCKED'
  | 'APPROVAL_REJECTED'
  | 'APPROVAL_STALE'
  | 'CONTENT_SCRIPT_UNAVAILABLE'
  | 'INVALID_ACTION'
  | 'TAB_NOT_FOUND'
  | 'STALE_REF'
  | 'MODEL_ERROR'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'CONSENT_REQUIRED'
  | 'TASK_NOT_FOUND'
  | 'INVALID_STATE'
  | 'AUTH_REQUIRED'
  | 'DATA_SOURCE_ERROR'
  | 'COLUMNS_CHANGED'
  | 'TAB_NOT_OWNED'
  | 'BUDGET_EXCEEDED'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface ActionError {
  code: ErrorCode;
  message: string;
  /** Whether retrying the same action unchanged could reasonably succeed. */
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface BoundingBox { x: number; y: number; width: number; height: number }

/** A serialisable description of a concrete element on the page. */
/** One option of a native <select> (#238). */
export interface SelectOption {
  text: string;
  value: string;
  selected: boolean;
  disabled: boolean;
  /** The label of its <optgroup>, if any. */
  group?: string;
}

export interface ResolvedElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  /** Short visible text (truncated). */
  text?: string;
  value?: string;
  /** A field in a query snapshot (#238): `value` is only the start of a longer value. */
  valueTruncated?: true;
  /** A <select>: the text of its selected option(s), as the user sees it (`value` is the option's value attribute) (#238). */
  selectedText?: string;
  /** A native <select> in a query snapshot (#238): its options, at most 200 (untrusted page text). */
  options?: SelectOption[];
  /** A native <select> in a query snapshot (#238): how many options it has in all. */
  optionCount?: number;
  /** A sensitive field in a query snapshot (#238): the length of its value; the value itself is never read. Also set with `valueTruncated`. */
  valueLength?: number;
  /** A form control in a query snapshot (#239): the fieldset legends and labelled groups around it, nearest first (untrusted page text). */
  sections?: string[];
  /** One of several controls with the same role and name: the row, card or section that holds only this one (#540, untrusted page text). */
  near?: string;
  type?: string;
  href?: string;
  placeholder?: string;
  disabled?: boolean;
  checked?: boolean;
  expanded?: boolean;
  editable: boolean;
  visible: boolean;
  inViewport: boolean;
  box: BoundingBox;
  /** Inside a <form>; used for risk classification. */
  inForm?: boolean;
  /** Sensitive input category (password, one-time-code, payment card). */
  sensitiveField?: 'password' | 'otp' | 'payment';
  /** The ref the model used, when that element had been re-rendered and this one was found in its place by role and name (#144). */
  reboundFrom?: string;
  /** Icon hints of a control (class names, SVG titles, sprite ids, image names), for risk checks of icon-only controls (#25). */
  icon?: string;
}

export type VerificationStatus =
  /** Expected post-condition observed. */
  | 'verified'
  /** The action ran but no expected change was observed. Treat as uncertain. */
  | 'no_observable_change'
  /** Post-condition is contradicted (e.g. input value differs). */
  | 'failed'
  /** Nothing to verify (read-only action) or action did not run. */
  | 'not_applicable';

export interface Verification {
  status: VerificationStatus;
  evidence: string[];
}

export interface ActionResult<T = unknown> {
  success: boolean;
  action: BrowserAction;
  target?: ResolvedElement;
  result?: T;
  verification: Verification;
  error?: ActionError;
  /** The owner approved this action before it ran (set by the controller; PERF-08 sends the next decision the full view). */
  approved?: true;
  timestamp: number;
  /** Elapsed time waiting for the action's approval, included in durationMs. */
  approvalWaitMs?: number;
  durationMs: number;
}

/** Changes observed in the page between two points in time. */
export interface PageChangeSummary {
  urlChanged: boolean;
  url: string;
  titleChanged: boolean;
  mutationCount: number;
  addedNodes: number;
  removedNodes: number;
  attributeChanges: number;
  /** Changes in places the page also changes by itself (#540). They are in none of the counts above: they prove nothing. */
  ownChanges?: number;
  /** Focus moved somewhere other than the target itself (e.g. into a dialog). */
  focusChanged: boolean;
  /** The target (or a descendant) holds focus afterwards. */
  targetFocused: boolean;
  scrollChanged: boolean;
  /** Target element changes (state attributes). */
  targetChanged: boolean;
  targetDetached: boolean;
}

export type FrameAccess =
  /** Its elements are in the snapshot with refs "<ref>:e…". */
  | 'read'
  /** The user has not granted the frame's origin. */
  | 'no_permission'
  /** The domain policy or a manual-only rule forbids it. */
  | 'blocked'
  /** Browser-internal or otherwise not scriptable. */
  | 'restricted'
  /** Outside the viewport (viewport snapshots), too small, too deep or over the frame cap. */
  | 'skipped'
  /** It did not answer or failed. */
  | 'unavailable';

export interface FrameInfo {
  /** The src attribute as the parent sees it (may be stale after the frame navigates). */
  src: string;
  box: BoundingBox;
  /** Same origin as its parent document. */
  sameOrigin: boolean;
  /**
   * Random token the parent's content script posted to this frame's window
   * (content side only): the frame's own content script reports the tokens
   * it received from its parent, which ties the element to Chrome's frame id.
   */
  token?: string;
  /** Chrome's frame id, set by the background once exactly one frame claimed the token. */
  frameId?: number;
  /** Set by the background. Absent: the frame was not examined (treated as unread). */
  access?: FrameAccess;
  /** Ref prefix of the frame's elements, e.g. "f5". */
  ref?: string;
  /** The frame document's own URL, once read. */
  url?: string;
  title?: string;
  reason?: string;
  /** 1 for a frame of the top document, 2 for a frame inside it, … */
  depth?: number;
}

/** A human-verification challenge seen on a page (#157). */
export type ChallengeKind = 'recaptcha' | 'hcaptcha' | 'turnstile' | 'cloudflare_interstitial' | 'interstitial';

export interface ChallengeSignal {
  kind: ChallengeKind;
  /** Names of the rules that matched (never page text). */
  evidence: string[];
  /** The person must act before the page can be used. */
  blocking: boolean;
}

/** Exact native form state approved by the owner; populated only for application review. */
export interface ApplicationFormGuard {
  pageUrl: string;
  destination: string;
  method: string;
  fingerprint: string;
}

export interface NativeApplicationForm {
  ref: string;
  guard: ApplicationFormGuard;
  target: string;
  fields: {
    ref: string;
    required: boolean;
    radioGroup?: string;
    files?: { name: string; sha256: string }[];
  }[];
}

export interface PageSnapshot {
  url: string;
  title: string;
  /** Monotonic id of the document; refs are only valid for this document. */
  documentId: string;
  /** Snapshot generation within the document (#144): refs listed here were last described in this generation. */
  generation?: number;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; scrollHeight: number; scrollWidth: number };
  elements: ResolvedElement[];
  nativeApplications?: NativeApplicationForm[];
  /** Number of interactive elements omitted because of maxElements. */
  truncated: number;
  /**
   * Embedded frames. The content script lists its own document's frames; the
   * background then tries to read each one (phase 4.3) and fills in access,
   * url and ref. Boxes are the frame's content area, in top-level viewport px.
   */
  frames: FrameInfo[];
  /** Short headings outline (page-derived, untrusted). */
  headings: string[];
  /** Visible sensitive fields in the viewport (password, one-time code, payment), all of them. Screenshots mask these. */
  sensitive?: { kind: NonNullable<ResolvedElement['sensitiveField']>; box: BoundingBox }[];
  /** A human-verification challenge on this page (#157): the agent never acts while a blocking one shows. */
  challenge?: ChallengeSignal;
  /** #346: no new scan: the held observation was checked against the page and still shows it. */
  reused?: true;
}

export interface TabInfo {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  status: 'loading' | 'complete' | 'unloaded';
  /** Whether the agent opened / is operating this tab. */
  agentControlled: boolean;
  /** Chrome's tab group ID, when the tab is in a group (chrome.tabs.Tab.groupId >= 0). */
  groupId?: number;
}

export function actionError(code: ErrorCode, message: string, retryable = false, details?: Record<string, unknown>): ActionError {
  return details ? { code, message, retryable, details } : { code, message, retryable };
}

/** Thrown internally; converted to ActionError at boundaries. */
export class AgentError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(code: ErrorCode, message: string, retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = retryable;
    if (details) this.details = details;
  }
  toActionError(): ActionError {
    return actionError(this.code, this.message, this.retryable, this.details);
  }
}

export function toActionError(err: unknown): ActionError {
  if (err instanceof AgentError) return err.toActionError();
  if (err && typeof err === 'object' && 'code' in err && 'message' in err && 'retryable' in err) {
    return err as ActionError;
  }
  const message = err instanceof Error ? err.message : String(err);
  return actionError('INTERNAL', message, false);
}

/**
 * Result of a read-only page inspection (#144). Every string comes from the
 * page and is untrusted. Links are http(s) only, without credentials or
 * token-like query parameters.
 */
export interface PageInspection {
  url: string;
  title: string;
  lang?: string;
  /** Headings, links and text were read from the main content only (#144). */
  mainOnly?: boolean;
  meta?: { description?: string; canonical?: string; ogTitle?: string; ogDescription?: string; ogSiteName?: string; ogType?: string; robots?: string };
  headings?: { level: number; text: string }[];
  links?: { text: string; href: string; sameOrigin: boolean }[];
  /** Links found beyond `maxLinks`, or skipped (not http(s), hidden, unnamed). */
  linksOmitted?: number;
  text?: string;
  textTruncated?: boolean;
}
