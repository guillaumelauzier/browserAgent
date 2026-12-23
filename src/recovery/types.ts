/**
 * Contract of the item-run recovery adapter (issue #345): runs made of many
 * independent items (crawled pages, sheet rows, issues, job submissions).
 * The rules are those of src/workflows/checkpoints.ts (#19): intent before
 * effect, settled work never repeated, an unclear outcome never repeated
 * silently. They are applied per item here, because a workflow run has one
 * step in flight and stops at the first unclear one.
 */

/** A read can be repeated freely. A write has an external effect and must happen at most once. */
export type ItemKind = 'read' | 'write';

export interface RecoveryItem<P = unknown> {
  /** Stable identity: the same work has the same id in every plan revision and after every restart. */
  id: string;
  kind: ItemKind;
  /** Exactly where the item acts (page URL, sheet + row key, repository, job posting). Compared as a whole. */
  destination: string;
  /** Fingerprint of what is read or sent (`promptFingerprint`). The payload itself is never stored. */
  contentDigest: string;
  /** Fingerprint of the target when the plan was made. Checked again right before a write. */
  targetVersion?: string;
  /** Items earlier in the plan that must be confirmed first. */
  after?: readonly string[];
  payload: P;
}

export const isRead = (item: { kind: ItemKind }): boolean => item.kind === 'read';

export interface RecoveryPlan<P = unknown> {
  runId: string;
  projectId: string;
  /** Changes whenever the approved plan changes. */
  revision: string;
  /** The account the items were approved for. */
  account: string;
  items: ReadonlyArray<RecoveryItem<P>>;
}

/** Proof that a write landed. It counts only for the same destination, account and content. */
export interface WriteReceipt {
  id: string;
  destination: string;
  account: string;
  contentDigest?: string;
}

/** Recorded before the side effect. Describes what was sent, whatever the plan says later. */
export interface WriteIntent {
  itemId: string;
  /** Same for every attempt of this item: use it as an idempotency key or marker the destination can be searched for. */
  key: string;
  attempt: number;
  planRevision: string;
  destination: string;
  account: string;
  contentDigest: string;
  targetVersion?: string;
  fencingToken: number;
  at: number;
}

export type ReconcileAnswer =
  | { landed: 'yes'; receipt: WriteReceipt }
  /** `proof`: what was looked at that rules the write out. Without it, or for another destination or account, the answer counts as unknown. */
  | { landed: 'no'; destination: string; account: string; proof: string }
  | { landed: 'unknown'; reason: string };

/**
 * pending: not done (new, or proven not to have happened). submitting: the
 * intent is stored, the outcome is not. uncertain: it may have happened, not
 * yet reconciled. held: only a person can decide. confirmed, failed and
 * skipped are settled.
 */
export type ItemState = 'pending' | 'submitting' | 'uncertain' | 'held' | 'confirmed' | 'failed' | 'skipped';

export type HoldReason =
  | 'outcome_unknown'
  /** The receipt names another destination, account or content. */
  | 'receipt_mismatch'
  /** Nothing was sent: the target is no longer what the plan was made for. */
  | 'content_changed'
  /** An earlier version of this item was sent, and the plan now says something else. */
  | 'plan_changed';

/** One attempt. Outcome names and meaning follow the run evidence contract (#337). */
export interface ItemAttempt {
  /** 1, 2, … in order. */
  attempt: number;
  startedAt: number;
  endedAt?: number;
  /** `not_performed`: known not to have had an effect. For a write, only that allows another attempt. */
  outcome: 'running' | 'done' | 'not_performed' | 'failed' | 'uncertain';
  errorCode?: string;
  receipt?: WriteReceipt;
  /** What settled an uncertain outcome, observed after the attempt. */
  settled?: { at: number; by: 'reconciliation' | 'person'; note: string };
}

export interface ItemRecord {
  key: string;
  runId: string;
  itemId: string;
  index: number;
  kind: ItemKind;
  destination: string;
  contentDigest: string;
  targetVersion?: string;
  state: ItemState;
  /** Attempts started, ever. Never goes down. */
  attempt: number;
  attempts: ItemAttempt[];
  /** Attempts that do not count towards the limit (interrupted, or before a person's decision). */
  uncounted: number;
  reconcileFailures: number;
  /** Not before this time (backoff). */
  notBefore?: number;
  intent?: WriteIntent;
  receipt?: WriteReceipt;
  /** Value a read returned. */
  result?: unknown;
  hold?: { reason: HoldReason; message: string; observedVersion?: string };
  /** A changed target version a person accepted. */
  acceptedVersion?: string;
  error?: { code: string; message: string };
  settledBy?: 'run' | 'reconciliation' | 'person' | 'plan';
  updatedAt: number;
}

/** login, challenge (CAPTCHA, 2FA) or permission: a person does it by hand; it is never automated. */
export type HandoffKind = 'login' | 'challenge' | 'permission';
export interface Handoff {
  kind: HandoffKind;
  itemId?: string;
  message: string;
  at: number;
}

/** Something the run opened itself. `session` scopes ids that are only valid within one browser session. */
export interface OwnedResource {
  type: string;
  id: string;
  session: string;
}

export type RunStatus = 'running' | 'paused' | 'handoff' | 'completed' | 'cancelled';
export type PauseReason = 'person' | 'restart' | 'plan_changed' | 'account_changed' | 'needs_person';

export interface RestartInfo {
  count: number;
  at: number;
  /** From opening the run to being ready to continue, interrupted items reconciled. */
  durationMs: number;
  /** Items that were already settled and are not done again. */
  alreadySettled: number;
  /** Writes whose outcome was open when the worker stopped. */
  interrupted: number;
}

export interface RunRecord {
  id: string;
  schemaVersion: number;
  projectId: string;
  account: string;
  planRevision: string;
  planDigest: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  message?: string;
  handoff?: Handoff;
  /** The destination asked the whole run to wait (Retry-After). */
  notBefore?: number;
  resources: OwnedResource[];
  restart?: RestartInfo;
  createdAt: number;
  updatedAt: number;
}

export interface UnresolvedItem {
  itemId: string;
  destination: string;
  state: ItemState;
  attempt: number;
  /** Why it needs attention. `blocked`: an item it depends on is not confirmed and will not be. */
  why: HoldReason | 'uncertain' | 'failed' | 'blocked';
  message: string;
}

export interface RecoveryReport {
  runId: string;
  projectId: string;
  planRevision: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  message?: string;
  handoff?: Handoff;
  counts: Record<ItemState, number>;
  total: number;
  /** Confirmed by this worker since it opened the run. */
  completedNow: number;
  /** Settled before this worker opened the run, so not done again. */
  skippedAlreadyDone: number;
  unresolved: UnresolvedItem[];
  /** Nothing can start before this time: schedule an alarm and open the run again. */
  nextAttemptAt?: number;
  restart?: RestartInfo;
  /** Owned resources that could not be released. */
  unreleased: OwnedResource[];
}
