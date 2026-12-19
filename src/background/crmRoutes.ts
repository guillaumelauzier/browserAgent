import type { SheetsClient } from '../integrations/google-sheets/SheetsClient';
import { parseSpreadsheetUrl } from '../integrations/table/a1';
import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import type { CrmService } from '../crm/service';

export interface CrmDeps {
  service: CrmService;
  /** Resolves the worksheet the owner picked (read-only metadata). */
  sheets: Pick<SheetsClient, 'getSpreadsheet'>;
}

type CrmRequest = Extract<UiRequest, { type: `crm${string}` }>;

export function isCrmRequest(req: UiRequest): req is CrmRequest {
  return req.type.startsWith('crm');
}

/** CRM enrichment (#70). Approval-gated writes to the owner's own sheet; no page automation. */
export async function routeCrm(req: CrmRequest, d: CrmDeps): Promise<UiResponseMap[CrmRequest['type']]> {
  const s = d.service;
  switch (req.type) {
    case 'crmView':
      return s.view();
    case 'crmConfigure': {
      let sheet;
      if (req.sheet) {
        const parsed = parseSpreadsheetUrl(req.sheet.url);
        if (!parsed) throw new AgentError('INVALID_ACTION', 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
        const info = await d.sheets.getSpreadsheet(parsed.spreadsheetId);
        const ws = info.sheets.find((x) => x.sheetId === req.sheet!.sheetId);
        if (!ws) throw new AgentError('NOT_FOUND', 'Worksheet not found in this spreadsheet.');
        sheet = { spreadsheetId: info.spreadsheetId, sheetId: ws.sheetId, sheetTitle: ws.title, spreadsheetTitle: info.title };
      }
      return s.configure({
        ...(sheet && { sheet }),
        ...(req.schema && { schema: req.schema }),
        ...(req.taxonomy && { taxonomy: req.taxonomy }),
        ...(req.retentionDays !== undefined && { retentionDays: req.retentionDays }),
        ...(req.batchRows !== undefined && { batchRows: req.batchRows }),
      });
    }
    case 'crmCreateWorksheet': {
      if (!req.url) return s.createWorksheet({ title: req.title });
      const parsed = parseSpreadsheetUrl(req.url);
      if (!parsed) throw new AgentError('INVALID_ACTION', 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
      const info = await d.sheets.getSpreadsheet(parsed.spreadsheetId);
      return s.createWorksheet({ title: req.title, spreadsheetId: info.spreadsheetId, spreadsheetTitle: info.title });
    }
    case 'crmImport':
      return s.importQueue();
    case 'crmReview':
      return s.review(req.contactId, req.action);
    case 'crmCapture':
      return s.capture(req.input);
    case 'crmPreview':
      return s.preview();
    case 'crmApprove':
      await s.approve(req.jobId, req.approvals, req.formatting, req.append ?? []);
      return s.run(req.jobId);
    case 'crmPause':
      return s.pause(req.jobId);
    case 'crmResume':
      return s.resume(req.jobId);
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
    case 'crmExport':
      return { name: 'crm-captures.csv', csv: await s.exportCsv() };
  }
}
