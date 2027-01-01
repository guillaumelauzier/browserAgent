/**
 * Research orchestration privacy boundary (#44). See PRIVACY.md.
 *
 *  - Inventory of every private field the orchestration keeps, where it is
 *    stored, and the sinks it must never reach.
 *  - Redaction for logs and diagnostics (re-exported from the shared module the
 *    logger uses, so every log record is redacted by construction).
 *  - Owner-initiated local backup export with an explicit warning, and an
 *    all-or-nothing import that validates before anything is written.
 *
 * Nothing here talks to the network or to chrome.storage.sync. The registry is
 * stored in IndexedDB (`orchestrationRegistry`), which is local to this browser
 * profile; that is not protection against a compromised device.
 */
import { redactPrivate } from '../../shared/privacy/redaction';
import { REGISTRY_SCHEMA_VERSION, validateProject, validateRegistry, type RegistryProject } from './registry';

export { classifyPrivateUrl, findPrivateLeaks, isPrivateKey, redactPrivate, redactValue, type PrivateKind, type PrivateLeak } from '../../shared/privacy/redaction';

export interface PrivateFieldEntry {
  /** Dotted path; `[]` marks an array element. */
  path: string;
  /** Where the value lives (always local to this browser profile). */
  store: string;
  what: string;
}

/**
 * Every private field of the orchestration data model. These values must
 * never be written to GitHub (code, fixtures, issues, PRs, commits), CI logs or
 * artifacts, telemetry, crash reports, diagnostics, console logs, the audit
 * log, chrome.storage.sync, or any webpage or agent other than the provider
 * conversation they belong to. Real values exist only in local extension
 * storage and in an owner-made local backup file.
 */
