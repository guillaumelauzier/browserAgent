/**
 * Owner policy for provider confirmation requests (Milestone 03, #33).
 *
 * Owner rule: "Perplexity frequently requests confirmation before creating
 * Google Docs and Sheets. Never blindly answer yes." Owner decision
 * (2026-12-19): by default always pause and ask the owner; a per-project,
 * local, opt-in policy `auto_exact` (off by default) lets the extension
 * answer "yes" ONCE, and only when the request matches the approved
 * assignment exactly:
 *
 *  - it is a Perplexity researcher session working on a known assignment;
 *  - the operation creates exactly one Google Doc or Sheet, of the type the
 *    assignment's deliverables name (never "a file", never both);
 *  - the filename equals the assignment's expected file (whitespace and
 *    letter case aside; no "contains", no extension added or dropped);
 *  - the folder is the assignment's Drive folder: its ID (from a Drive link
 *    or a labelled ID) equals the authorized folder ID, or its name equals
 *    the folder name the owner typed into the policy;
 *  - a research, wave or assignment ID of this assignment is named, and no
 *    other labelled ID is;
 *  - nothing destructive or outward-facing is mentioned (delete, overwrite,
 *    share, publish, move, rename, send, payment or plan upgrade, permissions);
 *  - the request was read in full: one that reaches the length limit may say
 *    more after the cut, so it always waits;
 *  - the provider offers exactly one affirmative answer button inside its own
 *    confirmation container (a plain-text question is never typed "yes" into);
 *  - no confirmation was answered for this assignment before (dispatch
 *    ledger, ./dispatch.ts): a repeated or second request always pauses.
 *
 * A field the assignment does not define (an `exact`-mode assignment may
 * carry no expected file, folder or type) is a failed check: "unknown on both
 * sides" is never a match. Anything else holds for the owner with the parsed
 * operation and every check shown. Pure; the engine persists and acts.
 */
import type { ChatPlatformId } from '../../shared/types/messages';
import { describeOperation, parseProviderOperation, type ProviderOperation } from '../orchestration/adapters/providerOperation';
import { CHAT_SIGNAL_BOUNDS } from '../orchestration/adapters/notices';
import { confirmationFingerprint, type ConfirmationLedgerEntry } from './dispatch';
import type { LoopAssignment } from './types';

export type ConfirmationMode = 'ask' | 'auto_exact';

/** Per-project, local owner policy. Absent means `ask`. */
export interface ConfirmationPolicy {
  mode: ConfirmationMode;
  /**
   * The Drive folder's name as the provider shows it (optional, local). The
   * extension only knows the authorized folder's ID; a request that names the
   * folder by name alone matches only this name.
   */
  folderName?: string;
  changedAt: number;
}

export const CONFIRMATION_POLICY_LIMITS = { folderNameChars: 200 } as const;

/** What the approved assignment allows: the only operation `auto_exact` may answer. Absent fields never match. */
export interface ApprovedOperation {
  /** From the assignment's deliverables or expected file; absent when they do not say Doc or Sheet. */
  kind?: 'create_doc' | 'create_sheet';
  filename?: string;
  folderId?: string;
  folderName?: string;
  /** Research ID, wave ID and assignment IDs of the assignment. */
  ids: string[];
}

export type ConfirmationCheckField = 'policy' | 'provider' | 'assignment' | 'operation' | 'file_type' | 'filename' | 'folder' | 'research_id' | 'deliverables' | 'answer_button' | 'repeat';

export interface ConfirmationCheck {
  field: ConfirmationCheckField;
  ok: boolean;
  detail: string;
}

/** What the owner sees for a held (or answered) confirmation. */
export interface ConfirmationReview {
  operation: ProviderOperation;
  summary: string;
  checks: ConfirmationCheck[];
  mode: ConfirmationMode;
  /** Fingerprint of the operation (dispatch ledger key with the assignment). */
  fingerprint: string;
  /** The answer button that would be (or was) pressed, when there is exactly one. */
  answer?: string;
}

export type ConfirmationDecision = { action: 'answer'; review: ConfirmationReview; answer: string } | { action: 'hold'; review: ConfirmationReview; reasons: string[] };

/** Answer labels `auto_exact` may press: the whole label, short, affirmative (EN/FR/DE/ES). */
export const AFFIRMATIVE_OPTION_RE = /^\s*(?:yes|yes,? (?:create|continue|proceed)(?: it)?|ok|okay|confirm|create|continue|proceed|approve|allow|go ahead|oui|confirmer|créer|continuer|ja|bestätigen|erstellen|fortfahren|sí|si|confirmar|crear|continuar)\s*[.!]?\s*$/iu;

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

const SHEET_WORDS = /(?<![\p{L}])(?:google sheets?|spread ?sheets?|sheets?|\.xlsx|\.csv|tableur|feuille de calcul|tabelle|hoja de cálculo)(?![\p{L}])/iu;
const DOC_WORDS = /(?<![\p{L}])(?:google docs?|docs?|documents?|\.docx|dokument|documento)(?![\p{L}])/iu;

