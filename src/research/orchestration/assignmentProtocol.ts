/**
 * Research assignment protocol v2 for variable researcher rosters (issue #35).
 *
 * The Milestone 7 protocol (../loop/protocol.ts) addresses researchers by
 * provider ("perplexity" | "gemini"), at most three per provider. Version 2
 * addresses them by the stable researcher IDs of the project registry (#28)
 * and validates every envelope against the wave's frozen roster snapshot:
 *
 *  - project, wave, assignment and researcher IDs on every assignment;
 *  - any number of assignments per provider and several per researcher;
 *  - unknown researchers, provider mismatches, duplicate assignment IDs,
 *    reused wave/assignment IDs and unauthorized destinations are rejected;
 *  - every required researcher in the snapshot must receive work; optional
 *    researchers may be skipped;
 *  - `required` comes from the snapshot, never from the model;
 *  - the wave nonce ties a reply to the exact "Next" that asked for it (#32).
 *
 * Replies are untrusted model output: only documented fields are read, every
 * value is bounded, and prompts are kept verbatim (Markdown preserved; only
 * control characters are removed).
 */
import { clean, isRecord, jsonCandidates } from '../delegation';
import { parseDriveFileId, parseDriveFolder } from '../loop/identity';
import { parseDeliveryUrl } from './deliveryReferences';
import type { ResearcherProvider, RosterSnapshot } from './registry';

export const ASSIGNMENT_PROTOCOL = 'bia.assignments/v2';
export const SUPPORTED_PROTOCOLS: readonly string[] = [ASSIGNMENT_PROTOCOL];

export const ENVELOPE_LIMITS = {
  maxReplyChars: 1_000_000,
  maxAssignments: 200,
  maxPerAgent: 3,
  maxPromptChars: 20_000,
  maxObjectiveChars: 2_000,
  maxItems: 20,
  maxItemChars: 500,
  maxFileNameChars: 200,
  maxEvidenceIds: 50,
  maxSummaryChars: 100_000,
};

export const WAVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const ASSIGNMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
export const EVIDENCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
export const NONCE_RE = /^[a-z0-9-]{8,64}$/;

export interface AssignmentV2 {
  assignmentId: string;
  agentId: string;
  provider: ResearcherProvider;
  /** From the roster snapshot. */
  required: boolean;
  objective: string;
  /** Verbatim prompt (Markdown preserved). */
  prompt: string;
  deliverables: string[];
  expectedFile: string;
  /** Authorized Drive folder the document must be published in. */
  driveFolderId: string;
  /** Evidence/resource IDs the coordinator expects this assignment to produce (#38). */
  evidenceIds: string[];
  completionRequirements: string[];
  /**
   * Additive, optional (M03, Perplexity 32–34): further parts of the research
   * package besides the main document, e.g. an evidence-log Sheet with a
   * minimum row count. Absent on envelopes that do not declare any.
   */
  requiredDeliverables?: RequiredDeliverable[];
}

/** One declared part of an assignment's research package (M03). */
export interface RequiredDeliverable {
  kind: 'doc' | 'sheet';
  /** Case-insensitive text the part's file name must contain. */
  nameContains: string;
  /** Sheets only: data rows (header excluded) the sheet must hold. */
  minRows?: number;
  /** `evidence_log`: the package's evidence log (reported as such when missing). */
  role?: 'evidence_log';
}

export const PACKAGE_LIMITS = { maxParts: 5, maxNameChars: 120, maxRows: 100_000 };

/**
 * Parses `required_deliverables` (and the `evidence_log` shorthand) of one
 * assignment. Undefined when neither is present; an error string when either
 * is malformed. Every value is bounded; unknown keys are ignored.
 */
