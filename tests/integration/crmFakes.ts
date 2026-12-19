/** In-memory worksheet for CRM tests. Synthetic data only; no network. */
import { AgentError } from '../../src/shared/types/results';
import type { CellValueWrite, CrmSheetsTransport } from '../../src/crm/transport';
import type { Rgb, SheetCell } from '../../src/crm/types';

type Fault = 'permission' | 'timeout_not_applied' | 'timeout_applied' | 'rate_limited';

export class FakeSheet implements CrmSheetsTransport {
  readonly sheetId = 7;
  cells: SheetCell[][];
  /** Calls made, for assertions (no values, just kinds). */
  log: string[] = [];
  /** Next write/format call fails this way. */
  nextWriteFault?: Fault;
  nextFormatFault?: Fault;
  denyReads = false;
  /** Runs before a write is applied (simulates a concurrent edit). */
  beforeWrite?: () => void;
  /** Writes silently ignored (sheet protections) for these rows. */
  ignoreRows = new Set<number>();

  constructor(rows: (string | SheetCell)[][]) {
    this.cells = rows.map((r) => r.map((c) => (typeof c === 'string' ? { value: c } : { ...c })));
  }

  static denied(): AgentError {
    return new AgentError('DATA_SOURCE_ERROR', 'Google denied access: The caller does not have permission', false, { status: 403 });
  }

  cell(row: number, col: number): SheetCell {
    const r = (this.cells[row - 1] ??= []);
    for (let i = r.length; i < col; i++) r.push({ value: '' });
    return r[col - 1]!;
  }

  async readRows(fromRow: number, toRow: number, lastCol: number): Promise<SheetCell[][]> {
    this.log.push(`read ${fromRow}-${toRow}`);
    if (this.denyReads) throw FakeSheet.denied();
    const out: SheetCell[][] = [];
    for (let r = fromRow; r <= Math.min(toRow, this.cells.length); r++) {
      out.push(Array.from({ length: lastCol }, (_, i) => structuredClone(this.cells[r - 1]?.[i] ?? { value: '' })));
    }
    return out;
  }

  private fault(f: Fault | undefined, apply: () => void): void {
    if (!f) return apply();
    if (f === 'permission') throw FakeSheet.denied();
    if (f === 'rate_limited') throw new AgentError('DATA_SOURCE_ERROR', 'Google Sheets error 429', true, { status: 429 });
    if (f === 'timeout_applied') apply();
    throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true);
  }

  async writeValues(cells: readonly CellValueWrite[]): Promise<void> {
    this.log.push(`write ${cells.length}`);
    this.beforeWrite?.();
    this.beforeWrite = undefined;
    const f = this.nextWriteFault;
    this.nextWriteFault = undefined;
    this.fault(f, () => {
      for (const c of cells) if (!this.ignoreRows.has(c.row)) this.cell(c.row, c.col).value = c.value;
    });
  }

  async format(requests: readonly object[]): Promise<void> {
    this.log.push(`format ${requests.length}`);
    const f = this.nextFormatFault;
    this.nextFormatFault = undefined;
    this.fault(f, () => {
      for (const req of requests as { repeatCell: { range: { sheetId: number; startRowIndex: number; startColumnIndex: number }; cell: { userEnteredFormat: { backgroundColor?: Rgb } }; fields: string } }[]) {
        const rc = req.repeatCell;
        if (rc.range.sheetId !== this.sheetId || rc.fields !== 'userEnteredFormat.backgroundColor') throw new Error('unexpected format request');
        const cell = this.cell(rc.range.startRowIndex + 1, rc.range.startColumnIndex + 1);
        const bg = rc.cell.userEnteredFormat.backgroundColor;
        if (bg) cell.background = bg;
        else delete cell.background;
      }
    });
  }

  values(row: number): string[] {
    return (this.cells[row - 1] ?? []).map((c) => c.value);
  }
}

export const HEADERS = ['CRM ID', 'Name', 'LinkedIn', 'Company', 'Role', 'Location', 'Business email', 'Business phone', 'Website', 'Industry', 'ICP tags', 'ICP rationale', 'Source', 'Last verified', 'Review status'];

/** A synthetic CRM. Row 3's profile is a hyperlink cell whose text is just the name. */
export function syntheticCrm(): FakeSheet {
  return new FakeSheet([
    HEADERS,
    ['C-001', 'Ada Example', 'https://www.linkedin.com/in/ada-example?trk=public', 'Example Analytics', 'Managing Partner', 'Lyon, FR', '', '', '', 'Venture capital', '', '', '', '', ''],
    ['C-002', 'Bo Sample', { value: 'Bo Sample', link: 'https://linkedin.com/in/Bo-Sample/' }, 'Sample Labs', 'Engineer', 'Oslo, NO', 'bo@owner-kept.example', '', '', 'Software', '', '', '', '', ''],
    ['C-003', 'Cy Placeholder', 'linkedin.com/in/cy-placeholder', 'Placeholder Inc', 'CFO', '', '', '', '', '', '', '', '', '', ''],
    ['', 'Dee Fixture', 'https://www.linkedin.com/in/dee-fixture', 'Fixture GmbH', 'VP Sales', 'Berlin, DE', '', '', '', 'Fintech', '', '', '', '', ''],
  ]);
}
