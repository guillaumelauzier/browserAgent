/**
 * Unlinked (legacy two-agent) loops as an implicit researcher pool of two
 * (#8). The owner chose one delivery and register model for every loop: the
 * researcher-pool model of ../orchestration/deliveryReceipt.ts and
 * ../orchestration/registerGate.ts. This module maps a legacy loop onto it:
 *
 *  - the loop's registry representation is derived on the fly with the
 *    lossless legacy migration (`migrateLegacyLoopProject`), never stored, so
 *    no registry record or IndexedDB schema change is needed. Researcher IDs
 *    come from the legacy keys (`perplexity`, `gemini`), never from array
 *    positions;
 *  - a wave is frozen at dispatch as a `RosterSnapshot` of that registry plus
 *    the assignments it was dispatched with;
 *  - a verified document yields the unified `DeliveryReceipt`;
 *  - history stored before the unification (#100 `roster` and `receipt`) is
 *    converted on the fly, keeping its original binding (loop project ID and
 *    round ID), so a wave frozen under the old gate is judged by the same
 *    facts under the new one and never re-bound mid-wave.
 *
 * Pure functions; the engine persists and decides.
 */
import type { EnvelopeContext, EnvelopeResult } from '../orchestration/assignmentProtocol';
import { RECEIPT_SCHEMA, type DeliveryReceipt as PoolReceipt, type WaveAssignmentState, type WaveDeliveryInput, type WaveDeliveryPolicy } from '../orchestration/deliveryReceipt';
import { conversationKeyOf, legacyRegistryProjectId, migrateLegacyLoopProject, snapshotRoster, type RegistryProject, type RosterSnapshot } from '../orchestration/registry';
import type { ParsedAssignment } from './protocol';
import { LOOP_AGENTS, SESSION_LABEL, type DeliveryGateSettings, type DeliveryReceipt as StoredReceipt, type LegacyPoolWave, type LoopAgent, type LoopAssignment, type LoopEnvelopeAssignment, type LoopProject, type LoopRound, type VerifiedArtifact } from './types';

/** Validates owner-supplied gate settings. Returns a message for the first problem. */
export function deliveryGateProblem(s: DeliveryGateSettings): string | undefined {
  if (s.requiredAgents && s.requiredAgents.some((a) => !LOOP_AGENTS.includes(a))) return 'Delivery gate: unknown required agent.';
  if (s.register) {
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(s.register.spreadsheetId)) return 'Delivery gate: the register spreadsheet id is not valid.';
    if (!s.register.range.trim() || s.register.range.length > 200) return 'Delivery gate: give the register range (for example Register!A1:H).';
  }
  return undefined;
}

/** The stable researcher ID of a legacy agent: its legacy key, as `migrateLegacyLoopProject` assigns it. */
export const legacyAgentId = (agent: LoopAgent): string => agent;

type LegacyProjectFields = Pick<LoopProject, 'id' | 'config' | 'status' | 'createdAt' | 'updatedAt'>;

/**
 * The implicit registry representation of an unlinked loop: the legacy
 * migration, with `required` set for the agents this wave owes work from.
 * Derived on the fly; never saved.
 */
export function legacyRegistry(p: LegacyProjectFields, now: number, required: readonly LoopAgent[]): RegistryProject {
  const rp = migrateLegacyLoopProject(p, now);
  return { ...rp, researchers: rp.researchers.map((r) => ({ ...r, required: r.enabled && required.includes(r.provider as LoopAgent) })) };
}

/**
 * Freezes an unlinked wave at dispatch, before any prompt is typed: the
 * roster snapshot of the derived registry (required = the agents the wave
 * was dispatched to plus the enabled `deliveryGate.requiredAgents`) and the
 * dispatched assignment IDs. Later configuration changes do not alter it.
 */
