/**
 * Master register reconciliation gate (#38).
 *
 * After a wave's deliveries are verified (#37), the coordinator receives the
 * verified receipts (`receiptsMessage`) and integrates them into the
 * authoritative master register (a Google Sheet) and the permanent libraries.
 * "Next" stays blocked until the register is read back independently and
 *
 *  - has the required columns (case/space-insensitive; extra columns allowed);
 *  - lists every receipt's evidence ID exactly once, with the receipt's
 *    assignment, wave and file ID, an integrated status and a timestamp not
 *    older than the delivered revision;
 *  - has no row for this wave that no verified receipt backs;
 *  - has no row whose `project_id` differs from this project's only by letter case;
 *  - preserves history: every row of the previous verified snapshot is still
 *    there with the same evidence/assignment/wave/file IDs (status and
 *    updated_at may progress; rows may only be appended);
 *  - (optional) library rows point at files whose current Drive ancestry
 *    reaches a configured library folder;
 *  - every receipt is a Drive content-verified receipt when content
 *    verification is mandatory (metadata-only or user-attested is not enough),
 *    and, when a Drive port is given, still passes `recheckReceipt`.
 *
 * Missing, duplicate, conflicting or stale rows, removed history, schema
 * errors and access denial all close the gate. The sheet is only read.
 */
import { temporaryReadFailure } from '../loop/readOutage';
import type { DriveFileMeta } from '../../integrations/google-drive/DriveClient';
import { AgentError, toActionError } from '../../shared/types/results';
import { isRecord, jsonCandidates } from '../delegation';
import { EVIDENCE_ID_RE } from './assignmentProtocol';
import { recheckReceipt, walkAncestry, RECEIPT_LIMITS, type DeliveryReceipt, type DriveReadPort } from './deliveryReceipt';
import type { RegistryDriveMapping } from './registry';

/** Read-only Sheets access. `SheetsClient` satisfies it. */
export interface SheetsReadPort {
  getValues(spreadsheetId: string, range: string): Promise<string[][]>;
}

export const REGISTER_COLUMNS = ['evidence_id', 'assignment_id', 'wave_id', 'file_id', 'status', 'updated_at'] as const;
export type RegisterColumn = (typeof REGISTER_COLUMNS)[number];
/**
 * Optional columns (#8, ported from the legacy loop's register check): when a
 * register holds several projects, rows whose `project_id` names another
 * project are ignored by this project's gate.
 */
export const REGISTER_OPTIONAL_COLUMNS = ['project_id'] as const;
/** Data rows read at most; a larger range must be narrowed (fails closed). */
export const REGISTER_MAX_ROWS = 50_000;

/** Statuses meaning "integrated into the register". */
export const INTEGRATED_STATUSES = ['integrated', 'verified', 'active', 'archived', 'library'] as const;
/** Statuses meaning "moved into a permanent library". */
export const LIBRARY_STATUSES = ['archived', 'library'] as const;

export interface RegisterRow {
  /** 1-based row number within the read range (the header is row `headerRow`). */
  row: number;
  evidenceId: string;
  assignmentId: string;
  waveId: string;
  fileId: string;
  status: string;
  updatedAt: string;
  /** Additive (#8): the `project_id` cell, when the register has that column and the cell is not empty. */
  projectId?: string;
}

export type ParsedRegister = { ok: true; rows: RegisterRow[]; headerRow: number; extraColumns: string[]; rowErrors: string[] } | { ok: false; errors: string[] };

export type GateProblemKind = 'missing' | 'duplicate' | 'conflict' | 'stale' | 'history_removed' | 'unverified_receipt' | 'schema' | 'access_denied' | 'library_missing';

export interface GateProblem {
  kind: GateProblemKind;
  message: string;
  evidenceId?: string;
  assignmentId?: string;
  fileId?: string;
  row?: number;
  /** Google did not answer the read behind this problem; it may work again by itself (../loop/readOutage.ts). */
  temporary?: true;
}

export interface GateResult {
  open: boolean;
  problems: GateProblem[];
  /** The register rows read; store as `previousSnapshot` once the gate opens. */
  snapshot: RegisterRow[];
}

const normHeader = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

const key = (s: string) => s.trim().toLowerCase();