export const PRIVATE_FIELD_INVENTORY: readonly PrivateFieldEntry[] = [
  // Expanded registry (#28), IndexedDB store `orchestrationRegistry`.
  { path: 'RegistryProject.name', store: 'IndexedDB orchestrationRegistry', what: 'Real project name' },
  { path: 'RegistryProject.description', store: 'IndexedDB orchestrationRegistry', what: 'Project description (may describe the research)' },
  { path: 'RegistryProject.coordinator.active.conversationUrl', store: 'IndexedDB orchestrationRegistry', what: 'Active ChatGPT coordinator conversation URL' },
  { path: 'RegistryProject.coordinator.archived[].conversationUrl', store: 'IndexedDB orchestrationRegistry', what: 'Archived coordinator generations (rollover history, #31)' },
  { path: 'RegistryProject.researchers[].conversationUrl', store: 'IndexedDB orchestrationRegistry', what: 'Perplexity / Gemini researcher conversation URLs' },
  { path: 'RegistryProject.researchers[].role', store: 'IndexedDB orchestrationRegistry', what: 'Researcher role text (part of the prompt)' },
  { path: 'RegistryProject.researchers[].account', store: 'IndexedDB orchestrationRegistry', what: 'Account binding (Google account index and label)' },
  { path: 'RegistryProject.drive.folderId', store: 'IndexedDB orchestrationRegistry', what: 'Google Drive output folder ID' },
  { path: 'RegistryProject.drive.registerSpreadsheetId', store: 'IndexedDB orchestrationRegistry', what: 'Research register spreadsheet ID' },
  { path: 'RegistryProject.drive.registerRange', store: 'IndexedDB orchestrationRegistry', what: 'Register sheet range' },
  { path: 'RegistryProject.drive.libraryFolderIds[]', store: 'IndexedDB orchestrationRegistry', what: 'Reference library folder IDs' },
  { path: 'RegistryProject.legacy.loopProjectId', store: 'IndexedDB orchestrationRegistry', what: 'Mapping to the legacy loop project' },
  // Master prompts and durable state (#30/#31/#36).
  { path: 'orchestrationPrompts[*] (master prompt versions)', store: 'IndexedDB orchestrationPrompts', what: 'Master prompt text and versions' },
  { path: 'orchestrationState[*] (leases, rollover intents, receipts)', store: 'IndexedDB orchestrationState', what: 'Execution history, including new coordinator URLs written by rollover' },
  // Legacy research loop (M7), IndexedDB `loopProjects` / `loopTurns` / `loopAssignments`.
  { path: 'LoopProject.config.projectName', store: 'IndexedDB loopProjects', what: 'Real project name' },
  { path: 'LoopProject.config.coordinatorUrl', store: 'IndexedDB loopProjects', what: 'ChatGPT coordinator conversation URL' },
  { path: 'LoopProject.config.agents.<agent>.url', store: 'IndexedDB loopProjects', what: 'Perplexity / Gemini conversation URLs' },
  { path: 'LoopProject.config.agents.<agent>.role', store: 'IndexedDB loopProjects', what: 'Agent role text' },
  { path: 'LoopProject.config.driveFolderId', store: 'IndexedDB loopProjects', what: 'Google Drive folder ID' },
  { path: 'LoopProject.config.{description,documentFormat,workflowInstructions,completionCriteria}', store: 'IndexedDB loopProjects', what: 'Master prompt content' },
  { path: 'LoopProject.proposed.{perplexityUrl,geminiUrl,driveFolderId}', store: 'IndexedDB loopProjects', what: 'Coordinator-proposed URLs awaiting owner confirmation' },
  { path: 'LoopProject.sessionChecks.<session>.url', store: 'IndexedDB loopProjects', what: 'Observed conversation URL' },
  { path: 'LoopProject.orchestration.researcherChecks.<researcherId>.url', store: 'IndexedDB loopProjects', what: 'Checked pool researcher conversation URL' },
  { path: 'LoopProject.coordinatorArchive[].conversationUrl', store: 'IndexedDB loopProjects', what: 'Earlier coordinator conversations of an unlinked loop (rollover history, #31)' },
  { path: 'LoopProject.coordinatorRollover.{oldUrl,newUrl,handoff}', store: 'IndexedDB loopProjects', what: 'Unlinked loop rollover intent: coordinator URLs and the handoff text' },
  { path: 'RolloverIntent.auto.{master,newChatUrl,tabId} (and LoopProject.coordinatorRollover.auto)', store: 'IndexedDB orchestrationState / loopProjects', what: 'Automatic rollover (#31): the master prompt part of the handoff, the ChatGPT new-chat origin and the local tab ID' },
  { path: 'ChatTurn.{url,text,reply}', store: 'IndexedDB loopTurns', what: 'Prompts sent and replies received (research history)' },
  { path: 'LoopAssignment (prompt, publication report, Drive file IDs, recovery intent)', store: 'IndexedDB loopAssignments', what: 'Research history' },
  // Project-scoped verification profiles (Session 03, src/research/verification/profileStore.ts).
  { path: 'verificationProfiles.profiles.<projectId>.{accountId,submissionFolders,registerWorksheet,recovery}', store: 'chrome.storage.local verificationProfiles', what: 'Bound Google account ID, researcher submission folder IDs, recovery consent snapshot and register worksheet per project' },
  { path: 'verificationFileIndex.<projectId>[].{fileId,assignmentId,waveId}', store: 'chrome.storage.local verificationFileIndex', what: 'Per-project Drive file ID to assignment lookup hint (never evidence)' },
  { path: 'verificationChangeTokens.projects.<projectId>.{token,accountId}', store: 'chrome.storage.local verificationChangeTokens', what: 'Per-project Drive changes-feed page token and the opaque account ID it was taken with (a hint, never evidence)' },
  // Outside orchestration (#44 G12): the same rules apply to every private value the extension keeps.
  { path: 'CrmState.{queue,captures,inputs} (contacts, emails, phones, LinkedIn profile links)', store: 'chrome.storage.local crm', what: 'CRM contact data (#70/#75)' },
  { path: 'CrmState.config and sync jobs (spreadsheet ID, sheet ID, sheet intents)', store: 'chrome.storage.local crm', what: 'CRM spreadsheet reference' },
  { path: 'google.clientId', store: 'chrome.storage.local', what: 'Google OAuth client ID the owner entered' },
  { path: 'Google access token (and google.grant)', store: 'chrome.storage.session', what: 'OAuth access token, cleared when the browser closes' },
  { path: 'provider.apiKey', store: 'chrome.storage.local', what: 'Model provider API key (shown only as a 4-character hint)' },
  { path: 'Memory records (content, provenance)', store: 'IndexedDB browser-intelligence-agent-memory', what: 'Per-site notes from completed tasks' },
  { path: 'QA runs, findings and owner notes (redacted before they are stored)', store: 'IndexedDB browser-intelligence-agent-qa', what: 'Test results of the owner\'s sites (#355)' },
  { path: 'github.token', store: 'chrome.storage.local', what: 'GitHub token for posting QA findings, never shown again (#356)' },
  { path: 'qa.projectRepositories', store: 'chrome.storage.local', what: 'GitHub repository and labels per QA project (#356)' },
  { path: 'QA issue links and open posts (repository, issue number, account, digests)', store: 'IndexedDB browser-intelligence-agent-qa-issues', what: 'Which finding went to which GitHub issue (#356)' },
  { path: 'QA retest setup, run conditions and results (site address, environment, audience, builds)', store: 'IndexedDB browser-intelligence-agent-qa-retests', what: 'Which build of the owner\'s sites was retested, and how it ended (#357)' },
  { path: 'businessDirectories', store: 'chrome.storage.local', what: 'Venture market brief and owner decisions, authorized Sheets account and worksheet IDs, verified cell values and pending intent (#369)' },
  { path: 'businessWorkspaces', store: 'chrome.storage.local', what: 'Private venture profiles, company evidence and review history (#367–#368); no raw site data or registry files' },
  { path: 'jobApplications (employer, role, status, dates, evidence, file names)', store: 'chrome.storage.local', what: 'Applications the owner sent or prepared (#364); never the answers' },
  { path: 'jobApplicationSheet (spreadsheet ID and title, account ID, exported cells)', store: 'chrome.storage.local', what: 'The Google Sheet the owner chose for application statuses (#364)' },
  { path: 'Candidate profiles (facts, file references, drafts)', store: 'IndexedDB browser-intelligence-agent-candidate', what: 'CV facts and application drafts (#342); file content is not stored' },
  { path: 'Local tables (rows)', store: 'IndexedDB tables', what: 'Imported CSV data' },
  { path: 'Workflow runs and checkpoints (inputs, step results)', store: 'IndexedDB checkpoints', what: 'Workflow run history' },
  { path: 'AuditEntry.{action,targetSummary,origin}', store: 'IndexedDB audit', what: 'Action history (private addresses masked on write)' },
  // The owner-made local backup file (item 10): a copy of the private values above, never uploaded.
  { path: 'RegistryBackup.{projects,promptLibrary,loops}', store: 'Owner-made local backup file (bia-registry-backup-*.json)', what: 'Registry projects, master prompt versions and unlinked loop configurations' },
];

