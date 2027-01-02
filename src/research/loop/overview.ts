/**
 * Research control centre (master assignment workstream H): one read-only
 * overview of every research loop and project, derived only from durable
 * records (projects, rounds, assignments, turns), the pool registry, live
 * conversation leases and the shared scheduler's cooldowns.
 *
 * Nothing here touches a page or changes state. The overview never carries a
 * conversation URL, a conversation key, a Drive or Sheets ID or prompt text:
 * project and researcher names are local data and may be shown in the local UI.
 */
import { capability } from './capabilities';
import { resolvedForBarrier } from './orchestrationLink';
import { LOOP_AGENTS, SESSION_LABEL, type AssignmentStatus, type ChatTurn, type LoopAssignment, type LoopPhase, type LoopProjectDetail, type LoopRound, type LoopStatus } from './types';
import type { ConversationLease } from '../orchestration/leases';
import { conversationKeyOf, type RegistryProject, type RosterEntry } from '../orchestration/registry';
import { activeCooldown, type SchedulerState } from '../orchestration/scheduler';

export type ResearcherStatus = 'idle' | 'assigned' | 'writing' | 'replied' | 'verified' | 'blocked';

export interface ResearcherOverview {
  /** Stable researcher ID (pool), or the agent key of a two-agent loop. Never a conversation key. */
  id: string;
  label: string;
  provider: string;
  required: boolean;
  status: ResearcherStatus;
  /** The current assignment's status, when it has one. */
  assignmentStatus?: AssignmentStatus;
  /** New messages are held until then (usage limit or scheduler cooldown). */
  cooldownUntil?: number;
  cooldownScope?: 'provider' | 'account' | 'conversation' | 'capability';
  /** The live conversation lease, when known. */
  leaseExpiresAt?: number;
  /** Why it is blocked, when it is (bounded, links removed). */
  problem?: string;
  /** It is writing, but its page has shown nothing new since then (./stall.ts). A warning, not a block. */
  quietSince?: number;
}

export type ApprovalKind = 'awaiting_user' | 'session_attention' | 'uncertain_turn' | 'proposed_config' | 'rollover_approval' | 'plan_approval' | 'provider_confirmation';

/** Anything waiting on the owner, in a generic shape so new kinds need no new UI. */
export interface PendingApproval {
  kind: ApprovalKind;
  label: string;
}

export interface GateOverview {
  state: 'open' | 'closed' | 'not_configured' | 'not_started';
  problems: number;
  /** When the gate was last evaluated (register: last read), if known. */
  lastReadAt?: number;
}

export interface BlockedItem {
  kind: 'session' | 'assignment' | 'project';
  label: string;
  state: string;
  problem?: string;
}

export interface ProjectOverview {
  id: string;
  name: string;
  linked: boolean;
  status: LoopStatus;
  phase: LoopPhase;
  /** Current wave (pool) or round (two-agent loop). */
  wave?: { seq: number; label?: string; state: string; total: number; completed: number };
  coordinator: { generation: number; rollover: 'none' | 'proposed' | 'in_progress' };
  researchers: ResearcherOverview[];
  gates: { delivery: GateOverview; register: GateOverview };
  blockerReason?: string;
  approvals: PendingApproval[];
  blocked: BlockedItem[];
  /** Local opt-in: owner alerts may name this project (off by default). */
  notifyWithName: boolean;
  lastActivityAt: number;
}

export interface LoopOverview {
  at: number;
  projects: ProjectOverview[];
  approvals: (PendingApproval & { projectId: string; projectName: string })[];
  blocked: (BlockedItem & { projectId: string; projectName: string })[];
  counts: { running: number; paused: number; needsOwner: number; total: number };
}

/** Everything one project's row is derived from. Only `detail` is required. */
export interface ProjectOverviewInput {
  detail: LoopProjectDetail;
  /** Linked loops: the researcher-pool registry project (labels, active generation). */
  pool?: RegistryProject;
  /** The active coordinator generation, when the caller knows it better than the project record. */
  coordinatorGeneration?: number;
  notifyWithName?: boolean;
}

/** Live, shared state: read once for all projects. */
export interface OverviewContext {
  leases?: readonly ConversationLease[];
  scheduler?: Pick<SchedulerState, 'cooldowns' | 'blockedAgents'>;
}

const MAX_TEXT = 200;

/** Owner-facing text without links: page and error text is untrusted and may carry a conversation address. */
export function safeText(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = s
    .replace(/\b(?:https?|ftp|chrome-extension):\/\/\S+/gi, '[link]')
    .replace(/\b[\w.-]+\.(?:com|ai|org|net|io|google)\/\S*/gi, '[link]')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t;
}

