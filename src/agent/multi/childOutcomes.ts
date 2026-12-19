/**
 * Child outcomes for delegation (M10 rollout gate 3, issue #11). Pure policy;
 * the simulation applies it.
 *
 * (a) Failures. A child reports a failure with its M8 classification
 *     (src/agent/recovery/failureTaxonomy.ts). The parent never trusts the
 *     reported tier or retry safety: the tier is looked up from the class, an
 *     `uncertain_effect` class always means a possible effect, and a possible
 *     effect is never retry-safe. Then ADR-014 D2 is applied to the CLASSIFIED
 *     failure (`childFailureDisposition`):
 *       - possible effect → `uncertain`: never retried; the child pauses, the
 *         resources it may have written are quarantined and a person decides;
 *       - policy or approval denial → `denied`: never retried (the same task
 *         cannot be delegated again by that parent); the role policy applies;
 *       - deterministic tier, retry-safe, nothing happened → `retry` within the
 *         child's own budget and the M8 retry limit; the child keeps running;
 *       - anything else (replannable, escalation tier, exhausted retries) →
 *         `role_policy`: the child fails and the parent applies the role's
 *         D2 policy (`fail` or `escalate`).
 *
 * (b) Results. What a child returns to its parent is a claim, not a fact. It
 *     is stored as an M9 memory record (src/storage/memory) built by
 *     `createRecord`, so it is always a hypothesis, with provenance naming the
 *     child, its role, its task, its evidence references and when it was
 *     captured, and `verified: false`. Only the receiving parent can verify it,
 *     with M9 verification evidence, and only a trusted (verified) record can
 *     be promoted.
 */
import { FAILURE_CLASSES, recoveryTierOf, type EffectCertainty, type FailureClass, type FailureClassification, type RecoveryTier } from '../recovery/failureTaxonomy';
import type { MemoryKind, MemoryProvenance, MemoryRecord, NewMemoryRecord, RetentionPolicy } from '../../storage/memory/types';
import type { AgentId, Outcome } from './types';

/** What a child reports: the M8 classification of its failure (tier and message are not trusted or needed). */
export type ReportedFailure = Pick<FailureClassification, 'class' | 'effect' | 'retrySafe' | 'code'>;

/** A failure as the parent sees it after normalization. */
export interface ChildFailure {
  class: FailureClass;
  tier: RecoveryTier;
  effect: EffectCertainty;
  retrySafe: boolean;
  code: string;
}

export type ChildFailureDisposition = 'retry' | 'uncertain' | 'denied' | 'role_policy';

/** One classified failure of an agent, kept on the node in order. */
export interface ChildFailureRecord extends ChildFailure {
  disposition: ChildFailureDisposition;
  at: number;
}

/**
 * Policy and approval denials. Repeating the same work cannot change the
 * answer, and doing so would route around the user's decision.
 */
export const DENIAL_CLASSES: readonly FailureClass[] = ['policy', 'permission', 'user_decision', 'stale_approval'];

/** Dispositions after which the parent may not delegate the same task again. */
export const NON_RETRYABLE_DISPOSITIONS: readonly ChildFailureDisposition[] = ['uncertain', 'denied'];

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Validates a reported classification and recomputes everything the parent must not take on trust. */
export function normalizeChildFailure(input: unknown): Outcome<ChildFailure> {
  const bad = (message: string): Outcome<ChildFailure> => ({ ok: false, refusal: { code: 'INVALID_INPUT', message } });
  if (typeof input !== 'object' || input === null) return bad('A classified failure is required.');
  const f = input as Partial<ReportedFailure>;
  if (typeof f.class !== 'string' || !(FAILURE_CLASSES as readonly string[]).includes(f.class)) return bad(`Unknown failure class "${String(f.class)}".`);
  if (f.effect !== 'none' && f.effect !== 'possible') return bad('Failure effect must be none or possible.');
  if (typeof f.retrySafe !== 'boolean') return bad('Failure retrySafe must be a boolean.');
  if (typeof f.code !== 'string' || !CODE.test(f.code)) return bad('Failure code must be an error code.');
  const effect: EffectCertainty = f.class === 'uncertain_effect' || f.effect === 'possible' ? 'possible' : 'none';
  return { ok: true, value: { class: f.class, tier: recoveryTierOf(f.class), effect, retrySafe: f.retrySafe && effect === 'none', code: f.code } };
}

export interface RetryContext {
  /** Retries already granted to this child. */
  retries: number;
  /** M8 `DEFAULT_RECOVERY_LIMITS.maxRetries` unless configured. */
  maxRetries: number;
  /** Actions the child can still spend itself; a retry needs at least one. */
  remainingActions: number;
}

/** ADR-014 D2 applied to a classified child failure. Order matters: an uncertain effect wins over everything. */
export function childFailureDisposition(f: ChildFailure, ctx: RetryContext): ChildFailureDisposition {
  if (f.effect === 'possible') return 'uncertain';
  if (DENIAL_CLASSES.includes(f.class)) return 'denied';
  if (f.tier === 'deterministic' && f.retrySafe && ctx.retries < ctx.maxRetries && ctx.remainingActions > 0) return 'retry';
  return 'role_policy';
}

/** What a child submits as a result. Anything else it might claim (such as being verified) is ignored. */
export interface ChildResultInput {
  id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  /** Local references (snapshot, citation or step ids) the child offers as support; not proof. */
  evidenceRefs: readonly string[];
}

/**
 * M9-compatible provenance of a child result. It extends `MemoryProvenance`
 * (`source: 'agent'`, `actor` = child id, `ref` = task, `capturedAt`), so it
 * can be stored as memory provenance as is. It is fixed when the result is
 * reported, and it always says `verified: false`: verification is recorded on
 * the record, by the parent, never by the child.
 */
export interface ChildResultProvenance extends MemoryProvenance {
  source: 'agent';
  actor: AgentId;
  ref: string;
  childId: AgentId;
  roleId: string;
  task: string;
  /** The agent the result was returned to: the only one that may verify or promote it. */
  recipient: AgentId;
  evidenceRefs: string[];
  verified: false;
}

/** A child result held by the delegation tree. */
export interface DelegatedResult {
  provenance: ChildResultProvenance;
  /** M9 record built by `createRecord` (projectId = the tree's root id); hypothesis until the recipient verifies it. */
  record: MemoryRecord;
  promotedAt?: number;
}

/** The plain M9 provenance (what `createRecord` stores) of a child result. */
export function toMemoryProvenance(p: ChildResultProvenance): MemoryProvenance {
  return { source: p.source, actor: p.actor, ref: p.ref, capturedAt: p.capturedAt };
}

/** Input for the M9 memory store when a promoted result is persisted (gate 4). */
export function toNewMemoryRecord(r: DelegatedResult, projectId: string, retention: RetentionPolicy): NewMemoryRecord {
  return { projectId, kind: r.record.kind, title: r.record.title, content: r.record.content, tags: [...r.record.tags], provenance: toMemoryProvenance(r.provenance), retention };
}