export function parseRequiredDeliverables(a: Record<string, unknown>): RequiredDeliverable[] | string | undefined {
  const raw = a.required_deliverables;
  const log = a.evidence_log;
  if ((raw === undefined || raw === null) && (log === undefined || log === null || log === false)) return undefined;
  const items: unknown[] = [];
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) return '"required_deliverables" must be a list.';
    items.push(...raw);
  }
  if (log !== undefined && log !== null && log !== false) {
    if (log === true) items.push({ kind: 'sheet', role: 'evidence_log' });
    else if (isRecord(log)) items.push({ kind: 'sheet', ...log, role: 'evidence_log' });
    else return '"evidence_log" must be true or an object.';
  }
  if (items.length > PACKAGE_LIMITS.maxParts) return `At most ${PACKAGE_LIMITS.maxParts} required deliverables per assignment.`;
  const out: RequiredDeliverable[] = [];
  for (const it of items) {
    if (!isRecord(it)) return 'Each required deliverable must be an object.';
    const kind = it.kind;
    if (kind !== 'doc' && kind !== 'sheet') return 'A required deliverable\'s "kind" must be "doc" or "sheet".';
    const role = it.role === 'evidence_log' ? 'evidence_log' : undefined;
    const name = typeof it.name_contains === 'string' ? clean(it.name_contains) : role ? 'Evidence Log' : '';
    if (!name || name.length > PACKAGE_LIMITS.maxNameChars || /[\\/]/.test(name)) return 'A required deliverable needs a short "name_contains" without slashes.';
    const d: RequiredDeliverable = { kind, nameContains: name };
    if (it.min_rows !== undefined && it.min_rows !== null) {
      if (kind !== 'sheet' || typeof it.min_rows !== 'number' || !Number.isInteger(it.min_rows) || it.min_rows < 0 || it.min_rows > PACKAGE_LIMITS.maxRows) return '"min_rows" must be a whole number, and only on a sheet.';
      d.minRows = it.min_rows;
    }
    if (role) d.role = role;
    out.push(d);
  }
  return out;
}

export interface WaveEnvelope {
  protocol: typeof ASSIGNMENT_PROTOCOL;
  projectId: string;
  waveId: string;
  wave: number;
  nonce: string;
  assignments: AssignmentV2[];
}

export type EnvelopeResult =
  | { kind: 'wave'; envelope: WaveEnvelope; warnings: string[] }
  | { kind: 'complete'; projectId: string; nonce: string; summary: string; deliverables: string[]; warnings: string[] }
  | { kind: 'invalid'; error: string; warnings: string[] };

export interface EnvelopeContext {
  /** The wave's frozen roster (#28 snapshotRoster). */
  roster: RosterSnapshot;
  /** The nonce written into the "Next" message this reply answers. */
  expectedNonce: string;
  /** Folders assignments may publish into (the project folder, by default). */
  authorizedFolderIds: readonly string[];
  usedWaveIds: readonly string[];
  usedAssignmentIds: readonly string[];
  /** Highest wave number accepted so far (0 before the first). */
  lastWave: number;
}

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = clean(v);
  return s && s.length <= max ? s : undefined;
}

function list(v: unknown, re?: RegExp, max = ENVELOPE_LIMITS.maxItems): string[] | undefined {
  if (v === undefined || v === null) return [];
  const arr = typeof v === 'string' ? [v] : v;
  if (!Array.isArray(arr) || arr.length > max) return undefined;
  const out: string[] = [];
  for (const x of arr) {
    const s = str(x, ENVELOPE_LIMITS.maxItemChars);
    if (!s || (re && !re.test(s))) return undefined;
    out.push(s);
  }
  return out;
}

const isEnvelope = (v: unknown) => isRecord(v) && (v.type === 'research_assignments' || v.type === 'research_complete');