const WRITING: readonly AssignmentStatus[] = ['prompt_submitted', 'research_in_progress'];
const REPLIED: readonly AssignmentStatus[] = ['waiting_for_publication', 'publication_reported'];
const VERIFIED: readonly AssignmentStatus[] = ['publication_verified', 'completed'];
export const FAILED_ASSIGNMENT: readonly AssignmentStatus[] = ['failed', 'timed_out', 'auth_required', 'manual_intervention'];
const FAILED_TURN: readonly ChatTurn['state'][] = ['blocked', 'failed', 'timed_out'];

function statusOf(a: LoopAssignment | undefined): ResearcherStatus {
  if (!a) return 'idle';
  if (FAILED_ASSIGNMENT.includes(a.status)) return 'blocked';
  if (VERIFIED.includes(a.status)) return 'verified';
  if (REPLIED.includes(a.status)) return 'replied';
  if (WRITING.includes(a.status)) return 'writing';
  return 'assigned';
}

const latest = <T extends { updatedAt: number }>(xs: readonly T[]): T | undefined => [...xs].sort((a, b) => a.updatedAt - b.updatedAt).at(-1);

function currentRound(d: LoopProjectDetail): LoopRound | undefined {
  return d.rounds.find((r) => r.id === d.project.currentRoundId);
}

/**
 * Per-researcher status of a loop: a linked loop's pool researchers (from the
 * current wave's frozen roster, else the pool's enabled researchers), or a
 * two-agent loop's enabled agents. Leases and scheduler cooldowns are added
 * when `ctx` has them; otherwise the lease recorded on the assignment is used.
 */
export function deriveResearchers(d: LoopProjectDetail, now: number, pool?: RegistryProject, ctx: OverviewContext = {}): ResearcherOverview[] {
  const p = d.project;
  const round = currentRound(d);
  const current = round ? d.assignments.filter((a) => a.roundId === round.id) : [];
  if (p.orchestration) {
    const poolId = p.orchestration.registryProjectId;
    const labelOf = (id: string) => pool?.researchers.find((r) => r.id === id)?.label ?? current.find((a) => a.exact?.researcherId === id)?.exact?.researcherLabel ?? id;
    const roster: Pick<RosterEntry, 'agentId' | 'provider' | 'required' | 'conversationKey'>[] =
      round?.wave?.roster.agents.map((a) => ({ ...a })) ??
      (pool?.researchers ?? [])
        .filter((r) => r.enabled && r.conversationUrl)
        .map((r) => ({ agentId: r.id, provider: r.provider, required: r.required, conversationKey: conversationKeyOf(r.conversationUrl) ?? '' }));
    return roster.map((r) => {
      const a = latest(current.filter((x) => (x.v2?.agentId ?? x.exact?.researcherId) === r.agentId));
      const out: ResearcherOverview = { id: r.agentId, label: labelOf(r.agentId), provider: r.provider, required: r.required, status: statusOf(a) };
      if (a) out.assignmentStatus = a.status;
      const blocked = ctx.scheduler?.blockedAgents.find((b) => b.projectId === poolId && b.agentId === r.agentId);
      const turn = a && latest(d.turns.filter((t) => a.turnIds.includes(t.id)));
      if (blocked) {
        out.status = 'blocked';
        out.problem = safeText(blocked.reason)!;
      } else if (turn && FAILED_TURN.includes(turn.state) && out.status !== 'verified') {
        out.status = 'blocked';
        if (turn.error) out.problem = safeText(turn.error)!;
      } else if (out.status === 'blocked' && a?.error) out.problem = safeText(a.error)!;
      if (out.status === 'writing' && turn?.watch?.stalledAt !== undefined) out.quietSince = turn.watch.at;
      const key = r.conversationKey || a?.v2?.conversationKey || conversationKeyOf(turn?.url);
      const cd = key && ctx.scheduler ? activeCooldown(ctx.scheduler, key, r.provider, now) : undefined;
      if (cd) {
        out.cooldownUntil = cd.until;
        out.cooldownScope = cd.scope;
      }
      const lease = ctx.leases ? ctx.leases.find((l) => l.projectId === poolId && l.agentId === r.agentId && l.expiresAt > now) : a?.v2?.lease && !a.v2.finished && a.v2.lease.expiresAt > now ? a.v2.lease : undefined;
      if (lease) out.leaseExpiresAt = lease.expiresAt;
      return out;
    });
  }
  return LOOP_AGENTS.filter((k) => p.config.agents[k].enabled).map((k) => {
    const a = latest(current.filter((x) => x.agent === k));
    const out: ResearcherOverview = { id: k, label: SESSION_LABEL[k], provider: k, required: true, status: statusOf(a) };
    if (a) out.assignmentStatus = a.status;
    const turn = latest(d.turns.filter((t) => t.session === k));
    if (turn && FAILED_TURN.includes(turn.state) && out.status !== 'verified' && (!a || a.turnIds.includes(turn.id))) {
      out.status = 'blocked';
      if (turn.error) out.problem = safeText(turn.error)!;
    } else if (out.status === 'blocked' && a?.error) out.problem = safeText(a.error)!;
    if (out.status === 'writing' && turn?.watch?.stalledAt !== undefined && (!a || a.turnIds.includes(turn.id))) out.quietSince = turn.watch.at;
    const quota = capability(p, k, 'quota');
    if (quota.state === 'blocked' && quota.until && quota.until > now) {
      out.cooldownUntil = quota.until;
      out.cooldownScope = 'capability';
    }
    return out;
  });
}

