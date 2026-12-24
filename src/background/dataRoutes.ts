import { AgentError } from '../shared/types/results';
import type { LocalTableSummary, UiRequest, UiResponseMap } from '../shared/types/messages';
import { SCOPES, type GoogleAuth } from '../integrations/google-sheets/GoogleAuth';
import type { SheetsClient } from '../integrations/google-sheets/SheetsClient';
import { TOKENINFO_ENDPOINT, verifyGrant } from '../integrations/google-sheets/googleVerify';
import { parseSpreadsheetUrl } from '../integrations/table/a1';
import { toCsv } from '../integrations/table/csv';
import { importCsv, type LocalTableRepository } from '../integrations/table/LocalTableStore';
import type { LocalTableRecord } from '../integrations/table/types';
import type { TableJobRunner } from '../jobs/TableJobRunner';

export interface DataDeps {
  google: GoogleAuth;
  sheets: SheetsClient;
  tables: LocalTableRepository;
  jobs: TableJobRunner;
  /** Google's tokeninfo endpoint (the e2e build points it at the local mock). */
  tokeninfoEndpoint?: string;
  /** Runs after an interactive connect (CRM account check: pauses CRM sync on another account). Never throws. */
  afterConnect?: () => Promise<unknown>;
}

type DataRequest = Extract<UiRequest, { type: `google${string}` | `sheets${string}` | `table${string}` | `source${string}` | `job${string}` }>;

const summary = (t: LocalTableRecord): LocalTableSummary => ({ id: t.id, name: t.name, createdAt: t.createdAt, updatedAt: t.updatedAt, rows: t.rows.length, columns: t.rows[0]?.length ?? 0 });

export function isDataRequest(req: UiRequest): req is DataRequest {
  return /^(google|sheets|table|source|job)/.test(req.type);
}

/** Google Sheets, local tables and table jobs. */
export async function routeData(req: DataRequest, d: DataDeps): Promise<UiResponseMap[DataRequest['type']]> {
  switch (req.type) {
    case 'googleStatus':
      return d.google.status();
    case 'googleSetClientId':
      return d.google.setClientId(req.clientId);
    case 'googleConnect':
      // Interactive: may open Google's consent window. Drive listing is requested only when browsing.
      // Connect always signs in again, so Google's account chooser is shown (#5 item 2). "Browse my
      // sheets" only adds Drive listing to a held sign-in (any new sign-in still shows the chooser).
      await d.google.connect(req.browse ? [SCOPES.sheets, SCOPES.driveMetadata] : [SCOPES.sheets], !req.browse, !req.browse && req.freshConsent === true);
      await d.afterConnect?.().catch(() => undefined);
      return d.google.status();
    case 'googleDisconnect': {
      const revoke = await d.google.disconnect();
      return { ...(await d.google.status()), revoke };
    }
    case 'googleVerify':
      // Read-only: the CRM needs the spreadsheets scope. Never opens a sign-in window.
      return d.google.withCurrentToken((token) => verifyGrant(token, ['sheets'], (u, i) => fetch(u, i), d.tokeninfoEndpoint ?? TOKENINFO_ENDPOINT));
    case 'sheetsOpen': {
      const parsed = parseSpreadsheetUrl(req.url);
      if (!parsed) throw new AgentError('INVALID_ACTION', 'Paste a Google Sheets link (docs.google.com/spreadsheets/d/…).');
      return d.sheets.getSpreadsheet(parsed.spreadsheetId, parsed.gid === undefined ? {} : { gid: parsed.gid });
    }
    case 'sheetsList':
      return d.sheets.listSpreadsheets(req.query);
    case 'tablesList':
      return (await d.tables.list()).map(summary);
    case 'tableImport':
      return summary(await importCsv(d.tables, req.name, req.text));
    case 'tableExport': {
      const t = await d.tables.get(req.id);
      if (!t) throw new AgentError('NOT_FOUND', 'Table not found.');
      return { name: `${t.name}.csv`, csv: toCsv(t.rows, { guardFormulas: true }) };
    }
    case 'tableDelete': {
      const active = (await d.jobs.list(50)).some((j) => j.config.source.kind === 'local' && j.config.source.tableId === req.id && ['preparing', 'awaiting_plan_approval', 'running', 'awaiting_user', 'paused'].includes(j.status));
      if (active) throw new AgentError('INVALID_STATE', 'A job is using this table. Stop it first.');
      await d.tables.delete(req.id);
      return true;
    }
    case 'sourceInspect':
      return d.jobs.inspect(req.source);
    case 'jobPreview':
      return d.jobs.preview(req.config);
    case 'jobCreate':
      return d.jobs.create(req.config);
    case 'jobApprovePlan':
      return d.jobs.approvePlan(req.id, req.approved);
    case 'jobPause':
      return d.jobs.pause(req.id);
    case 'jobResume':
      return d.jobs.resume(req.id);
    case 'jobStop':
      return d.jobs.stop(req.id);
    case 'jobManual':
      return d.jobs.submitManual(req.id, { ...(req.values && { values: req.values }), ...(req.skip && { skip: true }) });
    case 'jobRemap':
      return d.jobs.remapColumns(req.id, req.remap);
    case 'jobsList':
      return d.jobs.list(req.limit);
    case 'jobDelete':
      await d.jobs.remove(req.id);
      return true;
  }
}
