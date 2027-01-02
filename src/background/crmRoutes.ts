import type { SheetsClient } from '../integrations/google-sheets/SheetsClient';
import { columnLetter, parseSpreadsheetUrl, quoteSheet } from '../integrations/table/a1';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import { describeSchemaProblem, resolveSchema, type CrmSchema } from '../crm/schema';
import { redactCrmError } from '../crm/redact';
import type { ConnectionsImport } from '../crm/connections/importer';
import type { CrmService } from '../crm/service';
import type { SyncJob } from '../crm/sync';

export interface CrmDeps {
  service: CrmService;
  /** Aggregate professional evidence from the local store and owned QA reports. */
  marketing?: (minCohort: number) => Promise<import('../crm/marketingView').MarketingView>;
  /** Connections export import (#358). Absent: import requests are refused. */
  connections?: ConnectionsImport;
  readProfile?: import('../crm/selectedReview').ProfileReader;
  /** Resolves the worksheet the owner picked and reads its header row (read-only). */
  sheets: Pick<SheetsClient, 'getSpreadsheet' | 'getGridData'>;
  /** Waits between checks while a sync starts (tests pass a no-op). */
  tick?: () => Promise<void>;
}

type CrmRequest = Extract<UiRequest, { type: `crm${string}` }>;

export function isCrmRequest(req: UiRequest): req is CrmRequest {
  return req.type.startsWith('crm');
}

/** Columns read when looking at a header row (the sheet's own width, at most 52). */
const MAX_HEADER_COLS = 52;

/**
 * Syncs started from the panel run in the background (#76): `crmApprove`
 * and `crmResume` return as soon as the job is running, so the panel can
 * poll `crmJobStatus` and reach Pause between batches. A run that throws is
 * remembered here so the panel can show why; nothing is retried. The text
 * kept is already redacted: `crmJobStatus` returns it as data, so the
 * router's redaction of rejected requests never sees it (#76, P2).
 */
const runs = new Map<string, { active: boolean; error?: string }>();

const errText = (e: unknown) => redactCrmError(e).message;

async function findJob(s: CrmService, jobId: string): Promise<SyncJob> {
  const job = (await s.view()).jobs.find((j) => j.id === jobId);
  if (!job) throw new AgentError('NOT_FOUND', 'Sync not found.', false);
  return job;
}

/**
 * Starts `work` (a run or a resume) without awaiting it to the end. Returns
 * once the stored job is running, or with the result if it finished first.
 */
async function startInBackground(s: CrmService, jobId: string, work: () => Promise<SyncJob>, tick: () => Promise<void>): Promise<SyncJob> {
  if (runs.get(jobId)?.active) throw new AgentError('INVALID_STATE', 'This sync is already running.', false);
  const entry: { active: boolean; error?: string } = { active: true };
  runs.set(jobId, entry);
  let settled: { job?: SyncJob; error?: unknown } | undefined;
  void work().then(
    (job) => {
      entry.active = false;
      settled = { job };
    },
    (e: unknown) => {
      entry.active = false;
      entry.error = errText(e);
      settled = { error: e };
    },
  );
  for (let i = 0; i < 200; i++) {
    await tick();
    if (settled) {
      if (settled.job) return settled.job;
      throw settled.error;
    }
    const job = await findJob(s, jobId);
    if (job.status === 'running') return job;
  }
  return findJob(s, jobId);
}