function gatesOf(d: LoopProjectDetail, round: LoopRound | undefined): ProjectOverview['gates'] {
  const p = d.project;
  const current = round ? d.assignments.filter((a) => a.roundId === round.id) : [];
  let delivery: GateOverview;
  if (!round || !current.length) delivery = { state: 'not_started', problems: 0 };
  else {
    const open = p.orchestration ? current.every(resolvedForBarrier) : current.every((a) => a.status === 'completed');
    delivery = { state: open ? 'open' : 'closed', problems: current.filter((a) => FAILED_ASSIGNMENT.includes(a.status)).length };
    const at = Math.max(0, ...current.map((a) => a.verification.lastAt ?? 0));
    if (at) delivery.lastReadAt = at;
  }
  let register: GateOverview;
  const gate = round?.wave?.gate;
  const rec = round?.reconciliation;
  if (p.orchestration) register = gate ? { state: gate.open ? 'open' : 'closed', problems: gate.problems.length, lastReadAt: gate.at } : { state: 'not_started', problems: 0 };
  else if (!p.config.deliveryGate?.register) register = { state: 'not_configured', problems: 0 };
  else register = rec ? { state: rec.ok ? 'open' : 'closed', problems: rec.problems.length, lastReadAt: rec.at } : { state: 'not_started', problems: 0 };
  return { delivery, register };
}

/** Pending owner decisions of one project. Labels are generic or bounded page text without links. */
export function pendingApprovals(d: LoopProjectDetail): PendingApproval[] {
  const p = d.project;
  const out: PendingApproval[] = [];
  if (p.status === 'awaiting_user') out.push({ kind: 'awaiting_user', label: safeText(p.blockedReason) ?? 'The loop waits for you.' });
  if (p.attentionHold) out.push({ kind: 'session_attention', label: `${p.attentionHold.sessions.length || 1} conversation(s) need you (sign-in, CAPTCHA or another page).` });
  for (const t of d.turns.filter((x) => x.state === 'uncertain')) {
    const who = t.session === 'coordinator' ? 'Coordinator' : t.researcherId ? `Researcher ${t.researcherId}` : SESSION_LABEL[t.session];
    out.push({ kind: 'uncertain_turn', label: `${who}: a message may or may not have been sent. Check the conversation and confirm.` });
  }
  if (p.proposed) out.push({ kind: 'proposed_config', label: 'The coordinator proposed conversations or a Drive folder: accept or reject them.' });
  if (p.coordinatorProposal || p.orchestration?.rolloverProposal) out.push({ kind: 'rollover_approval', label: 'The coordinator conversation is full: approve a coordinator rollover.' });
  // The latest reply page of each conversation: a deep-research plan or a provider question waits for the owner.
  const seen = new Set<string>();
  for (const t of [...d.turns].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = t.researcherId ?? t.session;
    if (seen.has(key)) continue;
    seen.add(key);
    const state = t.replyPage?.state as string | undefined;
    const who = t.researcherId ?? SESSION_LABEL[t.session];
    if (state === 'plan_awaiting_approval') out.push({ kind: 'plan_approval', label: `${who}: a deep-research plan waits for your approval in the conversation.` });
    else if (state === 'confirmation_requested') out.push({ kind: 'provider_confirmation', label: `${who}: the provider asks you to confirm an operation.` });
  }
  return out;
}

