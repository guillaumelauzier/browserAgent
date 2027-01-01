import { clean, isRecord, jsonCandidates } from '../delegation';
import { checkLoopConversationUrl, driveFolderUrl, parseDriveFileId, parseDriveFolder, sameConversation } from './identity';
import { LOOP_AGENTS, SESSION_LABEL, type LoopAgent, type LoopConfig, type PublicationReport } from './types';

/**
 * The research loop's message protocol with the ChatGPT coordinator and the
 * research agents. Every reply is untrusted model output: only the documented
 * fields are read, values are length-checked, URLs are validated and never
 * opened unless they are the configured conversations, and nothing in a reply
 * is executed.
 */

export const NEXT_MESSAGE = 'Next';

export const PROTOCOL_LIMITS = {
  maxReplyChars: 1_000_000,
  maxPromptChars: 20_000,
  maxObjectiveChars: 2_000,
  maxListItems: 20,
  maxItemChars: 500,
  maxFileNameChars: 200,
  maxAssignments: 6,
  maxPerAgent: 3,
  maxTextChars: 10_000,
};

/** A short, unique, harmless tag written into each message so it can be found in the conversation. */
export function markerFor(key: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return `bia-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0').slice(0, 4)}`;
}

export const MARKER_RE = /bia-[0-9a-f]{12}/g;

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = clean(v);
  return s && s.length <= max ? s : undefined;
}

function list(v: unknown): string[] {
  if (typeof v === 'string') return str(v, PROTOCOL_LIMITS.maxItemChars) ? [clean(v)] : [];
  if (!Array.isArray(v)) return [];
  return v
    .map((x) => str(x, PROTOCOL_LIMITS.maxItemChars))
    .filter((x): x is string => !!x)
    .slice(0, PROTOCOL_LIMITS.maxListItems);
}

const agentOf = (v: unknown): LoopAgent | undefined => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return (LOOP_AGENTS as readonly string[]).includes(s) ? (s as LoopAgent) : undefined;
};

/* ------------------------------------------------------------------ */
/* Initialisation                                                      */
/* ------------------------------------------------------------------ */

export function initPrompt(config: LoopConfig, marker: string): string {
  const known: string[] = [];
  for (const a of LOOP_AGENTS) {
    const c = config.agents[a];
    if (!c.enabled) known.push(`- ${SESSION_LABEL[a]}: not used in this project.`);
    else if (c.url && c.urlSource === 'user') known.push(`- ${SESSION_LABEL[a]} conversation (fixed, use exactly): ${c.url}`);
  }
  if (config.driveFolderId && config.driveFolderSource === 'user') known.push(`- Google Drive folder (fixed, use exactly): ${driveFolderUrl(config.driveFolderId)}`);
  return [
    `[Browser Agent · research loop setup · ref ${marker}]`,
    '',
    `You are the research coordinator for the project "${config.projectName}".${config.description ? ` ${config.description}` : ''}`,
    '',
    'This conversation coordinates two research agents, each in its own persistent conversation: Perplexity and Gemini. A browser extension types your assignments into their conversations, checks in Google Drive that each agent published its document, and then sends you the single word "Next" to ask for the next assignments.',
    '',
    'Reply now with exactly one JSON object in a ```json code block that sets up the workflow:',
    '```json',
    JSON.stringify(
      {
        type: 'research_config',
        project: 'project name',
        description: 'what the research is about',
        objectives: ['objective'],
        perplexity_url: 'the existing Perplexity conversation URL (https://www.perplexity.ai/search/...)',
        gemini_url: 'the existing Gemini conversation URL (https://gemini.google.com/app/...)',
        agent_roles: { perplexity: 'role', gemini: 'role' },
        deliverables: ['deliverable'],
        drive_folder: 'Google Drive folder URL for the documents',
        document_format: 'expected document format',
        completion_criteria: 'when the research is complete',
        workflow_instructions: 'how the agents should work',
      },
      null,
      2,
    ),
    '```',
    ...(known.length ? ['', 'Already configured by the user:', ...known] : []),
    '',
    ...delegationInstructions(),
  ].join('\n');
}