function staleTimestamp(row: RegisterRow, receipt: DeliveryReceipt): boolean {
  const updated = Date.parse(row.updatedAt);
  const delivered = Date.parse(receipt.revision.modifiedTime);
  return !Number.isFinite(updated) || (Number.isFinite(delivered) && updated < delivered - RECEIPT_LIMITS.clockSkewMs);
}

/**
 * Parses the register: the first non-empty row is the header. Blank rows are
 * skipped. A data row without a valid evidence ID is a row error (it closes
 * the gate: the register must be machine-checkable).
 */
export function parseRegister(values: readonly (readonly string[])[]): ParsedRegister {
  const headerIdx = values.findIndex((r) => r.some((c) => c.trim()));
  if (headerIdx < 0) return { ok: false, errors: ['The register is empty (no header row).'] };
  const header = values[headerIdx]!.map(normHeader);
  const col = {} as Record<RegisterColumn, number>;
  const errors: string[] = [];
  for (const c of REGISTER_COLUMNS) {
    const i = header.indexOf(c);
    if (i < 0) errors.push(`The register has no "${c}" column.`);
    else if (header.indexOf(c, i + 1) >= 0) errors.push(`The register has two "${c}" columns.`);
    else col[c] = i;
  }
  const projectCol = header.indexOf('project_id');
  if (projectCol >= 0 && header.indexOf('project_id', projectCol + 1) >= 0) errors.push('The register has two "project_id" columns.');
  if (values.length - headerIdx - 1 > REGISTER_MAX_ROWS) errors.push(`The register has more than ${REGISTER_MAX_ROWS} rows; narrow the configured range.`);
  if (errors.length) return { ok: false, errors };
  const extraColumns = header.filter((h) => h && !(REGISTER_COLUMNS as readonly string[]).includes(h) && !(REGISTER_OPTIONAL_COLUMNS as readonly string[]).includes(h));
  const rows: RegisterRow[] = [];
  const rowErrors: string[] = [];
  for (let i = headerIdx + 1; i < values.length; i++) {
    const r = values[i]!;
    if (!r.some((c) => c.trim())) continue;
    const get = (c: RegisterColumn) => (r[col[c]] ?? '').trim();
    const projectId = projectCol >= 0 ? (r[projectCol] ?? '').trim() : '';
    const row: RegisterRow = { row: i + 1, evidenceId: get('evidence_id'), assignmentId: get('assignment_id'), waveId: get('wave_id'), fileId: get('file_id'), status: get('status'), updatedAt: get('updated_at'), ...(projectId && { projectId }) };
    if (!EVIDENCE_ID_RE.test(row.evidenceId)) {
      rowErrors.push(`Row ${row.row} has no valid evidence_id.`);
      continue;
    }
    rows.push(row);
  }
  return { ok: true, rows, headerRow: headerIdx + 1, extraColumns, rowErrors };
}

/**
 * The message sent to the coordinator before reconciliation: IDs only (no
 * file names, links, fingerprints or document text), so nothing private
 * leaves beyond the opaque Drive file IDs the coordinator must record.
 */
const RECEIPT_ACK = 'coordinator_receipts_ack';
const RECEIPT_ACK_INSTRUCTION = 'Reply with this exact acknowledgement JSON after updating the register:';

export function receiptsMessage(projectId: string, waveId: string, receipts: readonly DeliveryReceipt[], opts?: { requireAcknowledgement?: boolean }): string {
  const payload = {
    type: 'verified_receipts',
    project_id: projectId,
    wave_id: waveId,
    receipts: receipts.map((r) => ({ assignment_id: r.assignmentId, agent_id: r.agentId, file_id: r.fileId, revision: r.revisionKey, evidence_ids: r.evidenceIds })),
  };
  return [
    `Verified deliveries for wave ${waveId}: each document below was checked independently in Google Drive.`,
    `Integrate exactly these evidence IDs into the master register (columns: ${REGISTER_COLUMNS.join(', ')}), one row per evidence ID${REGISTER_OPTIONAL_COLUMNS.map((c) => `; if the register has a ${c} column, write ${projectId} in it on every row`).join('')}, appending only — do not delete or rewrite earlier rows. Do not add rows for anything not listed. Reply when the register is updated; "Next" stays blocked until it is verified.`,
    ...(opts?.requireAcknowledgement ? [`${RECEIPT_ACK_INSTRUCTION} ${JSON.stringify({ type: RECEIPT_ACK, project_id: projectId, wave_id: waveId, status: 'integrated' })}`] : []),
    '```json',
    JSON.stringify(payload, null, 2),
    '```',
  ].join('\n');
}