/** Where private fields must never go. Tests and the CI scan cover each one. */
export const PROHIBITED_SINKS = [
  'the chrome.storage sync area (synchronised to the Google account)',
  'console / logger / audit log (redacted instead)',
  'diagnostics and crash reports',
  'telemetry (the extension has none)',
  'GitHub code, fixtures, issues, PRs, commits and CI logs or artifacts',
  'web pages and agents other than the conversation the value belongs to',
  'public share links (never created)',
] as const;

/* ------------------------------------------------------------------ */
/* Local backup export / import                                        */
/* ------------------------------------------------------------------ */

export const BACKUP_FORMAT = 'bia-registry-backup' as const;
/**
 * Current backup version. Version 2 (the full local backup, item 10) adds the
 * master prompt library, unlinked loop configurations, session-tab
 * preferences and the research scheduling settings to the registry projects
 * of version 1. Version 1 files are still read (projects only).
 */
export const BACKUP_VERSION = 2 as const;
/** Every version this build can restore. */
export const READABLE_BACKUP_VERSIONS: readonly number[] = [1, 2];

/**
 * What a version 2 backup holds besides the registry projects. Never runtime
 * history (turns, replies, rounds, assignments, events, leases, receipts,
 * scheduler state), never tab IDs or tab associations, never credentials.
 */
export const BACKUP_SECTIONS = [
  'Researcher-pool projects (registry), with archived coordinator generations',
  'Master prompt library: every version (full template text) and the active-version records',
  'Unlinked research loop configurations (names, conversation links, Drive folder, roles, instructions, timeouts), without runtime history',
  'Session-tab preferences (on/off choices only)',
  'Research scheduling settings (numbers only)',
] as const;

export const BACKUP_WARNING =
  'PRIVATE BACKUP. This file contains your real coordinator (including archived generations), Perplexity and Gemini conversation URLs, ' +
  'Google Drive folder and register IDs, project mappings, your master prompts and your research loop configurations. Keep it on this device or your own private storage. ' +
  'Do not share it, upload it, attach it to an issue or chat, or commit it to a repository. ' +
  'Anyone with this file can find your private conversations and documents. A local file is not protected if the device is compromised.';

export class PrivacyError extends Error {
  constructor(
    message: string,
    readonly code: 'confirmation_required' | 'invalid_backup',
    readonly problems: string[] = [],
  ) {
    super(message);
    this.name = 'PrivacyError';
  }
}

export interface RegistryBackup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  warning: string;
  exportedAt: number;
  projects: RegistryProject[];
  /** Version 2 sections (./fullBackup.ts); absent sections were not available to the export. */
  promptLibrary?: { versions: unknown[]; activations: unknown[] };
  loops?: unknown[];
  sessionTabPreferences?: unknown;
  schedulerConfig?: unknown;
}

