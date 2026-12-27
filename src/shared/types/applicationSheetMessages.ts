import type { ExportResult, SheetLink, SheetPreview } from '../../jobsearch/application/statusSheet';
import type { ExportRow } from '../../jobsearch/application/submission';

/** Application statuses in the owner's Google Sheet (#364). */
export type ApplicationSheetRequest =
  | { type: 'applicationSheetView' }
  /** Reads the spreadsheet's name and remembers it. Writes nothing. */
  | { type: 'applicationSheetLink'; url: string }
  | { type: 'applicationSheetUnlink' }
  | { type: 'applicationSheetPreview'; rows: ExportRow[] }
  /** `hash`: the preview the owner approved. Anything else is refused. */
  | { type: 'applicationSheetApply'; rows: ExportRow[]; hash: string };

export interface ApplicationSheetResponseMap {
  applicationSheetView: SheetLink | null;
  applicationSheetLink: SheetLink;
  applicationSheetUnlink: true;
  applicationSheetPreview: SheetPreview;
  applicationSheetApply: ExportResult;
}
