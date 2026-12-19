/**
 * Delivery gate for "Next" (#8, slices of #37 and #38).
 *
 * The coordinator is asked for the next wave only when the previous wave is
 * proven delivered, independently of what any AI said:
 *
 *  1. The wave's required roster is frozen when it is dispatched
 *     (`freezeRoster`). Adding, removing or disabling an agent later does not
 *     change what that wave owes.
 *  2. Each verified document yields a receipt (`issueReceipt`) binding
 *     project, wave, assignment and agent to the Drive file, its folder and
 *     the revision the extension observed.
 *  3. `evaluateWaveReceipts` checks every rostered assignment has a receipt
 *     that is bound to it, current, in the authorised folder, unique (file and
 *     content) and as independent as the project's policy demands.
 *
 * The master register check lives in ./registerReconciliation.ts. Pure
 * functions: the engine persists results and decides how to block. Nothing
 * here sends, retries or deletes anything.
 */
import { SESSION_LABEL, type DeliveryGateSettings, type DeliveryReceipt, type LoopAgent, type LoopAssignment, type LoopProject, type LoopRound, type VerifiedArtifact, type WaveRoster, LOOP_AGENTS } from './types';

/** Drive's clock and ours can differ a little (same allowance as the verifier). */
export const RECEIPT_CLOCK_SKEW_MS = 5 * 60_000;

export type ReceiptGapReason =
  /** A required agent has no assignment in the frozen roster. */
  | 'roster_unassigned'
  /** A rostered assignment no longer exists in the store. */
  | 'assignment_missing'
  /** An assignment of the wave that is not in its frozen roster. */
  | 'unrostered_assignment'
  | 'missing_receipt'
  /** The receipt names another project, wave, assignment, agent or file than the assignment. */
  | 'mismatched_receipt'
  /** The receipt's revision predates the assignment (an older document). */
  | 'stale_receipt'
  | 'wrong_folder'
  /** The same Drive file proves another assignment (here or in another project). */
  | 'duplicate_file'
  /** Another assignment's document has identical text. */
  | 'duplicate_content'
  | 'not_independent'
  | 'content_unchecked'
  | 'marker_missing';

export interface ReceiptGap {
  reason: ReceiptGapReason;
  assignmentId?: string;
  agent?: LoopAgent;
  detail: string;
}

export interface ReceiptGateResult {
  ok: boolean;
  /** Receipts that passed, in roster order. */
  receipts: DeliveryReceipt[];
  gaps: ReceiptGap[];
}

const uniq = <T>(xs: readonly T[]) => [...new Set(xs)];

/** Validates owner-supplied gate settings. Returns a message for the first problem. */
export function deliveryGateProblem(s: DeliveryGateSettings): string | undefined {
  if (s.requiredAgents && s.requiredAgents.some((a) => !LOOP_AGENTS.includes(a))) return 'Delivery gate: unknown required agent.';
  if (s.register) {
    if (!/^[A-Za-z0-9_-]{10,200}$/.test(s.register.spreadsheetId)) return 'Delivery gate: the register spreadsheet id is not valid.';
    if (!s.register.range.trim() || s.register.range.length > 200) return 'Delivery gate: give the register range (for example Register!A1:H).';
  }
  return undefined;
}

/**
 * Freezes the wave's required roster from the assignments it was dispatched
 * with plus any agents the policy requires and the config has enabled.
 */
export function freezeRoster(config: Pick<LoopProject['config'], 'agents' | 'deliveryGate'>, assignments: readonly Pick<LoopAssignment, 'id' | 'agent'>[], at: number): WaveRoster {
  const required = (config.deliveryGate?.requiredAgents ?? []).filter((a) => config.agents[a]?.enabled);
  return {
    version: 1,
    frozenAt: at,
    agents: LOOP_AGENTS.filter((a) => required.includes(a) || assignments.some((x) => x.agent === a)),
    assignmentIds: uniq(assignments.map((a) => a.id)),
  };
}

/** Non-reversible fingerprint of a document's normalised text (FNV-1a + length). */
export function contentFingerprint(text: string): string {
  const s = text.replace(/\s+/g, ' ').trim().toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return `fnv1a:${h.toString(16).padStart(8, '0')}:${s.length}`;
}

/** The receipt for an assignment whose document the extension (or the owner) confirmed. */
export function issueReceipt(a: Pick<LoopAssignment, 'id' | 'projectId' | 'roundId' | 'agent' | 'researchId' | 'round' | 'driveFolderId'>, artifact: VerifiedArtifact, notBefore: number, at: number): DeliveryReceipt {
  return {
    version: 1,
    projectId: a.projectId,
    roundId: a.roundId,
    assignmentId: a.id,
    agent: a.agent,
    researchId: a.researchId,
    round: a.round,
    fileId: artifact.fileId,
    folderId: a.driveFolderId,
    ...(artifact.parents && { inFolder: artifact.parents.includes(a.driveFolderId) }),
    revision: artifact.modifiedTime,
    notBefore,
    method: artifact.method,
    content: artifact.content,
    ...(artifact.contentChars !== undefined && { contentChars: artifact.contentChars }),
    ...(artifact.contentFingerprint && { contentFingerprint: artifact.contentFingerprint }),
    ...(artifact.markerFound !== undefined && { markerFound: artifact.markerFound }),
    issuedAt: at,
  };
}

/**
 * Checks one frozen wave. `projectAssignments` is every assignment of the
 * project (for duplicate detection); `otherClaimedFiles` are file ids that
 * prove assignments in other projects.
 */