export function freezeLegacyWave(p: LegacyProjectFields, round: Pick<LoopRound, 'id' | 'researchId'>, dispatched: readonly Pick<LoopAssignment, 'id' | 'agent'>[], now: number): LegacyPoolWave {
  const required = LOOP_AGENTS.filter((a) => dispatched.some((x) => x.agent === a) || ((p.config.deliveryGate?.requiredAgents ?? []).includes(a) && p.config.agents[a]?.enabled));
  const waveId = round.researchId ?? round.id;
  let roster: RosterSnapshot;
  try {
    roster = snapshotRoster(legacyRegistry(p, now, required), waveId, now);
  } catch {
    // A configuration the registry rules reject still freezes what the wave owes (the gate must not depend on it).
    roster = {
      projectId: legacyRegistryProjectId(p.id),
      waveId,
      revision: 0,
      coordinatorGeneration: 1,
      agents: LOOP_AGENTS.filter((a) => p.config.agents[a]?.enabled || required.includes(a)).map((a) => ({ agentId: legacyAgentId(a), provider: a, required: required.includes(a), priority: 50, conversationKey: conversationKeyOf(p.config.agents[a]?.url) ?? `${a}:unknown` })),
      takenAt: now,
    };
  }
  // Required agents without a conversation are not in the snapshot; they are still owed.
  const missing = required.filter((a) => !roster.agents.some((x) => x.agentId === legacyAgentId(a)));
  if (missing.length) roster = { ...roster, agents: [...roster.agents, ...missing.map((a) => ({ agentId: legacyAgentId(a), provider: a, required: true, priority: 50, conversationKey: `${a}:unknown` }))] };
  return { roster, assignmentIds: [...new Set(dispatched.map((a) => a.id))] };
}

/* ------------------------------------------------------------------ */
/* Assignment protocol v2 for unlinked loops (#35)                     */
/* ------------------------------------------------------------------ */

/** Agents the owner made required for every wave (enabled ones only); the rest are optional in the envelope check. */
export const requiredLegacyAgents = (p: Pick<LoopProject, 'config'>): LoopAgent[] => LOOP_AGENTS.filter((a) => (p.config.deliveryGate?.requiredAgents ?? []).includes(a) && p.config.agents[a]?.enabled);

/**
 * The roster a v2 envelope of an unlinked loop is validated against: the
 * derived registry's enabled agents with a conversation, by their legacy IDs.
 * Same fallback as `freezeLegacyWave` when the registry rules reject the
 * configuration.
 */
export function legacyRoster(p: LegacyProjectFields, waveId: string, now: number): RosterSnapshot {
  const required = requiredLegacyAgents(p);
  try {
    return snapshotRoster(legacyRegistry(p, now, required), waveId, now);
  } catch {
    return {
      projectId: legacyRegistryProjectId(p.id),
      waveId,
      revision: 0,
      coordinatorGeneration: 1,
      agents: LOOP_AGENTS.filter((a) => p.config.agents[a]?.enabled && p.config.agents[a]?.url).map((a) => ({ agentId: legacyAgentId(a), provider: a, required: required.includes(a), priority: 50, conversationKey: conversationKeyOf(p.config.agents[a]?.url) ?? `${a}:unknown` })),
      takenAt: now,
    };
  }
}

/**
 * What a v2 reply of an unlinked loop is checked against: its roster, the
 * nonce of this round's "Next", the configured folder, and every wave and
 * assignment ID used so far (v1 research IDs included, so no old document
 * can satisfy a new wave).
 */
export function legacyEnvelopeContext(p: LegacyProjectFields, earlier: { rounds: readonly Pick<LoopRound, 'id' | 'researchId' | 'round'>[]; assignments: readonly Pick<LoopAssignment, 'roundId' | 'researchId' | 'round' | 'envelope'>[] }, roundId: string, nonce: string, now: number): EnvelopeContext {
  const rounds = earlier.rounds.filter((r) => r.id !== roundId);
  const assignments = earlier.assignments.filter((a) => a.roundId !== roundId);
  return {
    roster: legacyRoster(p, 'pending', now),
    expectedNonce: nonce,
    authorizedFolderIds: p.config.driveFolderId ? [p.config.driveFolderId] : [],
    usedWaveIds: [...new Set([...rounds.flatMap((r) => (r.researchId ? [r.researchId] : [])), ...assignments.map((a) => a.researchId)])],
    usedAssignmentIds: assignments.flatMap((a) => (a.envelope ? [a.envelope.assignmentId] : [])),
    lastWave: Math.max(0, ...rounds.map((r) => r.round ?? 0), ...assignments.map((a) => a.round)),
  };
}

/** A coordinator reply in the shape the unlinked dispatch uses, from either protocol. */
export type LegacyCoordinatorReply =
  | { kind: 'delegation'; researchId: string; round: number; assignments: (ParsedAssignment & { envelope?: Omit<LoopEnvelopeAssignment, 'report'> })[]; warnings: string[] }
  | { kind: 'complete'; summary: string; deliverables: string[]; warnings: string[] }
  | { kind: 'invalid'; error: string; warnings: string[] };