/** Parses and validates the coordinator's reply to a v2 "Next". */
export function parseWaveEnvelope(reply: string, ctx: EnvelopeContext): EnvelopeResult {
  const warnings: string[] = [];
  const invalid = (error: string): EnvelopeResult => ({ kind: 'invalid', error, warnings });
  if (!reply?.trim()) return invalid('The coordinator sent an empty reply.');
  if (reply.length > ENVELOPE_LIMITS.maxReplyChars) return invalid("The coordinator's reply is too long.");
  const found = jsonCandidates(reply.trim(), isEnvelope);
  if (found.length !== 1) return invalid(found.length ? `The reply contains ${found.length} envelopes; expected exactly one.` : 'The reply contains no research_assignments or research_complete JSON object.');
  const o = found[0]!;

  if (o.protocol !== ASSIGNMENT_PROTOCOL) return invalid(`Unsupported protocol ${JSON.stringify(o.protocol ?? null)}; expected "${ASSIGNMENT_PROTOCOL}".`);
  if (o.project_id !== ctx.roster.projectId) return invalid('The envelope is for a different project.');
  if (o.nonce !== ctx.expectedNonce) return invalid('The envelope does not answer the latest "Next" (nonce mismatch): it may be stale or copied.');
  const known = new Set(['type', 'protocol', 'project_id', 'wave_id', 'wave', 'nonce', 'assignments', 'completion', 'final_summary', 'final_deliverables']);
  const extra = Object.keys(o).filter((k) => !known.has(k));
  if (extra.length) warnings.push(`Ignored field(s): ${extra.slice(0, 5).join(', ')}.`);

  if (o.type === 'research_complete') {
    if (o.assignments !== undefined && (!Array.isArray(o.assignments) || o.assignments.length)) return invalid('A completion envelope cannot carry assignments.');
    const deliverables = list(o.final_deliverables);
    if (!deliverables) return invalid('"final_deliverables" must be a short list.');
    return { kind: 'complete', projectId: ctx.roster.projectId, nonce: ctx.expectedNonce, summary: str(o.final_summary, ENVELOPE_LIMITS.maxSummaryChars) ?? '', deliverables, warnings };
  }
  if (o.completion !== undefined && o.completion !== false) return invalid('"completion" must be false in an assignments envelope.');

  const waveId = typeof o.wave_id === 'string' ? o.wave_id.trim() : '';
  if (!WAVE_ID_RE.test(waveId)) return invalid('"wave_id" is missing or not a short ID.');
  if (ctx.usedWaveIds.some((w) => w.toLowerCase() === waveId.toLowerCase())) return invalid(`Wave ID "${waveId}" was already used.`);
  const wave = typeof o.wave === 'number' ? o.wave : NaN;
  if (!Number.isInteger(wave) || wave < 1 || wave > 100_000) return invalid('"wave" must be a whole number.');
  if (wave <= ctx.lastWave) return invalid(`Wave ${wave} is not after the last wave (${ctx.lastWave}).`);
  if (!Array.isArray(o.assignments) || !o.assignments.length) return invalid('"assignments" must be a non-empty list.');
  if (o.assignments.length > ENVELOPE_LIMITS.maxAssignments) return invalid(`More than ${ENVELOPE_LIMITS.maxAssignments} assignments in one wave.`);

  const byAgent = new Map(ctx.roster.agents.map((a) => [a.agentId, a]));
  const usedAssignments = new Set(ctx.usedAssignmentIds.map((x) => x.toLowerCase()));
  const seenAssignments = new Set<string>();
  const perAgent = new Map<string, number>();
  const files = new Set<string>();
  const authorized = new Set(ctx.authorizedFolderIds);
  const out: AssignmentV2[] = [];

  for (const [i, a] of o.assignments.entries()) {
    const n = `Assignment ${i + 1}`;
    if (!isRecord(a)) return invalid(`${n} is not an object.`);
    const assignmentId = typeof a.assignment_id === 'string' ? a.assignment_id.trim() : '';
    if (!ASSIGNMENT_ID_RE.test(assignmentId)) return invalid(`${n}: "assignment_id" is missing or not a short ID.`);
    const key = assignmentId.toLowerCase();
    if (seenAssignments.has(key)) return invalid(`Duplicate assignment ID "${assignmentId}".`);
    if (usedAssignments.has(key)) return invalid(`Assignment ID "${assignmentId}" was used in an earlier wave.`);
    seenAssignments.add(key);

    const agentId = typeof a.agent_id === 'string' ? a.agent_id : '';
    const entry = byAgent.get(agentId);
    if (!entry) return invalid(`${n}: researcher "${agentId.slice(0, 64)}" is not in this wave's roster.`);
    if (a.provider !== undefined && a.provider !== entry.provider) return invalid(`${n}: researcher "${agentId}" is a ${entry.provider} researcher, not ${String(a.provider).slice(0, 20)}.`);
    const count = (perAgent.get(agentId) ?? 0) + 1;
    if (count > ENVELOPE_LIMITS.maxPerAgent) return invalid(`More than ${ENVELOPE_LIMITS.maxPerAgent} assignments for researcher "${agentId}" in one wave.`);
    perAgent.set(agentId, count);

    if (typeof a.prompt !== 'string' || !a.prompt.trim()) return invalid(`${n} has no prompt.`);
    const prompt = a.prompt;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) return invalid(`${n}'s prompt contains unsupported control characters.`);
    if (prompt.length > ENVELOPE_LIMITS.maxPromptChars) return invalid(`${n}'s prompt is longer than ${ENVELOPE_LIMITS.maxPromptChars} characters.`);
    const objective = str(a.objective, ENVELOPE_LIMITS.maxObjectiveChars) ?? prompt.split('\n')[0]!.slice(0, 200);

    const rawFolder = typeof a.drive_folder === 'string' ? a.drive_folder.trim() : '';
    const folder = rawFolder ? parseDriveFolder(rawFolder) : ctx.authorizedFolderIds[0];
    if (!folder) return invalid(rawFolder ? `${n}: "drive_folder" is not a Google Drive folder.` : 'No Google Drive folder is configured for this project.');
    if (!authorized.has(folder)) return invalid(`${n}: the Drive folder is not an authorized destination for this project.`);
    if (typeof a.drive_url === 'string' && parseDriveFileId(a.drive_url)) return invalid(`${n}: assignments name a folder, not an existing document.`);

    let expectedFile = typeof a.expected_file === 'string' ? clean(a.expected_file) : '';
    if (expectedFile.length > ENVELOPE_LIMITS.maxFileNameChars || /[\\/]/.test(expectedFile)) return invalid(`${n}: "expected_file" must be a file name without slashes.`);
    if (!expectedFile) expectedFile = `${waveId}-${assignmentId}`;
    if (files.has(expectedFile.toLowerCase())) return invalid(`Two assignments expect the same file "${expectedFile}".`);
    files.add(expectedFile.toLowerCase());

    const deliverables = list(a.deliverables);
    const requirements = list(a.completion_requirements);
    const evidenceIds = list(a.evidence_ids, EVIDENCE_ID_RE, ENVELOPE_LIMITS.maxEvidenceIds);
    if (!deliverables || !requirements) return invalid(`${n}: deliverables and completion requirements must be short lists.`);
    if (!evidenceIds) return invalid(`${n}: "evidence_ids" must be a list of short IDs.`);
    if (a.required !== undefined && a.required !== entry.required) warnings.push(`${n}: "required" from the reply was ignored; the roster decides.`);
    const parts = parseRequiredDeliverables(a);
    if (typeof parts === 'string') return invalid(`${n}: ${parts}`);

    out.push({ assignmentId, agentId, provider: entry.provider, required: entry.required, objective, prompt, deliverables, expectedFile, driveFolderId: folder, evidenceIds, completionRequirements: requirements, ...(parts?.length && { requiredDeliverables: parts }) });
  }

  const missing = ctx.roster.agents.filter((a) => a.required && !perAgent.has(a.agentId)).map((a) => a.agentId);
  if (missing.length) return invalid(`Required researcher(s) without an assignment: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? '…' : ''}.`);
  const skipped = ctx.roster.agents.filter((a) => !a.required && !perAgent.has(a.agentId)).length;
  if (skipped) warnings.push(`${skipped} optional researcher(s) have no assignment this wave.`);

  return { kind: 'wave', envelope: { protocol: ASSIGNMENT_PROTOCOL, projectId: ctx.roster.projectId, waveId, wave, nonce: ctx.expectedNonce, assignments: out }, warnings };
}