/** How the coordinator answers "Next": shared by the setup message and the rollover handoff (#31). */
function delegationInstructions(): string[] {
  return [
    `From then on, every time you receive "${NEXT_MESSAGE}", reply with exactly one JSON object in a \`\`\`json code block:`,
    '```json',
    JSON.stringify(
      {
        type: 'research_delegation',
        project: 'project name',
        research_id: 'PRJ-001',
        round: 1,
        assignments: [
          {
            agent: 'perplexity',
            session_url: 'the Perplexity conversation URL',
            objective: 'objective',
            prompt: 'the complete research prompt',
            deliverables: ['deliverable'],
            drive_folder: 'the Drive folder',
            expected_file: 'PRJ-001-Perplexity-Research',
            completion_requirements: ['requirement'],
          },
        ],
        completion: false,
      },
      null,
      2,
    ),
    '```',
    'Each agent may get a different prompt, and an agent may get more than one assignment. Use a new research_id and a higher round number every time. When the research is finished, reply instead with:',
    '```json',
    JSON.stringify({ type: 'research_complete', project: 'project name', completion: true, final_summary: 'summary', final_deliverables: ['Google Drive document URL'] }, null, 2),
    '```',
  ];
}

/**
 * The configuration an unlinked loop hands to a new coordinator conversation
 * (rollover, #31): the role and the configuration already in force. Unlike the
 * setup message, it asks for no configuration. The caller appends the same
 * protocol v2 briefing the loop's first "Next" uses (#35), so the new
 * coordinator answers in `bia.assignments/v2`.
 */
export function handoffPrompt(config: LoopConfig): string {
  const known: string[] = [];
  for (const a of LOOP_AGENTS) {
    const c = config.agents[a];
    if (!c.enabled) known.push(`- ${SESSION_LABEL[a]}: not used in this project.`);
    else known.push(`- ${SESSION_LABEL[a]}${c.url ? ` conversation (use exactly): ${c.url}` : ''}${c.role ? `; role: ${c.role}` : ''}`);
  }
  if (config.driveFolderId) known.push(`- Google Drive folder (use exactly): ${driveFolderUrl(config.driveFolderId)}`);
  if (config.documentFormat) known.push(`- Document format: ${config.documentFormat}`);
  if (config.workflowInstructions) known.push(`- Workflow: ${config.workflowInstructions}`);
  if (config.completionCriteria) known.push(`- Complete when: ${config.completionCriteria}`);
  return [
    `You are the research coordinator for the project "${config.projectName}".${config.description ? ` ${config.description}` : ''}`,
    '',
    'This conversation coordinates two research agents, each in its own persistent conversation: Perplexity and Gemini. A browser extension types your assignments into their conversations, checks in Google Drive that each agent published its document, and then sends you "Next" with a nonce to ask for the next assignments.',
    '',
    'The project is already set up; do not send a research_config object. Configuration in force:',
    ...known,
  ].join('\n');
}

export interface ParsedInitConfig {
  projectName?: string;
  description?: string;
  perplexityUrl?: string;
  geminiUrl?: string;
  driveFolderId?: string;
  roles: Partial<Record<LoopAgent, string>>;
  documentFormat?: string;
  workflowInstructions?: string;
  completionCriteria?: string;
}

export type InitParseResult = { ok: true; config: ParsedInitConfig; warnings: string[] } | { ok: false; error: string; warnings: string[] };

const isConfig = (v: unknown) => isRecord(v) && (v.type === 'research_config' || ('perplexity_url' in v && 'gemini_url' in v));