/** Old persisted receipt prompts did not request an acknowledgement and still use the independent register gate. */
export function receiptAcknowledgementProblem(turn: { text: string; reply?: string; replyBlocks?: readonly { text: string }[] }, projectId: string, waveId: string): boolean {
  if (!turn.text.includes(RECEIPT_ACK_INSTRUCTION)) return false;
  const isAck = (value: unknown) => isRecord(value) && value.type === RECEIPT_ACK;
  const text = turn.reply ?? '';
  if (text.length > 10_000 || turn.replyBlocks?.some(block => block.text.length > 10_000)) return true;
  const inBody = jsonCandidates(text.trim(), isAck);
  // The rendered block and text normally mirror one another. Within either
  // source a second object is ambiguous even if it is byte-for-byte identical.
  const inBlocks = turn.replyBlocks?.flatMap(block => jsonCandidates(block.text.trim(), isAck)) ?? [];
  if (inBody.length > 1 || inBlocks.length > 1 || (!inBody.length && !inBlocks.length)) return true;
  return [...inBody, ...inBlocks].some(ack => ack.project_id !== projectId || ack.wave_id !== waveId || ack.status !== 'integrated');
}

export interface RegisterGateInput {
  projectId: string;
  waveId: string;
  /** The wave's receipts (#37). */
  receipts: readonly DeliveryReceipt[];
  /** Assignments of the wave that must have a receipt (e.g. required researchers'). */
  requiredAssignmentIds?: readonly string[];
  /** The register's values as read, or the read failure. */
  register: { values: string[][] } | { error: GateProblem };
  /** Rows of the last snapshot that opened the gate. */
  previousSnapshot?: readonly RegisterRow[];
  /** Metadata-only and user-attested receipts do not count when true. */
  requireContentVerification: boolean;
  /** Receipt problems found by `recheckReceipt` (file ID → message). */
  recheckProblems?: Readonly<Record<string, string>>;
  /** Library check: folders counted as permanent libraries, and each library row's current file ancestry. */
  library?: { folderIds: readonly string[]; ancestry: Readonly<Record<string, readonly string[] | undefined>> };
  /**
   * Additive (#8): receipts of earlier waves. Each must still be recorded
   * (same assignment, wave and file; every evidence ID), whether or not a
   * previous snapshot exists, so history is checked even for a project whose
   * snapshot was never stored (a legacy loop's first unified gate).
   */
  historyReceipts?: readonly DeliveryReceipt[];
}