/** A fresh nonce for one "Next" message (lowercase, 16 random characters). */
export function newWaveNonce(random: () => number = Math.random): string {
  let s = 'n-';
  for (let i = 0; i < 16; i++) s += Math.floor(random() * 36).toString(36);
  return s;
}

/** The v2 "Next" message: the single word plus a nonce the reply must echo. */
export function nextMessage(nonce: string): string {
  return `Next\n[bia nonce ${nonce}]`;
}

/** The roster block the master prompt (#30) gives the coordinator: IDs and providers only, never URLs. */
export function rosterForPrompt(roster: RosterSnapshot): string {
  return roster.agents.map((a) => `- ${a.agentId} (${a.provider}${a.required ? ', required' : ', optional'})`).join('\n');
}

/**
 * What this project's evidence IDs start with. They must differ between
 * projects (the hub holds the later of two equal ones), and the project ID is
 * unique, so the briefing asks for it as the prefix.
 */
export function evidencePrefix(projectId: string): string {
  return `EV-${projectId.toUpperCase()}-`;
}

/** The schema example given to the coordinator. */
export function envelopeExample(projectId: string): string {
  return JSON.stringify(
    {
      type: 'research_assignments',
      protocol: ASSIGNMENT_PROTOCOL,
      project_id: projectId,
      wave_id: 'W-001',
      wave: 1,
      nonce: 'copy the nonce from the Next message',
      assignments: [
        {
          assignment_id: 'W-001-A1',
          agent_id: 'one researcher ID from the roster',
          provider: 'perplexity',
          objective: 'objective',
          prompt: 'the complete research prompt (Markdown allowed)',
          deliverables: ['deliverable'],
          expected_file: 'W-001-A1-Report',
          evidence_ids: [`${evidencePrefix(projectId)}001`],
          completion_requirements: ['requirement'],
        },
      ],
      completion: false,
    },
    null,
    2,
  );
}