export function parseInitReply(reply: string): InitParseResult {
  const warnings: string[] = [];
  if (!reply?.trim()) return { ok: false, error: 'The coordinator sent an empty reply.', warnings };
  if (reply.length > PROTOCOL_LIMITS.maxReplyChars) return { ok: false, error: 'The coordinator\'s reply is too long.', warnings };
  const found = jsonCandidates(reply.trim(), isConfig);
  if (found.length !== 1) {
    return { ok: false, error: found.length ? 'The reply contains more than one configuration object.' : 'The reply contains no research_config JSON object.', warnings };
  }
  const o = found[0]!;
  const config: ParsedInitConfig = { roles: {} };
  const projectName = str(o.project, 200);
  if (projectName) config.projectName = projectName;
  const description = str(o.description, PROTOCOL_LIMITS.maxTextChars);
  if (description) config.description = description;
  for (const [field, platform, key] of [
    ['perplexity_url', 'perplexity', 'perplexityUrl'],
    ['gemini_url', 'gemini', 'geminiUrl'],
  ] as const) {
    const raw = typeof o[field] === 'string' ? (o[field] as string).trim() : '';
    if (!raw) continue;
    const r = checkLoopConversationUrl(platform, raw);
    if ('error' in r) warnings.push(`${field}: ${r.error}`);
    else config[key] = r.url;
  }
  if (typeof o.drive_folder === 'string' && o.drive_folder.trim()) {
    const id = parseDriveFolder(o.drive_folder);
    if (id) config.driveFolderId = id;
    else warnings.push('drive_folder is not a Google Drive folder URL or id.');
  }
  if (isRecord(o.agent_roles)) {
    for (const a of LOOP_AGENTS) {
      const r = str(o.agent_roles[a], PROTOCOL_LIMITS.maxItemChars);
      if (r) config.roles[a] = r;
    }
  }
  const documentFormat = str(o.document_format, PROTOCOL_LIMITS.maxTextChars);
  if (documentFormat) config.documentFormat = documentFormat;
  const workflow = [str(o.workflow_instructions, PROTOCOL_LIMITS.maxTextChars), list(o.objectives).length ? `Objectives: ${list(o.objectives).join('; ')}` : undefined, list(o.deliverables).length ? `Deliverables: ${list(o.deliverables).join('; ')}` : undefined]
    .filter(Boolean)
    .join('\n');
  if (workflow) config.workflowInstructions = workflow;
  const criteria = str(o.completion_criteria, PROTOCOL_LIMITS.maxTextChars);
  if (criteria) config.completionCriteria = criteria;
  return { ok: true, config, warnings };
}

/* ------------------------------------------------------------------ */
/* "Next": delegation or completion                                    */
/* ------------------------------------------------------------------ */

export interface ParsedAssignment {
  agent: LoopAgent;
  researchId: string;
  round: number;
  objective: string;
  prompt: string;
  deliverables: string[];
  driveFolderId: string;
  expectedFile: string;
  completionRequirements: string[];
}

export type CoordinatorReply =
  | { kind: 'delegation'; researchId: string; round: number; assignments: ParsedAssignment[]; warnings: string[]; source: 'json' | 'text' }
  | { kind: 'complete'; summary: string; deliverables: string[]; warnings: string[]; source: 'json' | 'text' }
  | { kind: 'invalid'; error: string; warnings: string[] };

export interface DelegationContext {
  config: Pick<LoopConfig, 'agents' | 'driveFolderId'>;
  /** Research ids used by earlier rounds (never reused: an old document must not satisfy a new round). */
  usedResearchIds: string[];
  /** Highest round number accepted so far (0 before the first). */
  lastRound: number;
}

const RESEARCH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isCoordinatorObject = (v: unknown) => isRecord(v) && (v.type === 'research_delegation' || v.type === 'research_complete' || 'assignments' in v || 'completion' in v);

export function defaultFileName(researchId: string, agent: LoopAgent): string {
  return `${researchId}-${SESSION_LABEL[agent]}-Research`;
}

