/**
 * Typed contracts for specialized multi-agent orchestration (M10, issue #11).
 *
 * Design-first: these types and the deterministic in-memory simulation in
 * this folder are NOT wired into the extension runtime. They pin down the
 * invariants a future runtime must keep (see docs/MULTI-AGENT-ORCHESTRATION.md):
 *
 *  - a child agent never holds a capability its parent lacks;
 *  - budgets are reserved from the parent and conserved across the tree;
 *  - shared resources are held through expiring, fenced leases with
 *    deterministic conflict arbitration;
 *  - a failed child propagates to its parent, and cancellation cascades.
 *
 * Everything is plain data with an injected clock so a run can be replayed.
 */
import type { ActionType } from '../../shared/types/actions';
import type { ExecutionMode } from '../../shared/types/settings';
import type { ChildFailureRecord } from './childOutcomes';

/** Opaque, stable agent identifier (never derived from array position). */
export type AgentId = string;

/**
 * Side-effect classes, ordered by blast radius. A grant lists the classes an
 * agent may cause; `external.write` (Sheets, Drive, chat sends) and `spend`
 * (paid provider usage) always stay behind the existing approval gates.
 */
export const EFFECT_CLASSES = ['read', 'browser.write', 'external.write', 'spend'] as const;
export type EffectClass = (typeof EFFECT_CLASSES)[number];

/** Execution modes from least to most autonomous; a child may only move left. */
export const EXECUTION_MODE_RANK: Readonly<Record<ExecutionMode, number>> = {
  assisted: 0,
  supervised: 1,
  autonomous: 2,
};

/**
 * What an agent may do. Every field is an upper bound; delegation can only
 * narrow it (see capabilities.ts `checkDelegatedGrant`).
 */
export interface CapabilityGrant {
  /** Browser tools the agent may call. */
  tools: readonly ActionType[];
  /** Side effects the agent may cause. */
  effects: readonly EffectClass[];
  /**
   * Domain patterns (same syntax as workflow allowedDomains). `undefined`
   * means "no additional restriction beyond the global domain policy"; an
   * empty array means "no site at all".
   */
  domains?: readonly string[];
  /** Tabs the agent may lease. */
  tabs: readonly number[];
  /** Other shared resource keys (e.g. `sheet:<synthetic-id>`) it may lease. */
  resources: readonly string[];
  /** Approval mode; never more autonomous than the parent's. */
  executionMode: ExecutionMode;
  /** How many further levels this agent may delegate (0 = leaf). */
  maxDelegationDepth: number;
  /** How many children this agent may have at once. */
  maxChildren: number;
}

/** A named specialization: a default grant plus what the role is for. */
export interface AgentRole {
  id: string;
  description: string;
  /** Upper bound for any agent created in this role. */
  grant: CapabilityGrant;
  /** What happens to this agent when one of its children fails. */
  onChildFailure: ChildFailurePolicy;
  /**
   * What an agent of this role may do itself, as opposed to what it may hand
   * to children. A coordinator holds write tools and effects in its grant only
   * so it can delegate them (grants can only narrow); `self` keeps it from
   * using them directly. `undefined` = the whole grant.
   */
  self?: { tools?: readonly ActionType[]; effects?: readonly EffectClass[] };
  /**
   * The policy a parent applies when a child of this role fails, overriding
   * the parent's `onChildFailure`. `whenRequired` applies instead when the
   * delegation marked the child as required for the parent's step (ADR-014 D2).
   */
  asChild?: { onFailure: ChildFailurePolicy; whenRequired?: ChildFailurePolicy };
  /** At most this many resource keys (besides tabs) in an agent's grant. */
  maxResources?: number;
  /**
   * At most one live agent of any exclusive role may hold a given resource
   * key in its grant (ADR-014 D3: one writer per external resource).
   */
  exclusiveResources?: boolean;
  /**
   * Arbitration priority, set by code from the role (ADR-014 D5). When a role
   * has one, the priority in a lease request is ignored.
   */
  priority?: number;
}

