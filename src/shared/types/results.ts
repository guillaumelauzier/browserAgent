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
export interface ResolvedElement {
  ref: string;
  role: string;
  name: string;
  tag: string;
  /** Short visible text (truncated). */
  text?: string;
  value?: string;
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
  timestamp: number;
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
  /** Focus moved somewhere other than the target itself (e.g. into a dialog). */
  focusChanged: boolean;
  /** The target (or a descendant) holds focus afterwards. */
  targetFocused: boolean;
  scrollChanged: boolean;
  /** Target element changes (state attributes). */
  targetChanged: boolean;
  targetDetached: boolean;
}

export interface PageSnapshot {
  url: string;
  title: string;
  /** Monotonic id of the document; refs are only valid for this document. */
  documentId: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; scrollHeight: number; scrollWidth: number };
  elements: ResolvedElement[];
  /** Number of interactive elements omitted because of maxElements. */
  truncated: number;
  /** Iframes the DOM layer cannot see into. */
  frames: { src: string; box: BoundingBox; sameOrigin: boolean }[];
  /** Short headings outline (page-derived, untrusted). */
  headings: string[];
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
