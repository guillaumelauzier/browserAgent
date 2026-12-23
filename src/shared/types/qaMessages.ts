import type { AnnotationPatch } from '../../qa/report/annotations';
import type { ReportFile, ReportFormat } from '../../qa/report/export';
import type { ReportFilter, ReportView } from '../../qa/report/view';
import type { RunSummary, SaveResult } from '../../qa/store/QaReportStore';

export interface QaImportResult extends SaveResult {
  runId: string;
  /** Records and notes in the file that were not taken over. */
  leftOut: number;
}

/** Side-panel requests for QA reports (#355). Local only: nothing here reaches a model or a website. */
export type QaRequest =
  | { type: 'qaRunsList' }
  /** Reads a report exported as JSON, checks it again and saves it. */
  | { type: 'qaReportImport'; json: string }
  | { type: 'qaReportView'; runId: string; filter: ReportFilter }
  /** The exact file for the preview and the download. */
  | { type: 'qaReportExport'; runId: string; filter: ReportFilter; format: ReportFormat }
  | { type: 'qaFindingAnnotate'; fingerprint: string; patch: AnnotationPatch }
  | { type: 'qaRunDelete'; runId: string };

export interface QaResponseMap {
  qaRunsList: RunSummary[];
  qaReportImport: QaImportResult;
  qaReportView: ReportView;
  qaReportExport: ReportFile;
  qaFindingAnnotate: null;
  qaRunDelete: null;
}