export function evaluateWaveReceipts(
  round: Pick<LoopRound, 'id' | 'projectId' | 'roster'>,
  projectAssignments: readonly LoopAssignment[],
  policy: DeliveryGateSettings | undefined,
  otherClaimedFiles: readonly string[] = [],
): ReceiptGateResult {
  const gaps: ReceiptGap[] = [];
  const receipts: DeliveryReceipt[] = [];
  const roster = round.roster;
  if (!roster) return { ok: true, receipts, gaps };
  const p = policy ?? {};
  const byId = new Map(projectAssignments.map((a) => [a.id, a]));
  const wave = roster.assignmentIds.map((id) => byId.get(id));

  for (const agent of roster.agents) {
    if (!wave.some((a) => a?.agent === agent)) gaps.push({ reason: 'roster_unassigned', agent, detail: `${SESSION_LABEL[agent]} is required in this wave but was given no assignment.` });
  }
  for (const a of projectAssignments) {
    if (a.roundId === round.id && !roster.assignmentIds.includes(a.id)) gaps.push({ reason: 'unrostered_assignment', assignmentId: a.id, agent: a.agent, detail: `${SESSION_LABEL[a.agent]} (${a.researchId}) was added after the wave's roster was frozen.` });
  }

  const others = new Set(otherClaimedFiles);
  roster.assignmentIds.forEach((id, i) => {
    const a = wave[i];
    if (!a) {
      gaps.push({ reason: 'assignment_missing', assignmentId: id, detail: 'A rostered assignment is missing from the project history.' });
      return;
    }
    const who = `${SESSION_LABEL[a.agent]} (${a.researchId})`;
    const gap = (reason: ReceiptGapReason, detail: string) => gaps.push({ reason, assignmentId: a.id, agent: a.agent, detail: `${who}: ${detail}` });
    const r = a.receipt;
    if (!r) return gap('missing_receipt', 'no verified delivery receipt.');
    if (r.version !== 1 || r.projectId !== a.projectId || r.projectId !== round.projectId || r.roundId !== round.id || r.roundId !== a.roundId || r.assignmentId !== a.id || r.agent !== a.agent || r.researchId !== a.researchId || r.round !== a.round) {
      return gap('mismatched_receipt', 'the receipt was issued for a different project, wave or assignment.');
    }
    if (!a.artifact || a.artifact.fileId !== r.fileId) return gap('mismatched_receipt', 'the receipt names a different document than the one recorded.');
    if (r.folderId !== a.driveFolderId || r.inFolder === false) return gap('wrong_folder', 'the document is not in the authorised Drive folder.');
    if (r.method === 'drive_api') {
      const t = Date.parse(r.revision);
      if (!Number.isFinite(t) || t < r.notBefore - RECEIPT_CLOCK_SKEW_MS) return gap('stale_receipt', 'the document was last changed before the assignment was sent.');
    }
    const dupFile = projectAssignments.find((x) => x.id !== a.id && (x.receipt?.fileId === r.fileId || x.artifact?.fileId === r.fileId));
    if (dupFile || others.has(r.fileId)) return gap('duplicate_file', `the same document already proves ${dupFile ? `${SESSION_LABEL[dupFile.agent]} (${dupFile.researchId})` : 'an assignment in another project'}.`);
    if (r.contentFingerprint) {
      const dupText = projectAssignments.find((x) => x.id !== a.id && x.receipt?.contentFingerprint === r.contentFingerprint);
      if (dupText) return gap('duplicate_content', `the document's text is identical to ${SESSION_LABEL[dupText.agent]} (${dupText.researchId})'s.`);
    }
    if (p.requireIndependent && r.method !== 'drive_api') return gap('not_independent', 'the document was confirmed by you, not checked by the extension; this project requires independent verification.');
    if (p.requireContent && r.content !== 'checked') return gap('content_unchecked', 'the document text was not checked; this project requires content verification.');
    if (p.requireContentMarker && r.markerFound !== true) return gap('marker_missing', `the document text does not name ${a.researchId}.`);
    receipts.push(r);
  });
  return { ok: gaps.length === 0, receipts, gaps };
}

/** The latest wave with a frozen roster, excluding `exceptRoundId` (the round now asking for "Next"). */
export function lastFrozenWave<T extends Pick<LoopRound, 'id' | 'seq' | 'roster'>>(rounds: readonly T[], exceptRoundId?: string): T | undefined {
  return [...rounds].filter((r) => r.roster && r.id !== exceptRoundId).sort((a, b) => b.seq - a.seq)[0];
}

/** What the owner sees while receipts hold "Next". */
export function receiptGateMessage(gaps: readonly ReceiptGap[]): string {
  const shown = gaps.slice(0, 5).map((g) => g.detail);
  const more = gaps.length > shown.length ? ` (+${gaps.length - shown.length} more)` : '';
  return `"Next" was not sent: the last wave's deliveries are not proven. ${shown.join(' ')}${more}`;
}

/**
 * Receipts as text the owner can relay to the coordinator (manual fallback):
 * research id, agent and Drive file id per delivery, for its register.
 */
export function receiptRelayText(receipts: readonly DeliveryReceipt[]): string {
  return [
    'Verified delivery receipts (record each in the master register: research_id, agent, file_id):',
    ...receipts.map((r) => `- ${r.researchId} · ${r.agent} · round ${r.round} · file_id ${r.fileId} · ${r.method === 'drive_api' ? 'checked in Drive' : 'confirmed by owner'}`),
  ].join('\n');
}
