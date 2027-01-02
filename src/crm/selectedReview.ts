import { AgentError } from '../shared/types/results';
import { LAWFUL_BASES, validateCapture, type LawfulBasis } from './capture';
import { assessContact, describeFit, evidenceOf, validateIcpSettings, type ContactInputs } from './projectIcp';
import { identityKeys } from './identity';
import { findRow, indexRows, rowFingerprint, sheetBindingKey } from './plan';
import { normalizeProfileUrl } from './profileUrl';
import { statusText } from './reviewQueue';
import { lastColumn, resolveSchema } from './schema';
import type { CrmState } from './store';
import { MAX_DATA_ROWS, type ContactProposal } from './sync';
import type { CrmSheetsTransport } from './transport';
import { ICP_INPUT_FIELDS, isEmptyCell } from './types';

/** What a complete or partial card says about one field. Only `absent` means the profile has none. */
export type FieldOutcome = 'present' | 'absent' | 'incomplete' | 'inaccessible' | 'ambiguous';
export interface FieldRead {
  outcome: FieldOutcome;
  /** Only with `present`. */
  value?: string;
}
export type ReadReason = 'login_wall' | 'challenge' | 'wrong_profile' | 'timeout' | 'provider_error' | 'not_permitted' |
  'interrupted' | 'unknown_labels' | 'ambiguous_page' | 'unclear_fields';
/** A stable, identity-checked card. Both fields are `present` or `absent`. */
export interface ProfileCard {
  status: 'complete';
  url: string;
  email: FieldRead;
  phone: FieldRead;
  professional: string;
}
export interface ProfileInconclusive {
  status: 'inconclusive';
  reason: ReadReason;
  email?: FieldOutcome;
  phone?: FieldOutcome;
}
/** `not_found`: an explicit not-found page at exactly this profile. It proves nothing without the owner's confirmation. */
export type ProfileRead = ProfileCard | ProfileInconclusive | { status: 'not_found'; url: string };
export type ProfileReader = (url: string) => Promise<ProfileRead>;
export interface Selection {
  /** Project worksheets named after their segment (before #360). */
  projectTitles?: string[];
  destinations?: import('./distribution').DestinationSpec[];
  rows: { id: string; row: number; url: string }[];
  sheetKey: string;
  confirmed: boolean;
  basis: LawfulBasis;
}

function invalid(): never {
  throw new AgentError('INVALID_STATE', 'Check authorization, project rules and selected rows. Refresh the queue if the worksheet changed.', false);
}

const REASONS: Record<Exclude<ReadReason, 'unclear_fields'>, string> = {
  login_wall: 'a sign-in page was shown',
  challenge: 'a security check was shown',
  wrong_profile: 'the page belongs to another profile',
  timeout: 'the page did not finish loading in time',
  provider_error: 'the page reported an error or closed',
  not_permitted: 'site access or your domain policy does not allow it',
  interrupted: 'the tab was opened during the read',
  unknown_labels: 'a language or label is not supported',
  ambiguous_page: 'more than one possible Contact info was found',
};
const FIELD_PROBLEMS: Partial<Record<FieldOutcome, string>> = {
  incomplete: 'did not finish loading',
  inaccessible: 'is hidden from you',
  ambiguous: 'is unclear',
};

const fields = ['email', 'phone'] as const;

/** Why a read cannot be used, or undefined. Names the problem only, never a value. */
function readProblem(read: ProfileRead, url: string): string | undefined {
  if (read?.status === 'inconclusive') {
    const parts = fields.flatMap(k => FIELD_PROBLEMS[read[k] ?? 'present'] ? [k + ' ' + FIELD_PROBLEMS[read[k]!]] : []);
    return read.reason === 'unclear_fields' ? parts.join(' and ') || 'the contact fields are unclear' : REASONS[read.reason] ?? REASONS.provider_error;
  }
  if (read?.status !== 'complete' && read?.status !== 'not_found') return REASONS.provider_error;
  const profile = normalizeProfileUrl(read.url ?? '');
  if (!profile.ok || profile.url !== url) return REASONS.wrong_profile;
  if (read.status === 'complete' && !fields.every(k => read[k]?.outcome === 'present' ? !!read[k].value : read[k]?.outcome === 'absent' && read[k].value === undefined))
    return 'the contact fields are unclear';
  return undefined;
}