/** Reads the header row of a worksheet (display values, trailing blanks kept). */
async function readHeaders(service: CrmService, sheets: CrmDeps['sheets'], url: string, sheetId: number, headerRow: number) {
  service.assertNetworkAllowed();
  await service.assertAccountAllowed();
  const parsed = parseSpreadsheetUrl(url);
  if (!parsed) throw new AgentError('INVALID_ACTION', 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
  if (!Number.isInteger(headerRow) || headerRow < 1 || headerRow > 100) throw new AgentError('INVALID_ACTION', 'The header row must be between 1 and 100.', false);
  const info = await sheets.getSpreadsheet(parsed.spreadsheetId);
  const ws = info.sheets.find((x) => x.sheetId === sheetId);
  if (!ws) throw new AgentError('NOT_FOUND', 'Worksheet not found in this spreadsheet.');
  if (ws.rowCount && headerRow > ws.rowCount) throw new AgentError('INVALID_ACTION', `The worksheet has only ${ws.rowCount} row(s).`, false);
  const cols = Math.max(1, Math.min(MAX_HEADER_COLS, ws.columnCount || MAX_HEADER_COLS));
  const grid = await sheets.getGridData(info.spreadsheetId, `${quoteSheet(ws.title)}!A${headerRow}:${columnLetter(cols)}${headerRow}`);
  const row = grid[0] ?? [];
  const headers = Array.from({ length: cols }, (_, i) => (row[i]?.value ?? '').trim());
  while (headers.length && !headers[headers.length - 1]) headers.pop();
  return { info, ws, headers };
}

type ImportRequest = Extract<CrmRequest, { type: `crmImport${string}` }>;
type ConnectionsRequest = Exclude<ImportRequest, { type: 'crmImport' }>;

/** Connections export import (#358): rows come from the file the owner picked, never from a page. */
async function routeConnections(req: ConnectionsRequest, c: ConnectionsImport | undefined): Promise<UiResponseMap[ConnectionsRequest['type']]> {
  if (!c) throw new AgentError('INVALID_STATE', 'Importing a connections export is not available.', false);
  switch (req.type) {
    case 'crmImportBegin':
      return c.begin(req.start);
    case 'crmImportRows':
      return c.rows(req.id, req.batch, req.rows);
    case 'crmImportPreview':
      return c.finish(req.id, req.rowsRead);
    case 'crmImportDrop':
      c.drop(req.id);
      return true;
    case 'crmImportApprove':
      return c.approve(req.id, { newRows: req.newRows, fills: req.fills });
    case 'crmImportAnswer':
      return c.answer(req.line, req.add);
    case 'crmImportStatus':
      return c.status();
    case 'crmImportPause':
      return c.pause();
    case 'crmImportResume':
      return c.resume();
    case 'crmImportReconcile':
      return c.reconcile();
    case 'crmImportCancel':
      return c.cancel();
  }
}

/** CRM enrichment (#70). Approval-gated writes to the owner's own sheet; no page automation. */
export async function routeCrm(req: CrmRequest, d: CrmDeps): Promise<UiResponseMap[CrmRequest['type']]> {
  const s = d.service;
  const tick = d.tick ?? (() => new Promise<void>((r) => setTimeout(r, 10)));
  switch (req.type) {
    case 'crmView':
      return s.view();
    case 'crmMarketing':
      if (!d.marketing) throw new AgentError('INVALID_STATE', 'Local marketing reports are unavailable.', false);
      return d.marketing(req.minCohort);
    case 'crmInspectWorksheet': {
      const { headers } = await readHeaders(s, d.sheets, req.url, req.sheetId, req.headerRow);
      return { headers };
    }
    case 'crmConfigure': {
      let sheet;
      if (req.sheet) {
        // The mapping is checked against the chosen worksheet's header row before anything is saved.
        const schema: CrmSchema = req.schema ?? (await s.view()).config.schema;
        const { info, ws, headers } = await readHeaders(s, d.sheets, req.sheet.url, req.sheet.sheetId, schema.headerRow);
        const resolved = resolveSchema(schema, headers);
        if (!resolved.ok) throw new AgentError('INVALID_STATE', `This worksheet does not match the mapping: ${resolved.problems.map(describeSchemaProblem).join(' ')}`, false);
        sheet = { spreadsheetId: info.spreadsheetId, sheetId: ws.sheetId, sheetTitle: ws.title, spreadsheetTitle: info.title };
      }
      return s.configure({
        ...(sheet && { sheet }),
        ...(req.schema && { schema: req.schema }),
        ...(req.taxonomy && { taxonomy: req.taxonomy }),
        ...(req.retentionDays !== undefined && { retentionDays: req.retentionDays }),
        ...(req.batchRows !== undefined && { batchRows: req.batchRows }),
        ...(req.destinations && { destinations: req.destinations }),
      });
    }
    case 'crmCreateWorksheet': {
      if (!req.url) return s.createWorksheet({ title: req.title });
      const parsed = parseSpreadsheetUrl(req.url);
      if (!parsed) throw new AgentError('INVALID_ACTION', 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
      s.assertNetworkAllowed();
      await s.assertAccountAllowed();
      const info = await d.sheets.getSpreadsheet(parsed.spreadsheetId);
      return s.createWorksheet({ title: req.title, spreadsheetId: info.spreadsheetId, spreadsheetTitle: info.title });
    }
    case 'crmImport':
      return s.importQueue();
    case 'crmReview':
      // A confirmed-unavailable profile turns the row red: the owner confirms it as a separate step.
      if (req.action === 'profile_unavailable' && req.confirmUnavailable !== true) {
        throw new AgentError('INVALID_ACTION', 'Confirm that the profile is unavailable or deleted before recording it.', false);
      }
      return s.review(req.contactId, req.action);
    case 'crmFits':
      return s.fits(req.contactId);
    case 'crmReviewFit':
      return s.reviewFit(req.contactId, req.projectId, req.status);
    case 'crmCapture':
      return s.capture(req.input);
    case 'crmSelectedPreview':
      return s.previewSelected(req.selection, d.readProfile);
    case 'crmPreview':
      return s.preview();
    case 'crmApprove':
      await s.approve(req.jobId, req.approvals, req.formatting, req.append ?? []);
      return startInBackground(s, req.jobId, () => s.run(req.jobId), tick);
    case 'crmJobStatus': {
      const job = await findJob(s, req.jobId);
      const r = runs.get(req.jobId);
      return { job, active: r?.active ?? false, ...(r?.error && { error: r.error }) };
    }
    case 'crmPause':
      return s.pause(req.jobId);
    case 'crmResume':
      return startInBackground(s, req.jobId, () => s.resume(req.jobId), tick);
    case 'crmReconcile':
      return s.reconcile(req.jobId);
    case 'crmCancel':
      return s.cancel(req.jobId);
    case 'crmDeleteContact':
      return s.deleteContact(req.contactId);
    case 'crmPurge':
      return s.purgeExpired();
    case 'crmWipe':
      return s.wipe();
    case 'crmBindAccount':
      // The owner confirmed the connected Google account for this CRM (#5 item 9).
      return s.bindAccount();
    case 'crmExport':
      return { name: 'crm-captures.csv', csv: await s.exportCsv() };
    default:
      return routeConnections(req, d.connections);
  }
}
