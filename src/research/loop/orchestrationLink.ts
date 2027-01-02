/**
 * Opt-in link between a research loop and a researcher-pool registry project
 * (#28–#38, #42). A linked loop keeps the engine's write-ahead turns, markers,
 * dispatch ledger, capability holds and approval gates, and adds:
 *
 *   - a roster snapshot and a nonce in every "Next" (#28, #35);
 *   - v2 assignment envelopes addressed to stable researcher IDs (#35);
 *   - the shared scheduler and per-conversation leases, with the fencing token
 *     checked right before every send (#36);
 *   - no new dispatch while a coordinator rollover is in progress (#31);
 *   - independent Drive delivery receipts (#37);
 *   - receipts sent to the coordinator and the master register gate before the
 *     next "Next" (#38).
 *
 * Unlinked projects never reach this code. Everything here is pure or takes
 * its ports as arguments; the engine owns state and persistence.
 */
import type { DeliveryReportV2, RequiredDeliverable } from '../orchestration/assignmentProtocol';
import { ASSIGNMENT_PROTOCOL } from '../orchestration/assignmentProtocol';
import type { DeliveryCheck, DeliveryReceipt, DriveReadPort } from '../orchestration/deliveryReceipt';
import type { LeaseStore } from '../orchestration/leases';
import { DEFAULT_MASTER_TEMPLATE, projectScope, renderMasterPrompt, type PromptLibrary, type PromptVersion } from '../orchestration/promptLibrary';
import type { SheetsReadPort } from '../orchestration/registerGate';
import { RegistryError, type RegistryProject, type ResearcherAgent, type RosterSnapshot } from '../orchestration/registry';
import type { RegistryStore } from '../orchestration/RegistryStore';
import type { RolloverManager } from '../orchestration/rollover';
import { DEFAULT_SCHEDULER_CONFIG, type SchedulerConfig, type SchedulerStateStore } from '../orchestration/scheduler';
import type { VerifyResult } from './DriveVerifier';
import { driveFolderUrl } from './identity';
import type { LoopAssignment, PublicationReport, VerifiedArtifact } from './types';

export interface LoopOrchestrationDeps {
  registry: RegistryStore;
  scheduler: { store: SchedulerStateStore; config?: SchedulerConfig; poolId?: string };
  leases: LeaseStore;
  /** Read-only Drive access for baselines and receipts. */
  drive: DriveReadPort;
  /** Read-only Sheets access for the master register gate. */
  sheets: SheetsReadPort;
  /** Without it, "Next" is never held for a rollover (tests, or no rollover support). */
  rollover?: Pick<RolloverManager, 'isFrozen' | 'get' | 'begin' | 'captureConversation' | 'prepareHandoff' | 'handoffText' | 'recordSubmit' | 'reconcileSubmit' | 'reconcileVerbatim' | 'verify' | 'acceptVerbatim' | 'activate' | 'rollback'>;
  /**
   * Master prompt versions (#30); the built-in template is used when absent or
   * unset. `pinned` reads a generation's pinned version (digest-checked).
   */
  prompts?: Pick<PromptLibrary, 'resolve'> & Partial<Pick<PromptLibrary, 'pinned'>>;
  /** This worker's lease holder identity (opaque, local). */
  holder?: string;
  /** Random source for wave nonces (deterministic in tests). */
  random?: () => number;
}

export const schedulerConfigOf = (d: LoopOrchestrationDeps): SchedulerConfig => d.scheduler.config ?? DEFAULT_SCHEDULER_CONFIG;

/** Lease time: the research timeout plus a margin; renewed while the research runs. */
export const leaseTtl = (researchTimeoutMs: number) => researchTimeoutMs + 10 * 60_000;

/** Why a registry project cannot drive this loop, or undefined. */
export function linkProblem(rp: RegistryProject | undefined, coordinatorUrl: string, sameConversation: (a: string, b: string) => boolean): string | undefined {
  if (!rp) return 'No such researcher-pool project.';
  if (rp.archived) return 'That researcher-pool project is archived.';
  if (!sameConversation(rp.coordinator.active.conversationUrl, coordinatorUrl)) return "The pool's active coordinator is not this loop's coordinator conversation. Use Replace coordinator to change it.";
  if (!rp.drive.folderId) return 'The pool has no authorized Drive folder.';
  if (!rp.drive.registerSpreadsheetId || !rp.drive.registerRange) return 'The pool has no master register (spreadsheet and range): "Next" could never pass the register gate.';
  if (!rp.researchers.some((r) => r.enabled && r.conversationUrl)) return 'The pool has no enabled researcher with a conversation.';
  return undefined;
}

/** Digest of the built-in template stand-in: it is not a library version and is never pinned. */
export const BUILTIN_PROMPT_DIGEST = 'builtin';

