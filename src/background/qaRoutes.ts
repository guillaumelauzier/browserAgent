import { FORMATS, exportReport } from '../qa/report/export';
import { readReport } from '../qa/report/json';
import { FILTER_LABELS, buildReport, type ReportFilter } from '../qa/report/view';
import type { QaReportStore } from '../qa/store/QaReportStore';
import type { UiRequest } from '../shared/types/messages';
import type { QaRequest, QaResponseMap } from '../shared/types/qaMessages';
import { AgentError } from '../shared/types/results';

export interface QaDeps {
  store: QaReportStore;
  /** Loads the owner's configured private addresses, so the redaction masks them too. */
  loadPrivateAddresses: () => Promise<unknown>;
  now?: () => number;
}

export const isQaRequest = (req: UiRequest): req is QaRequest => req.type.startsWith('qa');

function checkFilter(filter: ReportFilter): ReportFilter {
  if (!filter || typeof filter !== 'object' || !Object.entries(filter).every(([k, v]) => k in FILTER_LABELS && typeof v === 'string')) throw new AgentError('INVALID_ACTION', 'The filter is not valid.', false);
  return filter;
}

/** QA reports (#355): import, view, export and notes. Everything stays on this device. */
export async function routeQa(req: QaRequest, d: QaDeps): Promise<QaResponseMap[QaRequest['type']]> {
  if (req.type === 'qaRunsList') return d.store.listRuns();
  await d.loadPrivateAddresses();
  switch (req.type) {
    case 'qaReportImport': {
      const read = await readReport(req.json, (d.now ?? Date.now)());
      if (!read.ok) throw new AgentError('INVALID_ACTION', read.reason, false);
      return { ...(await d.store.saveRun(read.run, read.annotations)), runId: read.run.facts.id, leftOut: read.run.leftOut + read.refusedNotes };
    }
    case 'qaReportView': {
      const filter = checkFilter(req.filter);
      const { run, annotations } = await d.store.getRun(req.runId);
      return buildReport(run, annotations, filter);
    }
    case 'qaReportExport': {
      const filter = checkFilter(req.filter);
      if (!FORMATS.includes(req.format)) throw new AgentError('INVALID_ACTION', 'Unknown report format.', false);
      const { run, annotations } = await d.store.getRun(req.runId);
      return exportReport(run, annotations, filter, req.format);
    }
    case 'qaFindingAnnotate':
      await d.store.annotate(req.fingerprint, req.patch);
      return null;
    case 'qaRunDelete':
      await d.store.deleteRun(req.runId);
      return null;
  }
}