export function parseCoordinatorReply(reply: string, ctx: DelegationContext): CoordinatorReply {
  const warnings: string[] = [];
  const invalid = (error: string): CoordinatorReply => ({ kind: 'invalid', error, warnings });
  if (!reply?.trim()) return invalid('The coordinator sent an empty reply.');
  if (reply.length > PROTOCOL_LIMITS.maxReplyChars) return invalid('The coordinator\'s reply is too long.');
  const found = jsonCandidates(reply.trim(), isCoordinatorObject);
  if (found.length > 1) return invalid(`The reply contains ${found.length} JSON objects; expected exactly one.`);
  if (found.length === 1) return fromObject(found[0]!, ctx, warnings, 'json');
  const text = parseText(reply);
  if (!text) return invalid('The reply contains no research_delegation or research_complete JSON object.');
  warnings.push('No JSON found: the reply was read from its text format.');
  return fromObject(text, ctx, warnings, 'text');
}

function fromObject(o: Record<string, unknown>, ctx: DelegationContext, warnings: string[], source: 'json' | 'text'): CoordinatorReply {
  const invalid = (error: string): CoordinatorReply => ({ kind: 'invalid', error, warnings });
  const known = new Set(['type', 'project', 'research_id', 'round', 'assignments', 'completion', 'final_summary', 'final_deliverables']);
  const extra = Object.keys(o).filter((k) => !known.has(k));
  if (extra.length) warnings.push(`Ignored field(s): ${extra.slice(0, 5).join(', ')}.`);

  const rawAssignments = o.assignments ?? [];
  if (!Array.isArray(rawAssignments)) return invalid('"assignments" must be a list.');
  const completion = o.type === 'research_complete' || o.completion === true;
  if (completion) {
    if (rawAssignments.length) return invalid('The coordinator declared the research complete but also gave new assignments. Outstanding work is not discarded: reply with either assignments or completion.');
    const summary = str(o.final_summary, PROTOCOL_LIMITS.maxTextChars * 10) ?? '';
    return { kind: 'complete', summary, deliverables: list(o.final_deliverables), warnings, source };
  }
  if (o.completion !== undefined && o.completion !== false) return invalid('"completion" must be true or false.');

  const researchId = typeof o.research_id === 'string' ? o.research_id.trim() : '';
  if (!RESEARCH_ID.test(researchId)) return invalid('"research_id" is missing or not a short id (letters, digits, ".", "_" or "-").');
  const round = typeof o.round === 'number' ? o.round : typeof o.round === 'string' ? Number(o.round) : NaN;
  if (!Number.isInteger(round) || round < 1 || round > 10_000) return invalid('"round" must be a whole number.');
  if (round <= ctx.lastRound) return invalid(`Round ${round} is not after the last round (${ctx.lastRound}). Use a higher round number.`);
  const used = new Set(ctx.usedResearchIds.map((x) => x.toLowerCase()));

  const out: ParsedAssignment[] = [];
  const perAgent = new Map<LoopAgent, number>();
  for (const [i, a] of rawAssignments.entries()) {
    const n = i + 1;
    if (!isRecord(a)) return invalid(`Assignment ${n} is not an object.`);
    const agent = agentOf(a.agent);
    if (!agent) return invalid(`Assignment ${n}: "agent" must be "perplexity" or "gemini".`);
    const cfg = ctx.config.agents[agent];
    if (!cfg.enabled) {
      warnings.push(`Assignment ${n} is for ${SESSION_LABEL[agent]}, which is disabled; not used.`);
      continue;
    }
    // The configured conversation is the only target: a different URL is refused, never followed.
    if (typeof a.session_url === 'string' && a.session_url.trim() && !/^(USER_)?CONFIGURED_URL$/i.test(a.session_url.trim()) && !sameConversation(a.session_url, cfg.url)) {
      return invalid(`Assignment ${n} names a ${SESSION_LABEL[agent]} conversation that is not the configured one. The configured conversation is always used; correct session_url or leave it out.`);
    }
    if (typeof a.drive_folder === 'string' && a.drive_folder.trim() && !/^(PROJECT_FOLDER|CONFIGURED_FOLDER)$/i.test(a.drive_folder.trim())) {
      const folder = parseDriveFolder(a.drive_folder);
      if (!folder || (ctx.config.driveFolderId && folder !== ctx.config.driveFolderId)) {
        return invalid(`Assignment ${n} names a Google Drive folder that is not the configured one.`);
      }
    }
    if (!ctx.config.driveFolderId) return invalid('No Google Drive folder is configured for this project.');
    const id = typeof a.research_id === 'string' && a.research_id.trim() ? a.research_id.trim() : researchId;
    if (!RESEARCH_ID.test(id)) return invalid(`Assignment ${n}: research_id is not a short id.`);
    if (used.has(id.toLowerCase())) return invalid(`Research id "${id}" was used by an earlier round. Use a new research id so earlier documents cannot be mistaken for new ones.`);
    if (typeof a.prompt !== 'string' || !a.prompt.trim()) return invalid(`Assignment ${n} (${SESSION_LABEL[agent]}) has no prompt.`);
    const prompt = a.prompt;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) return invalid(`Assignment ${n}'s prompt contains unsupported control characters.`);
    if (prompt.length > PROTOCOL_LIMITS.maxPromptChars) return invalid(`Assignment ${n}'s prompt is longer than ${PROTOCOL_LIMITS.maxPromptChars} characters.`);
    const objective = str(a.objective, PROTOCOL_LIMITS.maxObjectiveChars) ?? prompt.split('\n')[0]!.slice(0, 200);
    let expectedFile = typeof a.expected_file === 'string' ? clean(a.expected_file) : '';
    if (expectedFile.length > PROTOCOL_LIMITS.maxFileNameChars || /[\\/]/.test(expectedFile)) return invalid(`Assignment ${n}: expected_file must be a file name of at most ${PROTOCOL_LIMITS.maxFileNameChars} characters, without slashes.`);
    if (!expectedFile) expectedFile = defaultFileName(id, agent);
    const count = (perAgent.get(agent) ?? 0) + 1;
    if (count > PROTOCOL_LIMITS.maxPerAgent) return invalid(`More than ${PROTOCOL_LIMITS.maxPerAgent} assignments for ${SESSION_LABEL[agent]} in one round.`);
    if (out.some((x) => x.agent === agent && x.expectedFile.toLowerCase() === expectedFile.toLowerCase())) {
      return invalid(`Two ${SESSION_LABEL[agent]} assignments expect the same file "${expectedFile}"; they could not be told apart in Drive.`);
    }
    perAgent.set(agent, count);
    out.push({
      agent,
      researchId: id,
      round,
      objective,
      prompt,
      deliverables: list(a.deliverables),
      driveFolderId: ctx.config.driveFolderId,
      expectedFile,
      completionRequirements: list(a.completion_requirements),
    });
  }
  if (out.length > PROTOCOL_LIMITS.maxAssignments) return invalid(`More than ${PROTOCOL_LIMITS.maxAssignments} assignments in one round.`);
  if (!out.length) return invalid('The reply has no usable assignments and does not declare the research complete.');
  return { kind: 'delegation', researchId, round, assignments: out, warnings, source };
}