/** Pure evaluation of the gate. */
export function evaluateRegisterGate(input: RegisterGateInput): GateResult {
  const problems: GateProblem[] = [];
  const close = (p: GateProblem) => problems.push(p);
  if ('error' in input.register) return { open: false, problems: [input.register.error], snapshot: [] };

  // Receipts first: they are what the register must reflect.
  const receiptByAssignment = new Map<string, DeliveryReceipt>();
  for (const r of input.receipts) {
    const where = { assignmentId: r.assignmentId, fileId: r.fileId };
    if (r.projectId !== input.projectId || r.waveId !== input.waveId) close({ kind: 'unverified_receipt', message: `The receipt for ${r.assignmentId} is for another project or wave.`, ...where });
    else if (input.requireContentVerification && (r.method !== 'drive_api' || r.content !== 'checked' || !r.contentFingerprint)) {
      close({ kind: 'unverified_receipt', message: `The receipt for ${r.assignmentId} is ${r.method === 'user_attested' ? 'user-attested' : 'metadata-only'}; content verification is mandatory.`, ...where });
    } else if (r.content === 'checked' && r.evidenceIds.some((id) => !r.evidenceIdsFound.includes(id))) {
      close({ kind: 'unverified_receipt', message: `The receipt for ${r.assignmentId} does not show all its evidence IDs in the document.`, ...where });
    }
    const recheck = input.recheckProblems?.[r.fileId];
    if (recheck) close({ kind: 'unverified_receipt', message: recheck, ...where });
    if (receiptByAssignment.has(key(r.assignmentId))) close({ kind: 'duplicate', message: `Two receipts for assignment ${r.assignmentId}.`, ...where });
    receiptByAssignment.set(key(r.assignmentId), r);
  }
  const fileOwners = new Map<string, string>();
  for (const r of input.receipts) {
    const owner = fileOwners.get(r.fileId);
    if (owner && key(owner) !== key(r.assignmentId)) close({ kind: 'duplicate', message: `One file is the receipt for both ${owner} and ${r.assignmentId}.`, fileId: r.fileId });
    fileOwners.set(r.fileId, r.assignmentId);
  }
  for (const a of input.requiredAssignmentIds ?? []) {
    if (!receiptByAssignment.has(key(a))) close({ kind: 'unverified_receipt', message: `Assignment ${a} has no verified delivery receipt.`, assignmentId: a });
  }

  const parsed = parseRegister(input.register.values);
  if (!parsed.ok) {
    for (const e of parsed.errors) close({ kind: 'schema', message: e });
    return { open: false, problems, snapshot: [] };
  }
  for (const e of parsed.rowErrors) close({ kind: 'schema', message: e });
  // Project IDs are lower-case stable IDs, so a cell that differs from this
  // project's only by letter case is a mistyped row of this project. Ignoring it
  // as another project's could hide a duplicate or a conflict: it holds the gate.
  for (const r of parsed.rows) {
    if (r.projectId && r.projectId !== input.projectId && key(r.projectId) === key(input.projectId)) {
      close({ kind: 'schema', message: `Register row ${r.row} has a project_id that differs from this project's only by letter case; correct the cell.`, row: r.row });
    }
  }
  // Rows naming another project belong to that project's gate.
  const rows = parsed.rows.filter((r) => !r.projectId || r.projectId === input.projectId);

  const byEvidence = new Map<string, RegisterRow[]>();
  for (const row of rows) byEvidence.set(key(row.evidenceId), [...(byEvidence.get(key(row.evidenceId)) ?? []), row]);
  for (const [, list] of byEvidence) {
    if (list.length > 1) close({ kind: 'duplicate', message: `Evidence ID ${list[0]!.evidenceId} appears in ${list.length} register rows (${list.map((r) => r.row).join(', ')}).`, evidenceId: list[0]!.evidenceId });
  }

  // Every receipt evidence ID: exactly one matching, integrated, fresh row.
  const expected = new Set<string>();
  const integrated = new Set<string>(INTEGRATED_STATUSES);
  for (const r of input.receipts) {
    const ids = r.evidenceIds;
    if (!ids.length) {
      const own = rows.filter((row) => key(row.assignmentId) === key(r.assignmentId) && row.fileId === r.fileId);
      if (!own.length) close({ kind: 'missing', message: `The register has no row for assignment ${r.assignmentId}'s file.`, assignmentId: r.assignmentId, fileId: r.fileId });
      // A receipt without evidence IDs is one register row (#8).
      else if (own.length > 1) close({ kind: 'duplicate', message: `Assignment ${r.assignmentId}'s file is recorded ${own.length} times in the register (rows ${own.map((x) => x.row).join(', ')}).`, assignmentId: r.assignmentId, fileId: r.fileId });
      else {
        const row = own[0]!;
        if (key(row.waveId) !== key(r.waveId)) close({ kind: 'stale', message: `Register row ${row.row} records assignment ${r.assignmentId} for wave ${row.waveId || '(none)'}, not ${r.waveId}.`, assignmentId: r.assignmentId, fileId: r.fileId, row: row.row });
        else if (!integrated.has(key(row.status))) close({ kind: 'stale', message: `Register row ${row.row} has status "${row.status || '(empty)'}", not integrated.`, assignmentId: r.assignmentId, fileId: r.fileId, row: row.row });
        else if (staleTimestamp(row, r)) close({ kind: 'stale', message: `Register row ${row.row} was last updated before the verified delivery (or has no valid updated_at).`, assignmentId: r.assignmentId, fileId: r.fileId, row: row.row });
      }
    }
    for (const id of ids) {
      expected.add(key(id));
      const list = byEvidence.get(key(id)) ?? [];
      const where = { evidenceId: id, assignmentId: r.assignmentId, fileId: r.fileId };
      if (!list.length) {
        close({ kind: 'missing', message: `Evidence ID ${id} (${r.assignmentId}) is not in the register.`, ...where });
        continue;
      }
      if (list.length > 1) continue; // reported above
      const row = list[0]!;
      if (row.fileId !== r.fileId || key(row.assignmentId) !== key(r.assignmentId)) {
        close({ kind: 'conflict', message: `Register row ${row.row} records ${id} with a different ${row.fileId !== r.fileId ? 'file' : 'assignment'} than the verified receipt.`, ...where, row: row.row });
        continue;
      }
      if (key(row.waveId) !== key(r.waveId)) {
        close({ kind: 'stale', message: `Register row ${row.row} records ${id} for wave ${row.waveId || '(none)'}, not ${r.waveId}.`, ...where, row: row.row });
        continue;
      }
      if (!integrated.has(key(row.status))) {
        close({ kind: 'stale', message: `Register row ${row.row} has status "${row.status || '(empty)'}", not integrated.`, ...where, row: row.row });
        continue;
      }
      if (staleTimestamp(row, r)) {
        close({ kind: 'stale', message: `Register row ${row.row} was last updated before the verified delivery of ${id} (or has no valid updated_at).`, ...where, row: row.row });
      }
    }
  }

  // Rows for this wave that no verified receipt backs.
  for (const row of rows) {
    if (key(row.waveId) !== key(input.waveId) || expected.has(key(row.evidenceId))) continue;
    const receipt = receiptByAssignment.get(key(row.assignmentId));
    if (receipt && !receipt.evidenceIds.length && row.fileId === receipt.fileId) continue;
    close({ kind: 'conflict', message: `Register row ${row.row} records ${row.evidenceId} for wave ${row.waveId}, but no verified receipt contains it.`, evidenceId: row.evidenceId, row: row.row });
  }

  // History: earlier verified rows stay, with the same identifying IDs.
  for (const prev of input.previousSnapshot ?? []) {
    const now = byEvidence.get(key(prev.evidenceId)) ?? [];
    if (!now.length) {
      close({ kind: 'history_removed', message: `Evidence ID ${prev.evidenceId} (row ${prev.row} of the last verified register) was removed.`, evidenceId: prev.evidenceId });
      continue;
    }
    if (!now.some((r) => r.fileId === prev.fileId && key(r.assignmentId) === key(prev.assignmentId) && key(r.waveId) === key(prev.waveId))) {
      close({ kind: 'history_removed', message: `Evidence ID ${prev.evidenceId} was rewritten since the last verified register.`, evidenceId: prev.evidenceId });
    }
  }

  // Earlier waves' receipts stay recorded (#8).
  for (const h of input.historyReceipts ?? []) {
    const where = { assignmentId: h.assignmentId, fileId: h.fileId };
    const bound = (row: RegisterRow) => row.fileId === h.fileId && key(row.assignmentId) === key(h.assignmentId) && key(row.waveId) === key(h.waveId);
    if (!h.evidenceIds.length) {
      if (!rows.some(bound)) close({ kind: 'history_removed', message: `Assignment ${h.assignmentId} of wave ${h.waveId} was recorded earlier but is no longer in the register.`, ...where });
      continue;
    }
    for (const id of h.evidenceIds) {
      if (!(byEvidence.get(key(id)) ?? []).some(bound)) close({ kind: 'history_removed', message: `Evidence ID ${id} (${h.assignmentId}, wave ${h.waveId}) was recorded earlier but is no longer in the register.`, evidenceId: id, ...where });
    }
  }

  // Library rows must point at files inside a configured library folder.
  if (input.library) {
    const libs = new Set(input.library.folderIds);
    const libraryStatuses = new Set<string>(LIBRARY_STATUSES);
    for (const row of rows) {
      if (!libraryStatuses.has(key(row.status)) || !expected.has(key(row.evidenceId))) continue;
      const chain = Object.hasOwn(input.library.ancestry, row.fileId) ? input.library.ancestry[row.fileId] : undefined;
      if (!chain || !chain.some((f) => libs.has(f))) close({ kind: 'library_missing', message: `Register row ${row.row} says ${row.evidenceId} is in a library, but its file is not in a configured library folder.`, evidenceId: row.evidenceId, fileId: row.fileId, row: row.row });
    }
  }

  return { open: problems.length === 0, problems, snapshot: rows };
}