/** The file type an assignment expects, when its deliverables or expected file say it plainly (one type only). */
export function expectedKind(a: { deliverables?: readonly string[]; expectedFile?: string }): ApprovedOperation['kind'] {
  const text = [...(a.deliverables ?? []), a.expectedFile ?? ''].join(' \n ');
  const sheet = SHEET_WORDS.test(text);
  const doc = DOC_WORDS.test(text);
  if (sheet === doc) return undefined;
  return sheet ? 'create_sheet' : 'create_doc';
}

/** The operation an assignment approves (see the module comment). Empty values are left out, never guessed. */
export function approvedOperation(
  a: Partial<Pick<LoopAssignment, 'deliverables' | 'expectedFile' | 'driveFolderId' | 'researchId' | 'v2' | 'envelope'>>,
  policy?: Pick<ConfirmationPolicy, 'folderName'>,
): ApprovedOperation {
  const ids = [a.researchId, a.v2?.assignmentId, a.v2?.waveId, a.envelope?.assignmentId, a.envelope?.waveId].map((x) => x?.trim()).filter((x): x is string => !!x);
  const kind = expectedKind(a);
  const filename = a.expectedFile?.trim();
  const folderId = a.driveFolderId?.trim();
  const folderName = policy?.folderName?.trim();
  return { ...(kind && { kind }), ...(filename && { filename }), ...(folderId && { folderId }), ...(folderName && { folderName }), ids: [...new Set(ids)] };
}