/** The master prompt version to brief the coordinator with: the active one (project override, else global), else the built-in template. */
export async function masterPromptVersion(d: Pick<LoopOrchestrationDeps, 'prompts'>, projectId: string, now: number): Promise<PromptVersion> {
  const v = await d.prompts?.resolve(projectId);
  return v ?? { kind: 'version', id: 'builtin#1', scope: 'global', version: 1, schema: 1, template: DEFAULT_MASTER_TEMPLATE, digest: BUILTIN_PROMPT_DIGEST, createdAt: now };
}

/** What a coordinator generation records about the version it is briefed with (#30); nothing for the built-in template. */
export function promptPin(v: PromptVersion): { promptVersionId?: string; promptDigest?: string } {
  return v.digest === BUILTIN_PROMPT_DIGEST ? {} : { promptVersionId: v.id, promptDigest: v.digest };
}

/**
 * The version pinned as `versionId`, read back and checked against its digest
 * (a missing or altered version throws: the briefing fails closed). Without a
 * pin, or a library that can read pins, the active version.
 */
export async function pinnedPromptVersion(d: Pick<LoopOrchestrationDeps, 'prompts'>, projectId: string, versionId: string | undefined, now: number): Promise<PromptVersion> {
  if (versionId && d.prompts?.pinned) {
    const v = await d.prompts.pinned(versionId);
    // Cross-project isolation (#44/#46 audit ISO-1): a pin may name only this project's own
    // prompt or the global one, never another project's private master prompt (an edited
    // backup or a guessed `project:<other>#N` id). Fails closed like a missing version.
    if (v.scope !== 'global' && v.scope !== projectScope(projectId)) throw new Error(`The pinned master prompt version ${versionId} belongs to another project.`);
    return v;
  }
  return masterPromptVersion(d, projectId, now);
}

/**
 * Records the version a coordinator generation is briefed with (#30), once.
 * Only the project's active generation `generation` is pinned, and a pin
 * already there is never replaced, so history stays as it was briefed. A
 * compare-and-set save of the coordinator fields only, retried on a
 * concurrent edit. Returns the stored project.
 */
export async function pinGeneration(registry: RegistryStore, projectId: string, generation: number, v: PromptVersion, now: number): Promise<RegistryProject | undefined> {
  const pin = promptPin(v);
  for (let i = 0; ; i++) {
    const cur = await registry.get(projectId);
    if (!cur || !pin.promptVersionId || cur.coordinator.active.generation !== generation || cur.coordinator.active.promptVersionId) return cur;
    const next = structuredClone(cur);
    Object.assign(next.coordinator.active, pin);
    next.updatedAt = now;
    try {
      return await registry.save(next, cur.revision);
    } catch (e) {
      if (!(e instanceof RegistryError && e.code === 'conflict') || i >= 3) throw e;
    }
  }
}

/**
 * The version to brief the project's active coordinator generation with, and
 * its pin (#30). A generation that is already pinned (by an earlier briefing
 * or by the rollover that started it) is briefed with exactly that version,
 * whatever was activated since. An unpinned one gets the then-active version,
 * and the pin is written to the registry before the briefing is sent. The
 * built-in template is used, and nothing pinned, while no version is active.
 */
export async function briefingPromptVersion(d: Pick<LoopOrchestrationDeps, 'prompts' | 'registry'>, rp: RegistryProject, now: number): Promise<PromptVersion> {
  const g = rp.coordinator.active;
  if (g.promptVersionId) return pinnedPromptVersion(d, rp.id, g.promptVersionId, now);
  const v = await masterPromptVersion(d, rp.id, now);
  await pinGeneration(d.registry, rp.id, g.generation, v, now);
  return v;
}

/** The one-time protocol briefing that precedes a linked loop's first "Next" (per coordinator generation). */
export function briefing(v: PromptVersion, rp: RegistryProject, roster: RosterSnapshot, pending: { assignmentId: string; agentId: string; waveId: string }[]): string {
  const rendered = renderMasterPrompt(v, { project: rp, roster, pending, governanceLinks: [] });
  return [`This project now uses the ${ASSIGNMENT_PROTOCOL} assignment protocol with a researcher pool.`, '', rendered.text].join('\n');
}