function readProblem(e: unknown): GateProblem {
  const err = e instanceof AgentError ? e : toActionError(e);
  const status = (err as { details?: { status?: number } }).details?.status;
  if (err.code === 'AUTH_REQUIRED' || err.code === 'NOT_FOUND' || status === 403 || status === 404) {
    return { kind: 'access_denied', message: 'The master register cannot be read with this Google account (sign-in, permission or not found). "Next" stays blocked.' };
  }
  return { kind: 'access_denied', message: `The master register could not be read: ${err.message.replace(/\.$/, '')}. "Next" stays blocked.`, ...(temporaryReadFailure(err) && { temporary: true }) };
}

export interface RunRegisterGateInput extends Omit<RegisterGateInput, 'register' | 'recheckProblems' | 'library'> {
  drive: Pick<RegistryDriveMapping, 'registerSpreadsheetId' | 'registerRange' | 'libraryFolderIds'>;
  sheets: SheetsReadPort;
  /** When given, receipts are re-checked and library rows' ancestry is walked. */
  drivePort?: DriveReadPort;
}

/**
 * Reads the configured register (read-only), re-checks receipts in Drive when
 * a port is given, and evaluates the gate.
 */
export async function runRegisterGate(input: RunRegisterGateInput): Promise<GateResult> {
  const { drive, sheets, drivePort, ...rest } = input;
  if (!drive.registerSpreadsheetId || !drive.registerRange) {
    return { open: false, problems: [{ kind: 'schema', message: 'No master register is configured for this project.' }], snapshot: [] };
  }
  let register: RegisterGateInput['register'];
  try {
    register = { values: await sheets.getValues(drive.registerSpreadsheetId, drive.registerRange) };
  } catch (e) {
    register = { error: readProblem(e) };
  }
  const recheckProblems: Record<string, string> = {};
  /** Files whose re-check or folder chain Google did not answer: their problems are temporary, never a pass. */
  const unanswered = new Set<string>();
  let library: RegisterGateInput['library'];
  if (drivePort) {
    for (const r of input.receipts) {
      // Another project's receipt is refused by the evaluation; its file is not this project's to read.
      if (r.projectId !== input.projectId) continue;
      const c = await recheckReceipt(r, drivePort, { libraryFolderIds: drive.libraryFolderIds });
      if (c.status === 'valid') continue;
      const temporary = c.status === 'inaccessible' && c.temporary;
      if (temporary) unanswered.add(r.fileId);
      recheckProblems[r.fileId] = `The verified file for ${r.assignmentId} ${temporary ? 'could not be read just now' : c.status === 'inaccessible' ? 'can no longer be read' : `was ${c.status}`}: ${c.message}`;
    }
    if (drive.libraryFolderIds.length && 'values' in register) {
      const parsed = parseRegister(register.values);
      const libs = new Set(drive.libraryFolderIds);
      // Null prototype: a file ID such as "constructor" must not hit Object.prototype.
      const ancestry: Record<string, string[] | undefined> = Object.create(null) as Record<string, string[] | undefined>;
      const libraryStatuses = new Set<string>(LIBRARY_STATUSES);
      // Walk only rows whose ancestry evaluateRegisterGate reads (its library
      // check): status in LIBRARY_STATUSES, project_id empty or this project
      // (its `rows` filter), and evidence ID among ANY input receipt's evidence
      // IDs (its `expected` set, filled for every receipt, valid or not). Other
      // library rows (older waves, other projects) were walked before but their
      // ancestry was never read; the verdict is unchanged (proposed by Session 03).
      const expected = new Set(input.receipts.flatMap((r) => r.evidenceIds.map(key)));
      if (parsed.ok) {
        for (const row of parsed.rows) {
          if (!libraryStatuses.has(key(row.status)) || row.fileId in ancestry) continue;
          if ((row.projectId && row.projectId !== input.projectId) || !expected.has(key(row.evidenceId))) continue;
          let meta: DriveFileMeta | undefined;
          try {
            meta = await drivePort.fileMeta(row.fileId);
          } catch {
            meta = undefined;
          }
          const walk = meta && !meta.trashed ? await walkAncestry(drivePort, meta, libs, RECEIPT_LIMITS.maxDepth) : undefined;
          ancestry[row.fileId] = walk?.ok ? walk.chain : undefined;
        }
      }
      library = { folderIds: drive.libraryFolderIds, ancestry };
    }
  }
  const gate = evaluateRegisterGate({ ...rest, register, ...(Object.keys(recheckProblems).length && { recheckProblems }), ...(library && { library }) });
  if (!unanswered.size) return gate;
  // Only the problem that the unanswered read itself caused is temporary.
  return { ...gate, problems: gate.problems.map((p) => (p.fileId && unanswered.has(p.fileId) && p.message === recheckProblems[p.fileId] ? { ...p, temporary: true as const } : p)) };
}
