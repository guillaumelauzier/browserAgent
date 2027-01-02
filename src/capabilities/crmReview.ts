/**
 * CRM review from the run panel (#370): reads the CRM worksheet again and
 * prepares the changes for the review in the CRM panel. It approves nothing
 * and writes nothing to a sheet. Only numbers go into the run.
 */
import type { CrmService } from '../crm/service';
import { accountHoldError } from '../crm/service';
import type { SyncJobStatus } from '../crm/sync';
import { AgentError } from '../shared/types/results';
import type { RecordCapability, RecordSource } from './types';

export type CrmReviewPort = Pick<CrmService, 'view' | 'importQueue' | 'preview'>;
export type CrmReviewSettings = Record<string, never>;

const NO_SHEET = 'Choose the CRM spreadsheet and worksheet in the CRM panel first.';
/** A newer preview would take the place of this work in the CRM panel. */
const UNFINISHED: ReadonlySet<SyncJobStatus> = new Set(['ready', 'running', 'paused', 'blocked', 'needs_reconciliation']);

const changed = () => new AgentError('APPROVAL_STALE', 'The CRM worksheet was changed after the review. Review the run again.', false);

/** `crm` is asked for when it is needed: the service may be made later than the runs. */
export function crmReview(crm: () => CrmReviewPort): RecordCapability<CrmReviewSettings> {
  const source = async (): Promise<RecordSource> => {
    const { selectionKey, config: { sheet } } = await crm().view();
    if (!selectionKey || !sheet) throw new AgentError('INVALID_STATE', NO_SHEET, false);
    return { key: selectionKey, label: `worksheet “${sheet.sheetTitle}”${sheet.spreadsheetTitle ? ` of “${sheet.spreadsheetTitle}”` : ''}` };
  };
  return {
    id: 'crm_review',
    description: 'Reads the CRM worksheet again and prepares the changes for your review in the CRM panel. It covers the whole worksheet, whatever project the run belongs to.',
    actions: ['observe'],
    availability: async () => {
      const { config, account } = await crm().view();
      if (!config.sheet) return { ok: false, reason: 'not_configured', message: NO_SHEET };
      if (account?.status === 'mismatch' || account?.status === 'unbound') return { ok: false, reason: 'not_configured', message: accountHoldError(account.status).message };
      return { ok: true };
    },
    parseSettings: (input) => (typeof input === 'object' && input !== null && !Array.isArray(input) && !Object.keys(input).length
      ? { ok: true, settings: {} } : { ok: false, errors: ['A CRM review has no settings.'] }),
    itemMs: () => 10_000,
    plan: () => ({
      steps: [
        'Reads the chosen CRM worksheet, and the project worksheets set up in the CRM panel, through the connected Google account.',
        'Refreshes the review queue and compares the contact details you saved with the worksheet.',
        'Opens no page and no profile, and uses no tab.',
        'Approves nothing. You approve each change in the CRM panel before anything is written.',
      ],
      localDrafts: ['Review queue', 'Proposed changes, waiting for your approval', 'Numbers of this run'],
      externalWrites: [],
    }),
    records: {
      open: 'crm',
      source,
      prepare: async (_settings, { signal, source: reviewed }) => {
        const before = await crm().view();
        if (before.jobs.some((j) => UNFINISHED.has(j.status))) throw new AgentError('INVALID_STATE', 'A CRM sync that you approved is not finished. Finish or discard it in the CRM panel first.', false);
        const { view, added, issues } = await crm().importQueue();
        signal.throwIfAborted();
        if (view.selectionKey !== reviewed) throw changed();
        const job = await crm().preview();
        if (job.sheetKey !== reviewed) throw changed();
        const changes = job.plans.flatMap((p) => p.changes).filter((c) => c.kind !== 'unchanged');
        return {
          counts: [
            { label: 'Contacts in the queue', count: view.queue.length },
            { label: 'New contacts', count: added },
            { label: 'Contacts you have not reviewed', count: view.counts.pending },
            { label: 'Rows that could not be read as a contact', count: issues.length },
            { label: 'Empty cells to fill', count: changes.filter((c) => c.kind === 'fill' && !c.formula).length },
            { label: 'Values that would be replaced', count: changes.filter((c) => c.kind === 'overwrite' && !c.formula).length },
            { label: 'Cells with a formula, never written', count: changes.filter((c) => c.formula).length },
            { label: 'New rows offered', count: job.appends?.length ?? 0 },
            { label: 'Contacts that need your decision', count: new Set(job.issues.map((i) => i.contactId)).size },
            ...(job.distribution ? [{ label: 'Contacts for project worksheets', count: new Set(job.distribution.projects.flatMap((p) => p.routes.map((r) => r.contactId))).size }] : []),
          ],
        };
      },
    },
  };
}