function blockedItems(d: LoopProjectDetail, researchers: readonly ResearcherOverview[]): BlockedItem[] {
  const p = d.project;
  const out: BlockedItem[] = [];
  if (p.status === 'failed') out.push({ kind: 'project', label: 'Loop', state: 'failed', ...(safeText(p.blockedReason) && { problem: safeText(p.blockedReason)! }) });
  // A deliberate switch from Structured setup to Exact detaches a legacy
  // pre-wave setup. Its proven-unsent failure is historical, not a current
  // blocker. Do not hide active or uncertain sends (even an older attempt).
  const coord = latest(d.turns.filter((t) => t.session === 'coordinator' &&
    !(p.config.protocol === 'exact' && !t.roundId && t.id !== p.pendingTurnId &&
      (t.kind === 'init' || t.kind === 'correction') && FAILED_TURN.includes(t.state) &&
      t.submittedAt === undefined && !t.ack && t.attemptLog?.length && t.attempts <= t.attemptLog.length && t.attemptLog.every((a) => a.outcome === 'not_sent'))));
  if (coord && FAILED_TURN.includes(coord.state)) out.push({ kind: 'session', label: 'Coordinator', state: coord.state, ...(safeText(coord.error) && { problem: safeText(coord.error)! }) });
  for (const r of researchers.filter((x) => x.status === 'blocked')) out.push({ kind: 'session', label: r.label, state: r.assignmentStatus ?? 'blocked', ...(r.problem && { problem: r.problem }) });
  return out;
}

/** One project's row of the control centre. */
export function deriveProjectOverview(input: ProjectOverviewInput, now: number, ctx: OverviewContext = {}): ProjectOverview {
  const d = input.detail;
  const p = d.project;
  const round = currentRound(d);
  const current = round ? d.assignments.filter((a) => a.roundId === round.id) : [];
  const researchers = deriveResearchers(d, now, input.pool, ctx);
  const generation = input.coordinatorGeneration ?? input.pool?.coordinator.active.generation ?? p.coordinatorGeneration ?? 1;
  const inProgress = (p.orchestration?.rollover && !p.orchestration.rollover.settled) || (p.coordinatorRollover && !['activated', 'rolled_back'].includes(p.coordinatorRollover.state));
  const proposed = !!(p.coordinatorProposal || p.orchestration?.rolloverProposal);
  const waveLabel = round?.wave?.waveId ?? round?.researchId;
  return {
    id: p.id,
    name: p.config.projectName,
    linked: !!p.orchestration,
    status: p.status,
    phase: p.phase,
    ...(round && {
      wave: {
        seq: round.round ?? round.wave?.wave ?? round.seq,
        ...(waveLabel && { label: waveLabel }),
        state: round.state,
        total: current.length,
        completed: current.filter((a) => a.status === 'completed').length,
      },
    }),
    coordinator: { generation, rollover: inProgress ? 'in_progress' : proposed ? 'proposed' : 'none' },
    researchers,
    gates: gatesOf(d, round),
    ...(safeText(p.blockedReason) && (p.status === 'awaiting_user' || p.status === 'paused' || p.status === 'failed') && { blockerReason: safeText(p.blockedReason)! }),
    approvals: pendingApprovals(d),
    blocked: blockedItems(d, researchers),
    notifyWithName: input.notifyWithName === true,
    lastActivityAt: Math.max(p.updatedAt, ...d.turns.map((t) => t.updatedAt), ...d.events.map((e) => e.at)),
  };
}

const ORDER: Record<LoopStatus, number> = { awaiting_user: 0, failed: 1, running: 2, paused: 3, draft: 4, stopped: 5, completed: 6 };

/** Every project, the ones needing the owner first, with approvals and blocked work gathered across projects. */
export function deriveOverview(inputs: readonly ProjectOverviewInput[], now: number, ctx: OverviewContext = {}): LoopOverview {
  const projects = inputs.map((i) => deriveProjectOverview(i, now, ctx)).sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.lastActivityAt - a.lastActivityAt);
  return {
    at: now,
    projects,
    approvals: projects.flatMap((p) => p.approvals.map((a) => ({ ...a, projectId: p.id, projectName: p.name }))),
    blocked: projects.flatMap((p) => p.blocked.map((b) => ({ ...b, projectId: p.id, projectName: p.name }))),
    counts: {
      running: projects.filter((p) => p.status === 'running').length,
      paused: projects.filter((p) => p.status === 'paused').length,
      needsOwner: projects.filter((p) => p.approvals.length > 0 || p.status === 'awaiting_user').length,
      total: projects.length,
    },
  };
}