/** The research prompt for one v2 assignment. The document must carry the assignment ID: the receipt checks it. */
export function researcherPrompt(
  a: { assignmentId: string; agentId: string; waveId: string; wave: number; objective: string; prompt: string; deliverables: string[]; expectedFile: string; driveFolderId: string; evidenceIds: string[]; completionRequirements: string[]; requiredDeliverables?: RequiredDeliverable[] },
  r: Pick<ResearcherAgent, 'label' | 'role'>,
  marker: string,
  documentFormat?: string,
): string {
  const report = { type: 'delivery_receipt', assignment_id: a.assignmentId, agent_id: a.agentId, wave_id: a.waveId, document_title: a.expectedFile, drive_url: 'https://docs.google.com/document/d/…', file_id: '…', evidence_ids: a.evidenceIds, status: 'published' };
  return [
    `[Assignment ${a.assignmentId} · wave ${a.waveId} (${a.wave}) · ${r.label} · ref ${marker}]`,
    ...(r.role ? [`Your role: ${r.role}`] : []),
    ...(a.objective ? [`Objective: ${a.objective}`] : []),
    '',
    a.prompt,
    '',
    '---',
    ...(a.deliverables.length ? [`Deliverables: ${a.deliverables.join('; ')}`] : []),
    ...(a.completionRequirements.length ? [`Completion requirements: ${a.completionRequirements.join('; ')}`] : []),
    ...(documentFormat ? [`Document format: ${documentFormat}`] : []),
    'When the research is complete:',
    `1. Publish it with your Google Drive integration as one Google Doc named exactly "${a.expectedFile}" in this folder: ${driveFolderUrl(a.driveFolderId)}`,
    `2. Write the assignment ID ${a.assignmentId}${a.evidenceIds.length ? ` and the evidence IDs ${a.evidenceIds.join(', ')}` : ''} in the document.`,
    ...packageLines(a),
    '3. End your reply with this JSON block, filled in with the real document title, URL and file id:',
    '```json',
    JSON.stringify(report),
    '```',
    'If you could not publish, set "status" to "failed" and say why. Do not report a document that does not exist.',
  ].join('\n');
}

/** Extra package parts (M03), only when the assignment declares some: existing prompts are unchanged. */
function packageLines(a: { assignmentId: string; requiredDeliverables?: RequiredDeliverable[] }): string[] {
  if (!a.requiredDeliverables?.length) return [];
  return [
    'Also publish these in the same folder, each with the assignment ID in its name or content, and give each link in your reply:',
    ...a.requiredDeliverables.map((d) => `- a Google ${d.kind === 'sheet' ? 'Sheet' : 'Doc'} whose name contains "${d.nameContains}"${d.role === 'evidence_log' ? ' (the evidence log)' : ''}${d.minRows ? ` with at least ${d.minRows} data rows below a header row` : ''}`),
  ];
}

export function researcherFollowup(a: Pick<LoopAssignment, 'expectedFile' | 'driveFolderId'> & { v2: { assignmentId: string } }, marker: string, problem: string): string {
  return [
    `[Assignment ${a.v2.assignmentId} · ref ${marker}]`,
    `The document for assignment ${a.v2.assignmentId} could not be verified in Google Drive: ${problem}`,
    `Please publish it now as a Google Doc named exactly "${a.expectedFile}" in ${driveFolderUrl(a.driveFolderId)}, with the assignment ID written in it, then reply with the delivery_receipt JSON block (assignment_id, agent_id, wave_id, document_title, drive_url, file_id, evidence_ids, status).`,
  ].join('\n');
}

/** The v2 report, shown where the legacy report is shown. */
export function legacyReport(r: DeliveryReportV2): PublicationReport {
  return { ...(r.waveId && { researchId: r.waveId }), ...(r.agentId && { agent: r.agentId }), ...(r.title && { title: r.title }), ...(r.url && { url: r.url }), ...(r.fileId && { fileId: r.fileId }), status: r.status };
}

export function artifactOf(r: DeliveryReceipt): VerifiedArtifact {
  return {
    fileId: r.fileId,
    name: r.name,
    mimeType: r.mimeType,
    webViewLink: `https://docs.google.com/document/d/${r.fileId}/edit`,
    modifiedTime: r.revision.modifiedTime,
    method: r.method,
    content: r.content,
    ...(r.contentChars !== undefined && { contentChars: r.contentChars }),
    verifiedAt: r.verifiedAt,
  };
}

/** A receipt check in the shape the engine's verification loop already handles. */
export function asVerifyResult(c: DeliveryCheck): VerifyResult & { receipt?: DeliveryReceipt } {
  switch (c.status) {
    case 'verified':
      return { status: 'verified', artifact: artifactOf(c.receipt), notes: c.notes, receipt: c.receipt };
    case 'missing':
      return { status: 'missing', message: c.message };
    case 'ambiguous':
      return { status: 'ambiguous', message: c.message, candidates: c.candidates };
    case 'rejected':
      return { status: 'rejected', message: c.message };
    case 'inaccessible':
      return { status: 'error', message: c.message, auth: c.reason === 'auth' || c.reason === 'denied', ...(c.temporary && { temporary: true }) };
  }
}

/**
 * Whether an assignment no longer holds the wave back: done, or (for an
 * optional researcher only) definitively failed or timed out. Required work
 * that is missing, uncertain or waiting always blocks (#21).
 */
export function resolvedForBarrier(a: LoopAssignment): boolean {
  if (a.status === 'completed') return true;
  return !!a.v2 && !a.v2.required && (a.status === 'failed' || a.status === 'timed_out');
}