/** Version 2 sections handed to the export (already reduced to what may be backed up). */
export type BackupSections = Pick<RegistryBackup, 'promptLibrary' | 'loops' | 'sessionTabPreferences' | 'schedulerConfig'>;

export interface BackupExport {
  /** Show this to the owner before saving the file. */
  warning: string;
  /** Suggested local file name (matches a .gitignore pattern). */
  fileName: string;
  json: string;
}

/**
 * Serialises the registry for an owner-made local backup. Refuses unless the
 * owner explicitly confirmed (an action, never automatic). The file is handed
 * back to the caller for a local download only: nothing is uploaded or shared.
 */
export function exportRegistryBackup(projects: readonly RegistryProject[], opts: { ownerConfirmed: boolean; now?: number; sections?: BackupSections }): BackupExport {
  if (opts.ownerConfirmed !== true) {
    throw new PrivacyError('Exporting the registry needs your explicit confirmation: the backup contains private conversation URLs and Drive IDs.', 'confirmation_required');
  }
  const now = opts.now ?? Date.now();
  const backup: RegistryBackup = { format: BACKUP_FORMAT, version: BACKUP_VERSION, warning: BACKUP_WARNING, exportedAt: now, projects: projects.map((p) => structuredClone(p)), ...structuredClone(opts.sections ?? {}) };
  const day = new Date(now).toISOString().slice(0, 10);
  return { warning: BACKUP_WARNING, fileName: `bia-registry-backup-${day}.json`, json: JSON.stringify(backup, null, 2) };
}

export type BackupImport = { ok: true; projects: RegistryProject[] } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Shape check before validateProject, which assumes the structure exists. */
function shapeProblems(p: unknown, i: number): string[] {
  const at = `Project ${i + 1}`;
  if (!isObj(p)) return [`${at} is not an object.`];
  const out: string[] = [];
  if (typeof p.id !== 'string') out.push(`${at}: missing id.`);
  if (typeof p.name !== 'string') out.push(`${at}: missing name.`);
  const c = p.coordinator;
  if (!isObj(c) || !isObj(c.active) || typeof c.active.conversationUrl !== 'string' || !Array.isArray(c.archived) || !c.archived.every((g) => isObj(g) && typeof g.conversationUrl === 'string')) {
    out.push(`${at}: the coordinator is malformed.`);
  }
  if (!Array.isArray(p.researchers) || !p.researchers.every(isObj)) out.push(`${at}: the researchers are malformed.`);
  if (!Array.isArray(p.retiredAgentIds)) out.push(`${at}: retiredAgentIds is missing.`);
  if (!isObj(p.drive) || !Array.isArray(p.drive.libraryFolderIds)) out.push(`${at}: the Drive mapping is malformed.`);
  return out;
}

/**
 * Parses and validates a backup. All-or-nothing: either every project is valid
 * (individually, and together with `existing` projects that the backup does
 * not replace) and all are returned, or nothing is returned and the caller
 * writes nothing. Error messages never echo URLs from the file.
 */
export function importRegistryBackup(json: string, existing: readonly RegistryProject[] = []): BackupImport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, errors: ['The backup is not valid JSON.'] };
  }
  if (!isObj(parsed) || parsed.format !== BACKUP_FORMAT) return { ok: false, errors: ['This is not a BrowserAgent registry backup.'] };
  if (!READABLE_BACKUP_VERSIONS.includes(parsed.version as number)) return { ok: false, errors: [`Unsupported backup version ${String(parsed.version)}.`] };
  if (!Array.isArray(parsed.projects)) return { ok: false, errors: ['The backup has no project list.'] };

  const errors: string[] = [];
  const projects: RegistryProject[] = [];
  parsed.projects.forEach((raw, i) => {
    const shape = shapeProblems(raw, i);
    if (shape.length) {
      errors.push(...shape);
      return;
    }
    const p = raw as RegistryProject;
    if (p.schemaVersion !== REGISTRY_SCHEMA_VERSION) {
      errors.push(`Project ${i + 1}: unsupported registry schema version.`);
      return;
    }
    const problems = validateProject(p);
    if (problems.length) errors.push(...problems.map((m) => `Project ${i + 1}: ${m}`));
    else projects.push(structuredClone(p));
  });
  if (errors.length) return { ok: false, errors: errors.map(redactPrivate) };

  const replaced = new Set(projects.map((p) => p.id));
  const cross = validateRegistry([...existing.filter((p) => !replaced.has(p.id)), ...projects]);
  if (cross.length) return { ok: false, errors: cross.map(redactPrivate) };
  return { ok: true, projects };
}