/* ------------------------------------------------------------------ */
/* Researcher delivery reports (v2)                                    */
/* ------------------------------------------------------------------ */

export interface DeliveryReportV2 {
  assignmentId: string;
  agentId?: string;
  waveId?: string;
  title?: string;
  fileId?: string;
  url?: string;
  status: 'published' | 'failed' | 'other';
  evidenceIds: string[];
  /**
   * Additive (M03): `free_text` when the pointer came from a Drive link in a
   * prose reply (./deliveryReferences.ts) rather than a JSON receipt. Either
   * way it is only a pointer for the independent Drive check.
   */
  source?: 'json' | 'free_text';
}

const isDelivery = (v: unknown) => isRecord(v) && (v.type === 'delivery_receipt' || v.type === 'publication_report') && 'assignment_id' in v;
const matchesAssignment = (o: Record<string, unknown>, id: string) =>
  typeof o.assignment_id === 'string' && o.assignment_id.trim().toLowerCase() === id.toLowerCase();

/**
 * The researcher's own delivery claim for an assignment: untrusted, only a
 * pointer for the independent Drive check (#37). The last matching block wins
 * (a researcher may quote the template first). Returns undefined when the
 * reply carries no report for `assignmentId`.
 */
export function parseDeliveryReport(reply: string, assignmentId: string): DeliveryReportV2 | undefined {
  if (!reply?.trim() || reply.length > ENVELOPE_LIMITS.maxReplyChars) return undefined;
  const o = jsonCandidates(reply.trim(), isDelivery).filter((c) => matchesAssignment(c, assignmentId)).at(-1);
  if (!o) return undefined;
  const url = typeof o.drive_url === 'string' ? o.drive_url.trim() : '';
  const fileId = parseDriveFileId(typeof o.file_id === 'string' ? o.file_id : undefined) ?? parseDriveFileId(url);
  return deliveryReportOf(o, assignmentId, fileId, parseDriveFileId(url) ? url : undefined);
}