/**
 * A validated v2 envelope as legacy assignments: the wave ID is the research
 * ID, the wave number is the round, the researcher ID is the agent. Agents
 * the owner did not make required may go without work, as under v1, so that
 * warning is dropped.
 */
export function fromEnvelope(r: EnvelopeResult): LegacyCoordinatorReply {
  const warnings = r.warnings.filter((w) => !/optional researcher\(s\) have no assignment/.test(w));
  if (r.kind === 'invalid') return { kind: 'invalid', error: r.error, warnings };
  if (r.kind === 'complete') return { kind: 'complete', summary: r.summary, deliverables: r.deliverables, warnings };
  const e = r.envelope;
  return {
    kind: 'delegation',
    researchId: e.waveId,
    round: e.wave,
    warnings,
    assignments: e.assignments.map((a) => ({
      agent: a.provider as LoopAgent,
      researchId: e.waveId,
      round: e.wave,
      objective: a.objective,
      prompt: a.prompt,
      deliverables: a.deliverables,
      driveFolderId: a.driveFolderId,
      expectedFile: a.expectedFile,
      completionRequirements: a.completionRequirements,
      envelope: { assignmentId: a.assignmentId, waveId: e.waveId, evidenceIds: a.evidenceIds },
    })),
  };
}

/** Project and wave IDs a round's receipts are bound to. */
export interface WaveBinding {
  projectId: string;
  waveId: string;
}

/**
 * The binding of a round: its pool-model wave, else the stored #100 roster's
 * binding (loop project ID and round ID, as those receipts were issued), else
 * the derived one (rounds from before any gate).
 */
export function waveBinding(round: Pick<LoopRound, 'id' | 'projectId' | 'researchId' | 'roster' | 'poolWave'>): WaveBinding {
  if (round.poolWave) return { projectId: round.poolWave.roster.projectId, waveId: round.poolWave.roster.waveId };
  if (round.roster) return { projectId: round.projectId, waveId: round.id };
  return { projectId: legacyRegistryProjectId(round.projectId), waveId: round.researchId ?? round.id };
}

/** The unified receipt for a legacy assignment's verified (or owner-attested) document. */
export function legacyReceipt(a: Pick<LoopAssignment, 'id' | 'agent' | 'researchId' | 'driveFolderId'>, art: VerifiedArtifact, binding: WaveBinding, dispatchedAt: number, now: number): PoolReceipt {
  const inFolder = art.parents ? art.parents.includes(a.driveFolderId) : art.method === 'drive_api';
  const parentId = inFolder ? a.driveFolderId : (art.parents?.[0] ?? '');
  return {
    schema: RECEIPT_SCHEMA,
    projectId: binding.projectId,
    waveId: binding.waveId,
    assignmentId: a.id,
    agentId: legacyAgentId(a.agent),
    fileId: art.fileId,
    name: art.name,
    mimeType: art.mimeType,
    parentId,
    ancestry: parentId ? [parentId] : [],
    authorizedFolderId: a.driveFolderId,
    revision: { ...(art.version && { version: art.version }), ...(art.headRevisionId && { headRevisionId: art.headRevisionId }), modifiedTime: art.modifiedTime },
    revisionKey: art.revisionKey ?? `m:${art.modifiedTime}`,
    ...(art.contentSha256 && { contentFingerprint: art.contentSha256 }),
    ...(art.contentFingerprint && { textFingerprint: art.contentFingerprint }),
    ...(art.contentChars !== undefined && { contentChars: art.contentChars }),
    marker: a.researchId,
    ...(art.markerFound !== undefined && { markerFound: art.markerFound }),
    sectionsFound: [],
    evidenceIds: [],
    evidenceIdsFound: [],
    verifiedAt: now,
    method: art.method,
    content: art.content === 'checked' ? 'checked' : 'metadata_only',
    dispatchedAt,
  };
}