/**
 * Fallback for a human-readable reply:
 *
 *   Research ID: DFS-002
 *   Round: 2
 *   ## Perplexity
 *   Objective: …
 *   Expected file: …
 *   Prompt:
 *   …(until the next agent heading)
 *
 * or a line starting with "RESEARCH COMPLETE". Returns the same shape as the JSON.
 */
function parseText(reply: string): Record<string, unknown> | undefined {
  const text = reply.replace(/\r\n?/g, '\n');
  const complete = text.match(/^\s*\**\s*research complete\b[^\n]*\n?([\s\S]*)$/im);
  if (complete) return { type: 'research_complete', completion: true, final_summary: complete[1]!.trim() };
  const researchId = text.match(/^\s*\**research id\**\s*:\s*\**\s*([^\s*]+)/im)?.[1];
  const round = text.match(/^\s*\**round\**\s*:\s*\**\s*(\d+)/im)?.[1];
  const heading = /^\s*(?:#{1,4}\s*)?\**(perplexity|gemini)\b[^\n]*$/gim;
  const starts = [...text.matchAll(heading)].filter((m) => /^\s*(#|\*\*)|:\s*\**\s*$|assignment/i.test(m[0]));
  if (!researchId || !round || !starts.length) return undefined;
  const assignments = starts.map((m, i) => {
    const body = text.slice(m.index! + m[0].length, starts[i + 1]?.index ?? text.length);
    const field = (name: string) => body.match(new RegExp(`^\\s*\\**${name}\\**\\s*:\\s*(.+)$`, 'im'))?.[1]?.replace(/\*+$/, '').trim();
    const prompt = body.match(/^\s*\**prompt\**\s*:\s*\**\s*\n?([\s\S]*)$/im)?.[1]?.trim();
    return {
      agent: m[1]!.toLowerCase(),
      objective: field('objective'),
      expected_file: field('expected file'),
      deliverables: field('deliverables')?.split(/\s*[;,]\s*/),
      prompt,
    };
  });
  return { type: 'research_delegation', research_id: researchId, round: Number(round), assignments };
}

export function correctionPrompt(error: string, marker: string): string {
  return [
    `[Browser Agent · ref ${marker}]`,
    `Your last reply could not be used: ${error}`,
    'Nothing was sent to the research agents. Reply again with exactly one JSON object in a ```json code block: either "research_delegation" (with a new research_id, a higher round and the assignments) or "research_complete".',
  ].join('\n');
}

export function initCorrectionPrompt(error: string, marker: string): string {
  return [`[Browser Agent · ref ${marker}]`, `Your last reply could not be used: ${error}`, 'Reply again with exactly one "research_config" JSON object in a ```json code block, as described in the setup message.'].join('\n');
}

/* ------------------------------------------------------------------ */
/* Agents                                                              */
/* ------------------------------------------------------------------ */

export interface AgentPromptInput {
  agent: LoopAgent;
  researchId: string;
  round: number;
  prompt: string;
  deliverables: string[];
  driveFolderId: string;
  expectedFile: string;
  completionRequirements: string[];
  role?: string;
  documentFormat?: string;
  /** Unlinked loops on protocol v2 (#35): the envelope assignment; the reply is a v2 delivery report. */
  envelope?: { assignmentId: string; evidenceIds: string[] };
}

/** The exact text typed into the agent's conversation: the coordinator's prompt plus how to publish and report. */
export function agentPrompt(a: AgentPromptInput, marker: string): string {
  const e = a.envelope;
  const report = e
    ? { type: 'delivery_receipt', assignment_id: e.assignmentId, agent_id: a.agent, wave_id: a.researchId, document_title: a.expectedFile, drive_url: 'https://docs.google.com/document/d/…', file_id: '…', evidence_ids: e.evidenceIds, status: 'published' }
    : { type: 'publication_report', research_id: a.researchId, agent: a.agent, document_title: a.expectedFile, drive_url: 'https://docs.google.com/document/d/…', file_id: '…', status: 'published' };
  return [
    `[Research task ${a.researchId} · ${e ? `assignment ${e.assignmentId} · ` : ''}round ${a.round} · ${SESSION_LABEL[a.agent]} · ref ${marker}]`,
    ...(a.role ? [`Your role: ${a.role}`] : []),
    '',
    a.prompt,
    '',
    '---',
    ...(a.deliverables.length ? [`Deliverables: ${a.deliverables.join('; ')}`] : []),
    ...(a.completionRequirements.length ? [`Completion requirements: ${a.completionRequirements.join('; ')}`] : []),
    ...(a.documentFormat ? [`Document format: ${a.documentFormat}`] : []),
    'When the research is complete:',
    `1. Publish it with your Google Drive integration as one Google Doc named exactly "${a.expectedFile}" in this folder: ${driveFolderUrl(a.driveFolderId)}`,
    ...(e ? [`   Write the research ID ${a.researchId} and the assignment ID ${e.assignmentId}${e.evidenceIds.length ? ` and the evidence IDs ${e.evidenceIds.join(', ')}` : ''} in the document.`] : []),
    '2. End your reply with this JSON block, filled in with the real document title, URL and file id:',
    '```json',
    JSON.stringify(report),
    '```',
    'If you could not publish, set "status" to "failed" and say why. Do not report a document that does not exist.',
  ].join('\n');
}

export function publicationFollowup(a: Pick<AgentPromptInput, 'researchId' | 'agent' | 'driveFolderId' | 'expectedFile'> & { envelope?: { assignmentId: string } }, marker: string, problem: string): string {
  const e = a.envelope;
  return [
    `[Research task ${a.researchId} · ${e ? `assignment ${e.assignmentId} · ` : ''}${SESSION_LABEL[a.agent]} · ref ${marker}]`,
    `The document for research ${a.researchId} could not be found in Google Drive: ${problem}`,
    e
      ? `Please publish your research now as a Google Doc named exactly "${a.expectedFile}" in ${driveFolderUrl(a.driveFolderId)}, with the research ID and assignment ID ${e.assignmentId} written in it, then reply with the delivery_receipt JSON block (assignment_id, agent_id, wave_id, document_title, drive_url, file_id, evidence_ids, status).`
      : `Please publish your research now as a Google Doc named exactly "${a.expectedFile}" in ${driveFolderUrl(a.driveFolderId)}, then reply with the publication_report JSON block (research_id, agent, document_title, drive_url, file_id, status).`,
  ].join('\n');
}

const isReport = (v: unknown) => isRecord(v) && (v.type === 'publication_report' || ('research_id' in v && ('drive_url' in v || 'file_id' in v)));

/** The agent's publication report, from its JSON block or, failing that, from Docs links in the text. */
export function parsePublicationReport(reply: string): PublicationReport | undefined {
  if (!reply?.trim() || reply.length > PROTOCOL_LIMITS.maxReplyChars) return undefined;
  const found = jsonCandidates(reply.trim(), isReport);
  // Take the last block: the agent may quote the template before filling it in.
  const o = found.at(-1);
  if (o) {
    const r: PublicationReport = {};
    const researchId = str(o.research_id, 64);
    if (researchId) r.researchId = researchId;
    const agent = str(o.agent, 40);
    if (agent) r.agent = agent.toLowerCase();
    const title = str(o.document_title, PROTOCOL_LIMITS.maxFileNameChars);
    if (title) r.title = title;
    const url = typeof o.drive_url === 'string' ? o.drive_url.trim() : '';
    if (parseDriveFileId(url)) r.url = url;
    const fileId = parseDriveFileId(typeof o.file_id === 'string' ? o.file_id : undefined) ?? parseDriveFileId(url);
    if (fileId) r.fileId = fileId;
    const status = str(o.status, 40);
    if (status) r.status = status.toLowerCase();
    return r;
  }
  const links = [...reply.matchAll(/https:\/\/(?:docs|drive)\.google\.com\/[^\s)\]>"'`]+/g)].map((m) => m[0]).filter((u) => parseDriveFileId(u));
  const unique = [...new Set(links)];
  if (unique.length === 1) return { url: unique[0]!, fileId: parseDriveFileId(unique[0])!, status: 'unstructured' };
  return undefined;
}