/** Whether `id` appears in `text` as a whole token (not inside a longer ID). */
function mentions(text: string, id: string): boolean {
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_-])${esc}(?![A-Za-z0-9_])`, 'i').test(text);
}

export interface ConfirmationInput {
  /** The confirmation as the page reports it (untrusted). */
  confirmation: { text: string; options: string[]; via?: 'buttons' | 'text' };
  platform: ChatPlatformId;
  policy?: ConfirmationPolicy;
  /** Absent: the turn has no assignment (coordinator, check messages): never answered. */
  approved?: ApprovedOperation;
  /** Confirmations already recorded for this assignment in the dispatch ledger. */
  ledger?: readonly ConfirmationLedgerEntry[];
}

const KIND_LABEL = (k?: string) => (k === 'create_sheet' ? 'Google Sheet' : k === 'create_doc' ? 'Google Doc' : k === 'create_file' ? 'file of unstated type' : 'unstated type');

/**
 * The single decision for a provider confirmation. `answer` only under
 * `auto_exact` with every check passing; otherwise `hold` with the reasons.
 * The review is always filled so the owner sees what was asked.
 */
export function decideConfirmation(input: ConfirmationInput): ConfirmationDecision {
  const op = parseProviderOperation(input.confirmation.text);
  const mode: ConfirmationMode = input.policy?.mode === 'auto_exact' ? 'auto_exact' : 'ask';
  const fingerprint = confirmationFingerprint(op);
  const checks: ConfirmationCheck[] = [];
  const add = (field: ConfirmationCheckField, ok: boolean, detail: string) => checks.push({ field, ok, detail });
  const ap = input.approved;

  add('policy', mode === 'auto_exact', mode === 'auto_exact' ? 'Automatic answers for exact matches are on for this project.' : 'This project asks you for every confirmation (default).');
  add('provider', input.platform === 'perplexity', input.platform === 'perplexity' ? 'Perplexity researcher session.' : 'Only Perplexity confirmations can be answered automatically.');
  add('assignment', !!ap, ap ? 'Compared with the approved assignment.' : 'No approved assignment for this message: nothing to compare with.');

  const also = op.unauthorized.length ? ` It also mentions: ${op.unauthorized.join(', ')}.` : '';
  const cut = input.confirmation.text.length >= CHAT_SIGNAL_BOUNDS.confirmationChars;
  const opOk = !cut && (op.kind === 'create_doc' || op.kind === 'create_sheet') && !op.unauthorized.length;
  add('operation', opOk, cut ? `The request is too long to be read in full.${also}` : op.kind === 'unknown' ? `The operation could not be read as creating one Google Doc or Sheet.${also}` : op.kind === 'create_file' ? `It creates a file of unstated type.${also}` : also ? also.trim() : `Creates a ${KIND_LABEL(op.kind)}; nothing else is mentioned.`);
  add('deliverables', op.deliverables === 1, op.deliverables === 1 ? 'One deliverable.' : `It covers ${op.deliverables} or more deliverables; only a single one can be answered automatically.`);

  if (ap) {
    // Every compared field must be defined on the assignment: unknown never matches.
    add('file_type', !!ap.kind && op.kind === ap.kind, !ap.kind ? "The assignment's deliverables do not say Google Doc or Google Sheet." : op.kind === ap.kind ? `${KIND_LABEL(op.kind)}, as assigned.` : `Asks for a ${KIND_LABEL(op.kind)}; the assignment expects a ${KIND_LABEL(ap.kind)}.`);
    add(
      'filename',
      !!ap.filename && !!op.filename && norm(op.filename) === norm(ap.filename),
      !ap.filename ? 'The assignment names no expected file.' : !op.filename ? 'No filename is named.' : norm(op.filename) === norm(ap.filename) ? `"${op.filename}" is the expected file.` : `"${op.filename}" is not the expected file "${ap.filename}".`,
    );
    const byId = !!ap.folderId && !!op.folder?.id && op.folder.id === ap.folderId;
    const wrongId = !!op.folder?.id && op.folder.id !== ap.folderId;
    const nameOk = !!op.folder?.name && !!ap.folderName && norm(op.folder.name) === norm(ap.folderName);
    const nameBad = !!op.folder?.name && !!ap.folderName && !nameOk;
    const folderOk = !!ap.folderId && !wrongId && !nameBad && (byId || nameOk);
    add(
      'folder',
      folderOk,
      !ap.folderId
        ? 'The assignment names no authorized Drive folder.'
        : !op.folder
          ? 'No destination folder is named.'
          : wrongId
            ? 'The folder link or ID is not the authorized project folder.'
            : nameBad
              ? `"${op.folder.name}" is not the folder "${ap.folderName}".`
              : byId
                ? 'The authorized project folder (by ID).'
                : nameOk
                  ? `"${op.folder.name}" is the folder name set in the policy.`
                  : `The folder is named "${op.folder.name}" only; set the folder name in the policy to allow an exact name match.`,
    );
    const textNoFile = op.filename ? op.raw.split(op.filename).join(' ') : op.raw;
    const foreign = op.ids.filter((id) => !ap.ids.some((x) => x.toLowerCase() === id.toLowerCase()));
    const named = ap.ids.filter((id) => mentions(textNoFile, id));
    add(
      'research_id',
      ap.ids.length > 0 && !foreign.length && named.length > 0,
      !ap.ids.length ? 'The assignment has no research or assignment ID.' : foreign.length ? `It names another ID: ${foreign.join(', ')}.` : named.length ? `Names ${named.join(', ')}.` : 'No research or assignment ID of this assignment is named (outside the filename).',
    );
  }

  const viaText = input.confirmation.via === 'text';
  const button = viaText ? [] : input.confirmation.options.filter((o) => AFFIRMATIVE_OPTION_RE.test(o));
  add('answer_button', button.length === 1, viaText ? 'The request is plain text: there is no answer button to press, and the extension never types "yes".' : button.length === 1 ? `Answer button "${button[0]}".` : button.length ? `Several affirmative buttons (${button.join(' / ')}).` : 'No affirmative answer button.');

  const prior = input.ledger ?? [];
  const same = prior.some((e) => e.fingerprint === fingerprint);
  add('repeat', !prior.length, !prior.length ? 'First confirmation for this assignment.' : same ? 'Repeated confirmation: this operation was already answered once; it is never answered automatically twice.' : 'A second confirmation for this assignment: only the first can be answered automatically.');

  const review: ConfirmationReview = { operation: op, summary: describeOperation(op), checks, mode, fingerprint, ...(button.length === 1 && { answer: button[0]! }) };
  const failed = checks.filter((c) => !c.ok);
  if (!failed.length && button.length === 1) return { action: 'answer', review, answer: button[0]! };
  return { action: 'hold', review, reasons: failed.map((c) => c.detail) };
}

/** Owner-facing hold text: what is asked and, when compared, what differs. */
export function reviewMessage(label: string, r: ConfirmationReview, text: string, options: string[]): string {
  const offered = options.length ? ` (answers offered: ${options.join(' / ')})` : '';
  const quoted = text.length > 300 ? `${text.slice(0, 300)}…` : text;
  const head = `${label} asks for confirmation before it goes on${offered}: "${quoted}". Parsed operation: ${r.summary}.`;
  const misses = r.checks.filter((c) => !c.ok && c.field !== 'policy' && c.field !== 'provider').map((c) => c.detail);
  const why = misses.length ? ` ${r.mode === 'auto_exact' ? 'Not answered automatically' : 'Checks against the approved assignment'}: ${misses.join(' ')}` : '';
  return `${head}${why} The reply is not read as finished and nothing is answered automatically; review the request in the conversation and answer it yourself, or decline it, then resume.`;
}

/** Validates an owner policy change (UI input is untrusted). */
export function normalizePolicy(input: { mode?: unknown; folderName?: unknown }, now: number): ConfirmationPolicy | string {
  if (input.mode !== 'ask' && input.mode !== 'auto_exact') return 'The confirmation policy must be "ask" or "auto_exact".';
  const name = typeof input.folderName === 'string' ? input.folderName.replace(/\s+/g, ' ').trim() : '';
  if (name.length > CONFIRMATION_POLICY_LIMITS.folderNameChars) return 'The folder name is too long.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(name)) return 'The folder name contains control characters.';
  return { mode: input.mode, ...(name && { folderName: name }), changedAt: now };
}