/**
 * `fail`: the parent fails too (cancelling its other children) and the
 * failure keeps propagating. `escalate`: the parent pauses in
 * `awaiting_user`, keeping the existing "ask the user" recovery boundary.
 */
export type ChildFailurePolicy = 'fail' | 'escalate';

/** Countable budget dimensions, mirroring AgentLimits per task. */
export interface Budget {
  actions: number;
  modelCalls: number;
  activeMs: number;
}
export const BUDGET_KEYS = ['actions', 'modelCalls', 'activeMs'] as const satisfies readonly (keyof Budget)[];

export type AgentStatus = 'running' | 'awaiting_user' | 'completed' | 'failed' | 'cancelled';
export const TERMINAL_AGENT_STATUSES: readonly AgentStatus[] = ['completed', 'failed', 'cancelled'];

export interface BudgetLedger {
  /** Granted to this agent when it was created (reserved from its parent). */
  granted: Budget;
  /** Consumed by this agent itself. */
  spent: Budget;
  /** Currently reserved for non-terminal children (sum of their `granted`). */
  reserved: Budget;
  /** Total consumed by finished children (and their subtrees). */
  childSpent: Budget;
}

export interface AgentNode {
  id: AgentId;
  parentId?: AgentId;
  roleId: string;
  depth: number;
  grant: CapabilityGrant;
  onChildFailure: ChildFailurePolicy;
  status: AgentStatus;
  budget: BudgetLedger;
  children: AgentId[];
  /** Why the agent ended or paused (synthetic, never page content). */
  reason?: string;
  /** Failed agents from the originating failure up to and including this agent. */
  failureCause?: AgentId[];
  /** Policy the parent applies if this agent fails (from its role's `asChild`); else the parent's `onChildFailure`. */
  failurePolicy?: ChildFailurePolicy;
  /** Code-assigned label of the work delegated to this agent (gate 3); results carry it as provenance. */
  task?: string;
  /** Classified (M8) failures this agent reported, in order (gate 3). */
  failures?: ChildFailureRecord[];
}

/** A shared resource key: `tab:<id>` or a granted resource key. */
export type ResourceKey = string;

export interface Lease {
  resource: ResourceKey;
  holder: AgentId;
  /** Monotonic per resource; actions must present the current token. */
  fence: number;
  acquiredAt: number;
  expiresAt: number;
}

export interface LeaseRequest {
  resource: ResourceKey;
  agentId: AgentId;
  /** Higher wins in arbitration; ties break on depth, then id. */
  priority: number;
  ttlMs: number;
}

export type RefusalCode =
  | 'UNKNOWN_AGENT'
  | 'AGENT_TERMINAL'
  | 'PERMISSION_EXPANSION'
  | 'DELEGATION_LIMIT'
  | 'BUDGET_EXCEEDED'
  | 'LEASE_CONFLICT'
  | 'LEASE_NOT_HELD'
  | 'STALE_FENCE'
  | 'NOT_GRANTED'
  | 'CHILDREN_ACTIVE'
  | 'UNCERTAIN_PENDING'
  | 'NOT_RETRYABLE'
  | 'UNVERIFIED'
  | 'INVALID_INPUT';

/**
 * A command whose intent was durably logged but whose outcome was not (the
 * worker stopped in between). It was re-applied conservatively on restart:
 * budget charged, fence consumed, child created. Every agent it touched is
 * paused and every resource it touched is quarantined (no lease, renewal or
 * new fence) until a person resolves it. It is never retried automatically.
 */
export interface UncertainRecord {
  seq: number;
  commandType: string;
  /** Agents the command created, leased for or acted as, sorted. */
  agents: AgentId[];
  /** Resources it leased or acted on, sorted. */
  resources: ResourceKey[];
  /** Last fence issued per resource when it became uncertain; no newer fence may exist until resolved. */
  fences: Record<ResourceKey, number>;
  /** Synthetic explanation for the user. */
  message: string;
}

export interface Refusal {
  code: RefusalCode;
  message: string;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; refusal: Refusal };
