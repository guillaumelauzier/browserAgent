import { AgentError } from '../shared/types/results';
import { LAWFUL_BASES, validateCapture, type LawfulBasis } from './capture';
import { assessContact, describeFit, evidenceOf, validateIcpSettings, type ContactInputs } from './projectIcp';
import { identityKeys } from './identity';
import { findRow, indexRows, rowFingerprint, sheetBindingKey } from './plan';
import { normalizeProfileUrl } from './profileUrl';
import { lastColumn, resolveSchema } from './schema';
import type { CrmState } from './store';
import { MAX_DATA_ROWS, type ContactProposal } from './sync';
import type { CrmSheetsTransport } from './transport';
import { ICP_INPUT_FIELDS } from './types';

export interface ProfileEvidence {
  url: string;
  complete: true;
  email?: string;
  phone?: string;
  professional: string;
}
export type ProfileReader = (url: string) => Promise<ProfileEvidence | null>;
export interface Selection {
  projectTitles?: string[];
  rows: { id: string; row: number; url: string }[];
  sheetKey: string;
  confirmed: boolean;
  basis: LawfulBasis;
}

function invalid(): never {
  throw new AgentError('INVALID_STATE', 'Check authorization, project rules and selected rows. Refresh the queue if the worksheet changed.', false);
}

/** Bind the owner's selection to a fresh, unique row before any profile opens. */
export async function collectSelected(s: CrmState, t: CrmSheetsTransport, input: Selection, read: ProfileReader | undefined, now: number) {
  if (!read || input?.confirmed !== true || !s.config.sheet ||
      input.sheetKey !== sheetBindingKey(s.config.sheet.spreadsheetId, s.config.sheet.sheetId) || !LAWFUL_BASES.includes(input.basis) ||
      !Array.isArray(input.rows) || !input.rows.length || input.rows.length > 25 ||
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
    return { id, row, url, keys, hash: rowFingerprint(hit.cells), subject };
  });
  const candidates: import('./distribution').Candidate[] = [];
  const proposals: ContactProposal[] = [];
  const reports: { row: number; missing: string[]; projects: string[] }[] = [];
  // Bound open tabs and stop scheduling if any page is inconclusive.
  for (let start = 0; start < targets.length; start += 3) {
    const batch = targets.slice(start, start + 3);
    const cards = await Promise.all(batch.map(async target => {
      try { return await read(target.url); } catch { return null; }
    }));
    for (const [i, target] of batch.entries()) {
      const card = cards[i];
      const profile = card?.url && normalizeProfileUrl(card.url);
      if (card?.complete !== true || !profile || !profile.ok || profile.url !== target.url)
        throw new AgentError('INVALID_STATE', 'Could not confirm Contact info for row ' + target.row + '. Review the page and access permissions. No preview created.', false);
      const checked = validateCapture({
        contactId: target.id, fields: { email: card.email, phone: card.phone },
        source: 'authorized_import', ownerConfirmed: true, lawfulBasis: input.basis,
      }, { now, retention: s.config.retention });
      const fields = ['email', 'phone'] as const;
      if (!checked.ok || fields.some(k => card[k] !== undefined && !checked.capture.fields[k]))
        throw new AgentError('INVALID_STATE', 'Ambiguous or invalid contact field on row ' + target.row + '. No preview created.', false);
      const values = checked.capture.fields;
      const missing = fields.filter(k => card[k] === undefined);
      const { subject } = target;
      const fit = assessContact(s.config.taxonomy, {
        ...subject, role: [subject.role, card.professional].filter(Boolean).join(' ').trim(),
      }, evidenceOf(subject, undefined, card.professional), s.assessments.filter(a => a.contactId === target.id));
      const segments = s.config.taxonomy.segments.length;
      const projects = fit.fits.map((f, i) => i >= segments || f.decidedBy === 'owner' ? describeFit(f)
        : f.label + ' — ' + (f.status === 'weak' ? 'no match' : f.status) +
          (f.status === 'match' ? ' (' + f.reasons.flatMap(r => r.rule ? [r.rule] : []).join(', ') + ')' : ''));
      candidates.push({ contactId: target.id, source: target.row, url: target.url,
        email: values.email, phone: values.phone, matches: fit.tags });
      reports.push({ row: target.row, missing, projects });
      proposals.push({
        contactId: target.id, keys: target.keys, values: { ...values,
          ...(fit.tags.length && { icpTags: fit.tags.join(', '), icpRationale: fit.rationale }) },
        outcome: missing.length === 2 ? 'no_contact_info' : 'contact_info_found',
        selected: { row: target.row, hash: target.hash, missing, basis: input.basis },
      });
    }
  }
  return { proposals, reports, candidates };
}
