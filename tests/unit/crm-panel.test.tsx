/**
 * CRM side panel helpers and the sync preview (#76): clearing saved fields,
 * formula cells need "replace existing value" in every column, and the
 * paused/blocked actions. Synthetic jobs only; nothing is sent anywhere.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ContactCapture } from '../../src/crm/capture';
import type { FieldChange } from '../../src/crm/plan';
import type { SyncJob } from '../../src/crm/sync';
import type { ContactFit } from '../../src/crm/projectIcp';
import { captureFields, FitList, needsOverwriteApproval, SyncPanel } from '../../src/ui/pages/CrmPage';

const saved: ContactCapture = {
  contactId: 'crm:c-1',
  fields: { email: 'synthetic.person@example.test', website: 'https://www.example.test' },
  provenance: { source: 'manual_entry', capturedOn: '2026-01-01', lawfulBasis: 'legitimate_interest', ownerConfirmed: true },
  capturedAt: 0,
  expiresAt: 1,
};

function job(status: SyncJob['status'], changes: FieldChange[] = []): SyncJob {
  return {
    id: 'job-synthetic',
    createdAt: 0,
    updatedAt: 0,
    status,
    headerRow: 1,
    headerSnapshot: [],
    indexes: {},
    lastCol: 4,
    plans: changes.length ? [{ contactId: 'crm:c-1', row: 2, rowHash: 'h', changes, formatPreview: [] }] : [],
    issues: [],
    duplicates: [],
    approvals: [],
    approveFormatting: false,
    cursor: 0,
    results: [],
    intents: [],
  };
}

const render = (j: SyncJob | null, syncing = false) => renderToStaticMarkup(<SyncPanel job={j} busy={false} run={async (fn) => fn()} onJob={() => {}} hasSheet syncing={syncing} />);

describe('captureFields: what "Save details" sends', () => {
  it('sends null for a saved field whose box was emptied, so it is removed', () => {
    expect(captureFields({ email: 'synthetic.person@example.test', website: '  ' }, saved)).toEqual({ email: 'synthetic.person@example.test', website: null });
    expect(captureFields({ email: '' }, saved)).toEqual({ email: null, website: null });
  });

  it('leaves unsaved empty boxes as they are and sends new values', () => {
    expect(captureFields({ phone: '', company: 'Example Ltd' }, undefined)).toEqual({ phone: '', company: 'Example Ltd' });
    expect(captureFields({ email: 'synthetic.person@example.test', website: 'https://www.example.test', phone: '' }, saved)).toEqual({ email: 'synthetic.person@example.test', website: 'https://www.example.test', phone: '' });
  });
});

describe('needsOverwriteApproval', () => {
  it('a formula is never offered for replacement, in any column (#76: formulas are kept)', () => {
    for (const key of ['reviewStatus', 'lastVerified', 'email'] as const) expect(needsOverwriteApproval({ key, kind: 'overwrite', formula: true })).toBe(false);
  });

  it('an owner value needs it; the extension-owned columns and fills do not', () => {
    expect(needsOverwriteApproval({ key: 'email', kind: 'overwrite' })).toBe(true);
    expect(needsOverwriteApproval({ key: 'reviewStatus', kind: 'overwrite' })).toBe(false);
    expect(needsOverwriteApproval({ key: 'lastVerified', kind: 'overwrite' })).toBe(false);
    expect(needsOverwriteApproval({ key: 'email', kind: 'fill' })).toBe(false);
  });
});

describe('SyncPanel', () => {
  it('shows a formula cell as kept (conflict) with nothing to tick; other changes keep their checkboxes', () => {
    const html = render(job('awaiting_approval', [
      { key: 'reviewStatus', column: 4, before: '', after: 'Reviewed: no contact info available', kind: 'overwrite', formula: true },
      { key: 'lastVerified', column: 5, before: '2026-01-01', after: '2026-02-01', kind: 'overwrite' },
      { key: 'email', column: 6, before: 'kept@example.test', after: 'new@example.test', kind: 'overwrite' },
    ]));
    expect(html.match(/data-testid="crm-formula-cell"/g)).toHaveLength(1);
    expect(html).toContain('reviewStatus: formula kept (conflict)');
    // Two checkboxes (lastVerified, email) and one "replace existing value" (email): none for the formula.
    expect(html.match(/type="checkbox"/g)?.length).toBe(2 + 1 + 1); // + the formatting toggle
    expect(html.match(/replace existing value/g)).toHaveLength(1);
  });

  it('offers Resume and Discard for paused and blocked syncs, not while running', () => {
    for (const status of ['paused', 'blocked'] as const) {
      const html = render(job(status));
      expect(html).toContain('>Resume<');
      expect(html).toContain('>Discard<');
    }
    const running = render(job('running'), true);
    expect(running).not.toContain('>Discard<');
    expect(running).toContain('>Pause<');
  });

  it('disables Preview while a sync is being followed', () => {
    expect(render(job('running'), true)).toMatch(/<button[^>]*disabled=""[^>]*>Preview changes</);
    expect(render(job('completed'))).not.toMatch(/<button[^>]*disabled=""[^>]*>Preview changes</);
  });
});

describe('FitList (#339)', () => {
  it('explains a fit with its references and rule version, and shows an owner assessment as such', () => {
    const base: ContactFit = { kind: 'contact_fit', projectId: 'a', label: 'Project A', status: 'unknown', ruleStatus: 'unknown', decidedBy: 'rules', score: 0.5, coverage: 0.5, ruleVersion: '1-abc', reasons: [{ code: 'CRITERION_MATCHED', attribute: 'role', rule: 'contains "cfo"', refs: ['sheet:role'] }, { code: 'EVIDENCE_MISSING', attribute: 'needs', refs: [] }] };
    const html = renderToStaticMarkup(<FitList fits={[base, { ...base, projectId: 'b', label: 'Project B', status: 'match', decidedBy: 'owner' }]} busy={false} onReview={() => {}} />).replace(/&quot;/g, '"');
    expect(html).toContain('Project A: unknown (50%) — matched role contains "cfo" — missing needs');
    expect(html).toContain('Evidence: sheet:role. Rules 1-abc.');
    expect(html).toContain('Project B: match — reviewed by owner, rules say unknown');
    expect(html).toMatch(/<option value="match" selected="">Your assessment: match/);
  });
});
