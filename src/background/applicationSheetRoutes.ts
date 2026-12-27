import { parseRows, type StatusSheet } from '../jobsearch/application/statusSheet';
import type { ApplicationSheetRequest, ApplicationSheetResponseMap } from '../shared/types/applicationSheetMessages';
import type { AuditEntry, UiRequest } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';

export interface ApplicationSheetDeps {
  service: StatusSheet;
  audit(e: AuditEntry): Promise<unknown>;
  now?: () => number;
}

export function isApplicationSheetRequest(req: UiRequest): req is ApplicationSheetRequest {
  return req.type.startsWith('applicationSheet');
}

/** Application statuses in the owner's Sheet (#364). The audit log keeps counts, never a job or a spreadsheet. */
export async function routeApplicationSheet(req: ApplicationSheetRequest, d: ApplicationSheetDeps): Promise<ApplicationSheetResponseMap[ApplicationSheetRequest['type']]> {
  switch (req.type) {
    case 'applicationSheetView':
      return d.service.view();
    case 'applicationSheetLink':
      return d.service.link(req.url);
    case 'applicationSheetUnlink':
      await d.service.unlink();
      return true;
    case 'applicationSheetPreview':
      return d.service.preview(parseRows(req.rows));
    case 'applicationSheetApply': {
      const at = (d.now ?? Date.now)();
      const log = (outcome: AuditEntry['outcome'], action: Record<string, unknown>, errorCode?: string) =>
        d.audit({ timestamp: at, executionId: `applications-${at}`, initiator: 'user', actionType: 'tableWrite', action: { export: 'applications', ...action }, origin: 'https://sheets.googleapis.com', risk: 'sensitive', outcome, ...(errorCode && { errorCode }) });
      try {
        const r = await d.service.apply(parseRows(req.rows), req.hash);
        await log(!r.uncertain && r.confirmed === r.total ? 'success' : 'failure', { ...r });
        return r;
      } catch (e) {
        await log('failure', {}, e instanceof AgentError ? e.code : 'INTERNAL');
        throw e;
      }
    }
  }
}