export const PROGRESS_TTL_MS = 10 * 60_000;
const MAX_ROWS = 25;

/**
 * Cards already read when a batch stopped. Kept in the worker's memory only:
 * never stored, logged or exported. An entry is found again only for the same
 * worksheet, row content, contact and processing basis (all in the key).
 */
export class ReadProgress {
  private readonly cards = new Map<string, { card: ProfileCard; at: number }>();

  get(key: string, now: number): ProfileCard | undefined {
    for (const [k, e] of this.cards) if (now < e.at || now - e.at >= PROGRESS_TTL_MS) this.cards.delete(k);
    return this.cards.get(key)?.card;
  }

  keep(key: string, card: ProfileCard, now: number): void {
    // A reused card keeps its first read time.
    if (this.cards.has(key)) return;
    this.cards.set(key, { card, at: now });
    if (this.cards.size > MAX_ROWS) this.cards.delete(this.cards.keys().next().value!);
  }

  clear(): void {
    this.cards.clear();
  }
}

export interface SelectedReport {
  row: number;
  missing: string[];
  projects: string[];
  /** The page says the profile does not exist: confirmed by the owner's own review, or still to be confirmed. */
  profile?: 'unavailable' | 'possibly_missing';
  /** Read before an earlier batch stopped; not opened again. */
  reused?: boolean;
}