function deliveryReportOf(o: Record<string, unknown>, assignmentId: string, fileId?: string, url?: string): DeliveryReportV2 {
  const status = typeof o.status === 'string' ? o.status.trim().toLowerCase() : '';
  const r: DeliveryReportV2 = {
    assignmentId,
    status: status === 'published' ? 'published' : status === 'failed' ? 'failed' : 'other',
    evidenceIds: list(o.evidence_ids, EVIDENCE_ID_RE, ENVELOPE_LIMITS.maxEvidenceIds) ?? [],
    source: 'json',
  };
  const agentId = str(o.agent_id, 64);
  if (agentId) r.agentId = agentId;
  const waveId = str(o.wave_id, 64);
  if (waveId && WAVE_ID_RE.test(waveId)) r.waveId = waveId;
  const title = str(o.document_title, ENVELOPE_LIMITS.maxFileNameChars);
  if (title) r.title = title;
  if (fileId) r.fileId = fileId;
  if (url) r.url = url;
  return r;
}

export interface DeliveryReportBinding {
  assignmentId: string;
  agentId?: string;
  waveId?: string;
}

type BoundReport =
  | { kind: 'receipt'; report: DeliveryReportV2 }
  | { kind: 'none' | 'other_assignment' }
  | { kind: 'rejected'; reason: string };

function documentId(url: string): string | undefined {
  const ref = parseDeliveryUrl(url);
  return ref?.kind !== 'folder' ? ref?.id : undefined;
}

/**
 * Browser receipt evidence must agree before it can supply a file pointer.
 * The legacy parser above still supports historical template/report pairs
 * for callers that only parse protocol examples.
 */
export function readBoundDeliveryReport(reply: string, binding: DeliveryReportBinding): BoundReport {
  const rejected = (reason: string): BoundReport => ({ kind: 'rejected', reason: `[PROVIDER_RECEIPT_UNVERIFIED] ${reason}` });
  if (!reply.trim()) return { kind: 'none' };
  if (reply.length >= ENVELOPE_LIMITS.maxReplyChars) return rejected('The full reply could not be read within the receipt reader limit.');
  const candidates = jsonCandidates(reply, isDelivery, true);
  const matching = candidates.filter((c) => matchesAssignment(c, binding.assignmentId));
  if (!matching.length) {
    if (candidates.length) return { kind: 'other_assignment' };
    return /"type"\s*:\s*"(?:delivery_receipt|publication_report)"/.test(reply)
      ? rejected('The structured delivery receipt could not be read.') : { kind: 'none' };
  }
  let observed: { key: string; report: DeliveryReportV2 } | undefined;
  for (const raw of matching) {
    const agent = typeof raw.agent_id === 'string' ? raw.agent_id.trim() : undefined;
    const wave = typeof raw.wave_id === 'string' ? raw.wave_id.trim() : undefined;
    if (raw.agent_id !== undefined && (!agent || agent.length > 64 || (binding.agentId !== undefined && agent !== binding.agentId))) {
      return rejected('The receipt does not identify the assigned researcher.');
    }
    if (raw.wave_id !== undefined && (!wave || !WAVE_ID_RE.test(wave) || (binding.waveId !== undefined && wave.toLowerCase() !== binding.waveId.toLowerCase()))) {
      return rejected('The receipt does not identify the current wave.');
    }
    const file = typeof raw.file_id === 'string' ? raw.file_id.trim() : '';
    const url = typeof raw.drive_url === 'string' ? raw.drive_url.trim() : '';
    const fileId = /^[A-Za-z0-9_-]{10,200}$/.test(file) ? file : documentId(file);
    const urlId = documentId(url);
    if ((raw.file_id !== undefined && (raw.file_id !== '' && !fileId)) ||
        (raw.drive_url !== undefined && (raw.drive_url !== '' && !urlId)) || (fileId && urlId && fileId !== urlId)) {
      return rejected('The receipt file ID and recognized Drive document link could not be reconciled.');
    }
    const report = deliveryReportOf(raw, binding.assignmentId, fileId ?? urlId, urlId ? url : undefined);
    const key = JSON.stringify([report.status, report.fileId, report.agentId, report.waveId?.toLowerCase(), [...report.evidenceIds].sort()]);
    if (observed && observed.key !== key) return rejected('The reply contains competing delivery receipts for this assignment.');
    observed = { key, report };
  }
  return observed ? { kind: 'receipt', report: observed.report } : { kind: 'none' };
}
