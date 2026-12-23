/** In-memory worksheet for CRM tests. Synthetic data only; no network. */
import { AgentError } from '../../src/shared/types/results';
import type { CellValueWrite, CrmSheetRef, CrmSheetsTransport, CrmWorkbook } from '../../src/crm/transport';
import type { ProfileCard } from '../../src/crm/selectedReview';
import type { Rgb, SheetCell } from '../../src/crm/types';

type Fault = 'permission' | 'timeout_not_applied' | 'timeout_applied' | 'rate_limited';

/**
 * A stored cell. Like Google Sheets, it keeps the deprecated
 * `backgroundColor` (`background`) and the current
 * `backgroundColorStyle.rgbColor` (`backgroundStyle`) separately; the style
 * wins when both are set. `formula` marks a formula cell (its `value` is what
 * it displays, possibly blank).
 */
export type FakeCell = SheetCell & { backgroundStyle?: Rgb };

type RepeatCell = { range: { sheetId: number; startRowIndex: number; startColumnIndex: number }; cell: { userEnteredFormat: { backgroundColor?: Rgb; backgroundColorStyle?: { rgbColor?: Rgb } } }; fields: string };
const FORMAT_FIELDS = new Set(['userEnteredFormat.backgroundColor', 'userEnteredFormat.backgroundColorStyle']);

export class FakeSheet implements CrmSheetsTransport {
  cells: FakeCell[][];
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

  constructor(
    rows: (string | FakeCell)[][],
    readonly sheetId = 7,
  ) {
    this.cells = rows.map((r) => r.map((c) => (typeof c === 'string' ? { value: c } : { ...c })));
  }

  static denied(): AgentError {
    return new AgentError('DATA_SOURCE_ERROR', 'Google denied access: The caller does not have permission', false, { status: 403 });
  }

  cell(row: number, col: number): FakeCell {
    const r = (this.cells[row - 1] ??= []);
    for (let i = r.length; i < col; i++) r.push({ value: '' });
    return r[col - 1]!;
  }

  async readRows(fromRow: number, toRow: number, lastCol: number): Promise<SheetCell[][]> {
    this.log.push(`read ${fromRow}-${toRow}`);
    if (this.denyReads) throw FakeSheet.denied();
    const out: SheetCell[][] = [];
    for (let r = fromRow; r <= Math.min(toRow, this.cells.length); r++) {
      out.push(Array.from({ length: lastCol }, (_, i) => FakeSheet.asRead(this.cells[r - 1]?.[i])));
    }
    return out;
  }

  /** What SheetsClient reports for a stored cell: the style colour first, the deprecated field as fallback. */
  static asRead(c: FakeCell | undefined): SheetCell {
    if (!c) return { value: '' };
    const { backgroundStyle, background, ...rest } = structuredClone(c);
    const bg = backgroundStyle ?? background;
    return { ...rest, ...(bg && { background: bg }) };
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
      for (const c of cells) {
        if (this.ignoreRows.has(c.row)) continue;
        const cell = this.cell(c.row, c.col);
        cell.value = c.value; // RAW: a literal replaces any formula
        delete cell.formula;
      }
    });
  }

  async format(requests: readonly object[]): Promise<void> {
    this.log.push(`format ${requests.length}`);
    const f = this.nextFormatFault;
    this.nextFormatFault = undefined;
    this.fault(f, () => {
      for (const req of requests as { repeatCell: RepeatCell }[]) {
        const rc = req.repeatCell;
        const fields = rc.fields.split(',');
        if (rc.range.sheetId !== this.sheetId || !fields.length || !fields.every((f) => FORMAT_FIELDS.has(f))) throw new Error('unexpected format request');
        const cell = this.cell(rc.range.startRowIndex + 1, rc.range.startColumnIndex + 1);
        const fmt = rc.cell.userEnteredFormat;
        // Only fields in the mask change; a masked field absent from the cell is reset.
        if (fields.includes('userEnteredFormat.backgroundColor')) {
          if (fmt.backgroundColor) cell.background = fmt.backgroundColor;
          else delete cell.background;
        }
        if (fields.includes('userEnteredFormat.backgroundColorStyle')) {
          if (fmt.backgroundColorStyle?.rgbColor) cell.backgroundStyle = fmt.backgroundColorStyle.rgbColor;
          else delete cell.backgroundStyle;
        }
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

type AddFault = 'permission' | 'timeout_applied' | 'timeout_not_applied';

/** In-memory spreadsheet holding several FakeSheets, for new-worksheet tests. */
export class FakeWorkbook implements CrmWorkbook {
  sheets = new Map<number, { title: string; sheet: FakeSheet }>();
  log: string[] = [];
  nextAddFault?: AddFault;
  denyList = false;

  constructor(initial: { sheetId: number; title: string; sheet: FakeSheet }[]) {
    for (const s of initial) this.sheets.set(s.sheetId, { title: s.title, sheet: s.sheet });
  }

  async listSheets(): Promise<{ sheetId: number; title: string }[]> {
    this.log.push('list');
    if (this.denyList) throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true);
    return [...this.sheets].map(([sheetId, s]) => ({ sheetId, title: s.title }));
  }

  async addSheet(req: { sheetId: number; title: string; headerRow: number; headers: readonly string[] }): Promise<void> {
    this.log.push('addSheet');
    const f = this.nextAddFault;
    this.nextAddFault = undefined;
    if (f === 'permission') throw FakeSheet.denied();
    const apply = () => {
      // Google rejects a taken title or ID (400) and applies nothing.
      if (this.sheets.has(req.sheetId) || [...this.sheets.values()].some((s) => s.title.toLowerCase() === req.title.toLowerCase())) {
        throw new AgentError('DATA_SOURCE_ERROR', 'Google Sheets error 400: already exists', false, { status: 400 });
      }
      const rows: string[][] = Array.from({ length: req.headerRow - 1 }, () => []);
      rows.push([...req.headers]);
      this.sheets.set(req.sheetId, { title: req.title, sheet: new FakeSheet(rows, req.sheetId) });
    };
    if (f === 'timeout_not_applied') throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true);
    apply();
    if (f === 'timeout_applied') throw new AgentError('TIMEOUT', 'Google Sheets did not respond in time.', true);
  }

  transport = (ref: CrmSheetRef): CrmSheetsTransport => {
    const s = this.sheets.get(ref.sheetId);
    if (!s) throw new Error('unknown sheet');
    return s.sheet;
  };
}

/** A complete synthetic card: a field left out is confirmed absent. */
export function profileCard(url: string, c: { email?: string; phone?: string; professional?: string } = {}): ProfileCard {
  const field = (value?: string) => value === undefined ? { outcome: 'absent' as const } : { outcome: 'present' as const, value };
  return { status: 'complete', url, professional: c.professional ?? '', email: field(c.email), phone: field(c.phone) };
}