/** Bind the owner's selection to a fresh, unique row before any profile opens. */
export async function collectSelected(s: CrmState, t: CrmSheetsTransport, input: Selection, read: ProfileReader | undefined, now: number, progress = new ReadProgress()) {
  if (!read || input?.confirmed !== true || !s.config.sheet ||
      input.sheetKey !== sheetBindingKey(s.config.sheet.spreadsheetId, s.config.sheet.sheetId) || !LAWFUL_BASES.includes(input.basis) ||
      !Array.isArray(input.rows) || !input.rows.length || input.rows.length > MAX_ROWS ||
      new Set(input.rows.map(r => r.id)).size !== input.rows.length || validateIcpSettings(s.config.taxonomy, s.config.taxonomy).length) invalid();
  const { schema } = s.config;
  const first = schema.headerRow + 1;
  const [headers] = await t.readRows(first - 1, first - 1, 52);
  const resolved = resolveSchema(schema, (headers ?? []).map(c => c.value));
  if (!resolved.ok || !resolved.indexes.profileUrl || !resolved.indexes.email || !resolved.indexes.phone) invalid();
  const ix = resolved.indexes;
  const index = indexRows(await t.readRows(first, first - 1 + MAX_DATA_ROWS, lastColumn(ix)), ix, first);
  const targets = input.rows.map(({ id, row, url }) => {
    const item = s.queue.find(q => q.id === id);
    if (!item || item.rowHint !== row || !item.profileUrl || item.profileUrl !== url) invalid();
    const keys = identityKeys(item.crmId, item.profileUrl);
    const hit = findRow(index, keys);
    if (!hit || hit === 'duplicate' || hit.row !== row || hit.keys.length !== keys.length ||
        !keys.every(key => hit.keys.includes(key))) invalid();
    const subject: ContactInputs = {};
    for (const key of ['role', 'company', 'location', ...ICP_INPUT_FIELDS] as const) {
      const column = ix[key];
      if (column) subject[key] = hit.cells[column - 1]?.value.trim().slice(0, 200) ?? '';
    }
    const hash = rowFingerprint(hit.cells);
    return { id, row, url, keys, hash, subject, item, status: ix.reviewStatus ? hit.cells[ix.reviewStatus - 1] : undefined,
      key: JSON.stringify([input.sheetKey, id, url, row, hash, input.basis]) };
  });
  const candidates: import('./distribution').Candidate[] = [];
  const proposals: ContactProposal[] = [];
  const reports: SelectedReport[] = [];
  const reads = new Map<string, ProfileRead>();
  const validate = (id: string, card: ProfileCard) => validateCapture({
    contactId: id, fields: { email: card.email.value, phone: card.phone.value },
    source: 'authorized_import', ownerConfirmed: true, lawfulBasis: input.basis,
  }, { now, retention: s.config.retention });
  const reused = new Set<string>();
  for (const target of targets) {
    const card = progress.get(target.key, now);
    if (card) { reads.set(target.id, card); reused.add(target.id); }
  }
  // Bound open tabs and stop scheduling if any page is inconclusive.
  const unread = targets.filter(target => !reused.has(target.id));
  for (let start = 0; start < unread.length; start += 3) {
    const batch = unread.slice(start, start + 3);
    const results = await Promise.all(batch.map(async (target): Promise<ProfileRead> => {
      try { return await read(target.url); } catch { return { status: 'inconclusive', reason: 'provider_error' }; }
    }));
    const problems: string[] = [];
    for (const [i, target] of batch.entries()) {
      const result = results[i]!;
      let problem = readProblem(result, target.url);
      if (!problem && result.status === 'complete') {
        const checked = validate(target.id, result);
        if (!checked.ok || fields.some(k => result[k].outcome === 'present' && !checked.capture.fields[k])) problem = 'a contact field is not valid';
        else progress.keep(target.key, result, now);
      }
      if (problem) problems.push('row ' + target.row + ' (' + problem + ')');
      else reads.set(target.id, result);
    }
    if (problems.length) {
      const kept = [...reads.values()].filter(r => r.status === 'complete').length;
      throw new AgentError('INVALID_STATE', 'Could not confirm Contact info for ' + problems.join(', ') + '. No preview created.' +
        (kept ? ' Rows already read: ' + kept + '. They stay in memory for up to 10 minutes and are used only if you confirm a new selection.' : ''), false);
    }
  }
  for (const target of targets) {
    const result = reads.get(target.id)!;
    if (result.status === 'not_found') {
      // Red needs both: the page says so now, and the owner recorded it in the queue.
      const confirmed = target.item.status === 'unavailable';
      reports.push({ row: target.row, missing: [], projects: [], profile: confirmed ? 'unavailable' : 'possibly_missing' });
      if (confirmed) proposals.push({
        contactId: target.id, keys: target.keys,
        // A status the sheet already shows is kept; only the colour is proposed then.
        values: isEmptyCell(target.status) ? { reviewStatus: statusText(target.item) } : {},
        outcome: 'profile_unavailable',
        selected: { row: target.row, hash: target.hash, missing: [], basis: input.basis },
      });
      continue;
    }
    if (result.status !== 'complete') invalid();
    const card = result;
    const checked = validate(target.id, card);
    if (!checked.ok) invalid();
    const values = checked.capture.fields;
    const missing = fields.filter(k => card[k].outcome === 'absent');
    const { subject } = target;
    const fit = assessContact(s.config.taxonomy, {
      ...subject, role: [subject.role, card.professional].filter(Boolean).join(' ').trim(),
    }, evidenceOf(subject, undefined, card.professional), s.assessments.filter(a => a.contactId === target.id));
    const segments = s.config.taxonomy.segments.length;
    const projects = fit.fits.map((f, i) => i >= segments || f.decidedBy === 'owner' ? describeFit(f)
      : f.label + ' — ' + (f.status === 'weak' ? 'no match' : f.status) +
        (f.status === 'match' ? ' (' + f.reasons.flatMap(r => r.rule ? [r.rule] : []).join(', ') + ')' : ''));
    candidates.push({ contactId: target.id, source: target.row, url: target.url,
      email: values.email, phone: values.phone, matches: fit.tags, missing,
      holds: fit.fits.filter(f => f.decidedBy === 'owner' && f.status !== 'match').map(f => f.label),
      evidence: Object.fromEntries(fit.fits.filter(f => f.status === 'match').map(f => [f.label, f.decidedBy === 'owner' ? 'Your recorded assessment: match'
        : f.reasons.flatMap(r => r.code === 'CRITERION_MATCHED' && r.rule ? [`${r.attribute} ${r.rule}`] : []).join(', ')])) });
    reports.push({ row: target.row, missing, projects, ...(reused.has(target.id) && { reused: true }) });
    proposals.push({
      contactId: target.id, keys: target.keys, values: { ...values,
        ...(fit.tags.length && { icpTags: fit.tags.join(', '), icpRationale: fit.rationale }) },
      outcome: missing.length === 2 ? 'no_contact_info' : 'contact_info_found',
      selected: { row: target.row, hash: target.hash, missing, basis: input.basis },
    });
  }
  return { proposals, reports, candidates };
}