/** A receipt stored before the unification (#100), read as a unified receipt with its original binding. */
export function fromStoredReceipt(r: StoredReceipt): PoolReceipt {
  const inFolder = r.inFolder ?? r.method === 'drive_api';
  return {
    schema: RECEIPT_SCHEMA,
    projectId: r.projectId,
    waveId: r.roundId,
    assignmentId: r.assignmentId,
    agentId: legacyAgentId(r.agent),
    fileId: r.fileId,
    name: r.fileId,
    mimeType: '',
    parentId: inFolder ? r.folderId : '',
    ancestry: inFolder ? [r.folderId] : [],
    authorizedFolderId: r.folderId,
    revision: { modifiedTime: r.revision },
    revisionKey: `m:${r.revision}`,
    ...(r.contentFingerprint && { textFingerprint: r.contentFingerprint }),
    ...(r.contentChars !== undefined && { contentChars: r.contentChars }),
    marker: r.researchId,
    ...(r.markerFound !== undefined && { markerFound: r.markerFound }),
    sectionsFound: [],
    evidenceIds: [],
    evidenceIdsFound: [],
    verifiedAt: r.issuedAt,
    method: r.method,
    content: r.content === 'checked' ? 'checked' : 'metadata_only',
    dispatchedAt: r.notBefore,
  };
}

/** The assignment's receipt in the unified model: issued now, or converted from stored history. */
export function receiptOf(a: Pick<LoopAssignment, 'poolReceipt' | 'receipt'>): PoolReceipt | undefined {
  return a.poolReceipt ?? (a.receipt ? fromStoredReceipt(a.receipt) : undefined);
}

/** The unified frozen wave of a round: its pool-model wave, or the stored #100 roster converted. */
export function frozenWaveOf(round: Pick<LoopRound, 'id' | 'projectId' | 'researchId' | 'roster' | 'poolWave'>): (WaveBinding & { roster: WaveDeliveryInput['roster']; assignmentIds: string[] }) | undefined {
  if (round.poolWave) return { ...waveBinding(round), roster: { agents: round.poolWave.roster.agents }, assignmentIds: round.poolWave.assignmentIds };
  if (round.roster) return { ...waveBinding(round), roster: { agents: round.roster.agents.map((a) => ({ agentId: legacyAgentId(a), required: true })) }, assignmentIds: round.roster.assignmentIds };
  return undefined;
}

/** The latest frozen wave (pool model or stored #100 roster) other than `exceptRoundId`. */
export function lastFrozenWave<T extends Pick<LoopRound, 'id' | 'seq' | 'roster' | 'poolWave'>>(rounds: readonly T[], exceptRoundId?: string): T | undefined {
  return [...rounds].filter((r) => (r.poolWave || r.roster) && r.id !== exceptRoundId).sort((a, b) => b.seq - a.seq)[0];
}

export const assignmentLabel = (a: Pick<LoopAssignment, 'agent' | 'researchId'>) => `${SESSION_LABEL[a.agent]} (${a.researchId})`;

export function legacyPolicy(s: DeliveryGateSettings | undefined): WaveDeliveryPolicy {
  return { ...(s?.requireIndependent && { requireIndependent: true }), ...(s?.requireContent && { requireContent: true }), ...(s?.requireContentMarker && { requireMarker: true }) };
}

/**
 * The unified wave gate input for an unlinked loop's frozen round.
 * `projectAssignments` is every assignment of the project (duplicates across
 * waves); `otherClaimedFiles` are file IDs proving assignments elsewhere.
 */
export function legacyWaveInput(round: Pick<LoopRound, 'id' | 'projectId' | 'researchId' | 'roster' | 'poolWave'>, projectAssignments: readonly LoopAssignment[], policy: DeliveryGateSettings | undefined, otherClaimedFiles: readonly string[] = []): WaveDeliveryInput | undefined {
  const w = frozenWaveOf(round);
  if (!w) return undefined;
  const assignments: WaveAssignmentState[] = projectAssignments
    .filter((a) => a.roundId === round.id)
    .map((a) => {
      const receipt = receiptOf(a);
      return {
        assignmentId: a.id,
        agentId: legacyAgentId(a.agent),
        label: assignmentLabel(a),
        required: true,
        driveFolderId: a.driveFolderId,
        dispatchedAt: a.submittedAt ?? a.createdAt,
        ...(receipt && { receipt, recordedFileId: a.artifact?.fileId ?? '' }),
      };
    });
  const projectDeliveries = projectAssignments
    .filter((a) => a.roundId !== round.id)
    .flatMap((a) => {
      const r = receiptOf(a);
      const fileId = r?.fileId ?? a.artifact?.fileId;
      const text = r?.textFingerprint ?? a.artifact?.contentFingerprint;
      return fileId ? [{ assignmentId: a.id, fileId, label: assignmentLabel(a), ...(text && { textFingerprint: text }) }] : [];
    });
  return { projectId: w.projectId, waveId: w.waveId, roster: w.roster, frozenAssignmentIds: w.assignmentIds, assignments, projectDeliveries, otherClaimedFiles, policy: legacyPolicy(policy) };
}

