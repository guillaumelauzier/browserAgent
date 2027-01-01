/** Explicit owner launch over an already saved researcher pool.
 * A legacy research_config is a proposal, never a workflow or authority to
 * replace registered conversations, destinations or governance.
 */
import { isRecord } from '../delegation';
import type { RegistryProject } from '../orchestration/registry';
import { checkLoopConversationUrl, parseDriveFolder, sameConversation } from './identity';
import type { ExactExtraction } from './exactExtract';
import type { LoopProject } from './types';

export interface PoolLaunchInput {
  expectedUpdatedAt: number;
  registryRevision: number;
  mode: 'prepare' | 'adopt';
  /** Total waves authorized in this launch (including the first). */
  waves: number;
  /** Optional legacy object pasted by the owner. Checked, never executed. */
  proposal?: unknown;
}

export interface PoolLaunchIntent {
  registryProjectId: string;
  registryRevision: number;
  requiredIds: string[];
  /** Prepare is the one explicit, reviewed exception to the normal Exact startup. */
  briefing?: string;
  /** Owner-approved local first reply, consumed once after preflight. */
  pendingReply?: string;
}

export const isResearchConfig = (value: unknown): boolean => isRecord(value) && value.type === 'research_config';

export function poolLaunchProblem(p: LoopProject, rp: RegistryProject | undefined): string | undefined {
  if (!rp || p.orchestration?.registryProjectId !== rp.id || rp.archived) return 'Link an active saved researcher pool first.';
  if (!sameConversation(p.config.coordinatorUrl, rp.coordinator.active.conversationUrl)) return 'The loop and saved pool have different coordinator conversations.';
  const researchers = rp.researchers.filter((r) => r.enabled);
  if (!researchers.some((r) => r.required)) return 'Enable at least one required researcher in the saved pool.';
  if (researchers.some((r) => !r.conversationUrl || 'error' in checkLoopConversationUrl(r.provider, r.conversationUrl)) ||
    researchers.some((r, i) => researchers.slice(i + 1).some((other) => sameConversation(r.conversationUrl!, other.conversationUrl!)))) {
    return 'Each enabled researcher needs a valid and distinct saved conversation.';
  }
  if (!rp.drive.folderId || !rp.drive.registerSpreadsheetId || !rp.drive.registerRange) return 'The saved pool needs its Drive folder and authoritative delivery register.';
  return undefined;
}

export function proposalProblem(value: unknown, p: LoopProject, rp: RegistryProject): string | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value) || value.type !== 'research_config') return 'This is not a research_config object.';
  if (typeof value.project !== 'string' || ![p.config.projectName, rp.name].some((n) => n.trim().toLowerCase() === (value.project as string).trim().toLowerCase())) return 'The pasted project name does not match the saved loop.';
  if (typeof value.drive_folder !== 'string' || parseDriveFolder(value.drive_folder) !== rp.drive.folderId) return 'The pasted Drive folder does not match the saved pool.';
  for (const provider of ['perplexity', 'gemini'] as const) {
    const url = value[provider + '_url'];
    if (url !== undefined && (typeof url !== 'string' || !rp.researchers.some((r) => r.enabled && r.provider === provider && !!r.conversationUrl && sameConversation(r.conversationUrl, url)))) {
      return 'A pasted researcher link does not match the saved pool. Review the pool; no links will be replaced.';
    }
  }
  return undefined;
}

export function requiredResearcherIds(rp: RegistryProject): string[] {
  return rp.researchers.filter((r) => r.enabled && r.required).map((r) => r.id);
}

export function launchIntentProblem(p: LoopProject, rp: RegistryProject | undefined): string | undefined {
  if (!p.exactPoolLaunch) return undefined;
  const problem = poolLaunchProblem(p, rp);
  if (problem) return problem;
  const intent = p.exactPoolLaunch;
  const requiredIds = requiredResearcherIds(rp!);
  if (rp!.id !== intent.registryProjectId || rp!.revision !== intent.registryRevision ||
    requiredIds.length !== intent.requiredIds.length || requiredIds.some((id) => !intent.requiredIds.includes(id))) return 'The approved researcher pool changed after launch. Stop and review the project before sending more prompts.';
  return undefined;
}

/** Only IDs/labels and the already authorized research folder are sent. No
 * conversation URLs, register contents, spreadsheet ID, or pasted instructions.
 * The coordinator already has the project research context. */
export function poolBriefing(rp: RegistryProject): string {
  return [
    'You are the research coordinator. Use the existing project research objectives, handbook, historical submissions and authorized Master Register. Preserve historical identifiers and do not change research destinations.',
    'Replace any earlier two-researcher instructions or structured nonce/setup protocol for this loop. Generate the first wave now. On each subsequent message consisting only of "Next", inspect and reconcile the preceding submissions, then generate the next wave. Do not return research_config or require a nonce.',
    'For every wave give one complete, self-contained research prompt per required researcher below. You may include one prompt for each optional researcher. Put each prompt in a separate text code block with ONLY the exact researcher ID on the heading above it. The extension copies the block verbatim:',
    ...rp.researchers.filter((r) => r.enabled).map((r) => '- ' + r.id + ' (' + r.provider + ', ' + (r.required ? 'required' : 'optional') + ')'),
    'Each prompt must include a unique assignment and expected Google Doc title, source-backed research, the existing project constraints, and instructions to publish and read back the substantive document in the authorized research destination (root folder: https://drive.google.com/drive/folders/' + rp.drive.folderId + '). Preserve any already authorized researcher submission-folder mapping. Follow the existing delivery-register requirements and processing approvals. Do not invent completion, sources, permissions or deliverables.',
    'Use no other code blocks. If research is finished or a prerequisite is blocked, state that clearly instead of inventing assignments. The extension will wait rather than dispatch an incomplete wave.',
  ].join('\n');
}

export function fullWaveProblem(ex: ExactExtraction, requiredIds: readonly string[], enabledIds: readonly string[]): string | undefined {
  const submittedIds = new Set<string>();
  const valid = ex.prompts.every((prompt) => {
    const id = prompt.researcherId;
    if (prompt.problem || !id || !enabledIds.includes(id) || submittedIds.has(id)) return false;
    submittedIds.add(id);
    return true;
  });
  if (ex.error || !valid || !requiredIds.length || requiredIds.some((id) => !submittedIds.has(id))) {
    return 'The approved wave needs one unambiguous prompt for each required researcher and can only include enabled researchers. The entire wave is held.';
  }
  return undefined;
}