/* ------------------------------------------------------------------ */
/* Legacy register format (owner decision on PR #123)                  */
/* ------------------------------------------------------------------ */

/** A delivery the register may record, with the legacy facts an old-format row names. */
export interface LegacyRegisterEntry {
  fileId: string;
  assignmentId: string;
  waveId: string;
  researchId: string;
  agent: LoopAgent;
  round: number;
}

/** Columns of the register format unlinked loops used before the unification (#100). */
export const LEGACY_REGISTER_COLUMNS = ['research_id', 'agent', 'file_id'] as const;
const UNIFIED_REGISTER_COLUMNS = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'] as const;
const normHeader = (h: string) => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

/**
 * Unlinked loops only: a register in the legacy format (`research_id`,
 * `agent`, `file_id`; optional `assignment_id`, `round`, `evidence_id`,
 * `project_id`) is rewritten into the unified six-column form so the one
 * register gate (`evaluateRegisterGate`) judges it. Returns undefined when the
 * values are not in the legacy format (the unified gate then reads them as
 * they are, and reports any schema problem).
 *
 * Mapping, keeping the legacy semantics:
 *  - a row whose file is not a known delivery is left out (the register may
 *    hold other libraries);
 *  - a row whose research ID, agent, assignment ID or round disagrees with the
 *    delivery is mapped to another assignment, so the gate reports the
 *    delivery as missing and the row as conflicting;
 *  - `evidence_id`, when the column exists, is kept (empty or reused values
 *    block); otherwise one is derived from the file ID, so a file recorded
 *    twice is a duplicate;
 *  - `status` is "integrated" and `updated_at` is the read time (the legacy
 *    format has neither);
 *  - `project_id` naming this loop (its ID or its derived registry ID) maps
 *    to the gate's project ID; any other value keeps its rows out.
 */
export function adaptLegacyRegister(values: readonly (readonly string[])[], known: readonly LegacyRegisterEntry[], at: number, project: { loopProjectId: string; projectId: string }): string[][] | undefined {
  const headerIdx = values.findIndex((r) => r.some((c) => String(c ?? '').trim()));
  if (headerIdx < 0) return undefined;
  const header = values[headerIdx]!.map((h) => normHeader(String(h ?? '')));
  if (UNIFIED_REGISTER_COLUMNS.every((c) => header.includes(c))) return undefined;
  if (!LEGACY_REGISTER_COLUMNS.every((c) => header.includes(c))) return undefined;
  for (const c of [...LEGACY_REGISTER_COLUMNS, 'assignment_id', 'round', 'evidence_id', 'project_id']) {
    // Ambiguous: let the unified gate's header check fail closed.
    if (header.indexOf(c) !== header.lastIndexOf(c)) return [[...UNIFIED_REGISTER_COLUMNS, c, c]];
  }
  const col = (c: string) => header.indexOf(c);
  const cell = (r: readonly string[], c: string) => (col(c) < 0 ? '' : String(r[col(c)] ?? '').trim());
  const byFile = new Map(known.map((k) => [k.fileId, k]));
  const iso = new Date(at).toISOString();
  const out: string[][] = [[...UNIFIED_REGISTER_COLUMNS, 'project_id']];
  values.slice(headerIdx + 1).forEach((r, i) => {
    if (!r.some((c) => String(c ?? '').trim())) return;
    const fileId = cell(r, 'file_id');
    const k = byFile.get(fileId);
    if (!k) return;
    const pid = cell(r, 'project_id');
    const projectId = !pid || pid === project.loopProjectId || pid === project.projectId ? project.projectId : pid;
    const agrees =
      cell(r, 'research_id').toLowerCase() === k.researchId.toLowerCase() &&
      cell(r, 'agent').toLowerCase() === k.agent &&
      (!cell(r, 'assignment_id') || cell(r, 'assignment_id') === k.assignmentId) &&
      (!cell(r, 'round') || Number(cell(r, 'round')) === k.round);
    const evidence = col('evidence_id') >= 0 ? cell(r, 'evidence_id') : `f:${fileId}`.slice(0, 96);
    out.push([evidence, agrees ? k.assignmentId : `mismatch-row-${headerIdx + i + 2}`, k.waveId, fileId, 'integrated', iso, projectId]);
  });
  return out;
}
