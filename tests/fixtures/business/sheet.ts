/** An in-memory worksheet with the behaviour the engine relies on: literal values, fixed sheet id (#369). */
import type { ApplyPorts, WriteIntent } from '../../../src/business/sheets/apply';
import { mergeWritten } from '../../../src/business/sheets/apply';
import type { Written } from '../../../src/business/sheets/plan';
import type { SheetCell } from '../../../src/crm/types';

export class FakeSheet {
  writes = 0;
  written: Written = {};
  intent?: WriteIntent;
  account = 'gacct-000000000000000000000001';
  clock = 1_000_000_000;
  /** Runs instead of the next write; call `land` to let it through. */
  onWrite?: (land: () => void) => void | Promise<void>;
  constructor(
    public rows: SheetCell[][],
    readonly sheetId = 7,
    readonly spreadsheetId = 'synthetic-sheet',
  ) {}

  static of(header: readonly string[], rows: string[][] = [], sheetId = 7) {
    return new FakeSheet([header, ...rows].map((r) => r.map((value) => ({ value }))), sheetId);
  }
  values = () => this.rows.map((r) => r.map((c) => c.value));

  ports(over: Partial<ApplyPorts> = {}): ApplyPorts {
    return {
      transport: {
        sheetId: this.sheetId,
        readRows: async (from, to, n) => Array.from({ length: to - from + 1 }, (_, i) => Array.from({ length: n }, (_, c) => ({ value: '', ...this.rows[from - 1 + i]?.[c] }))),
        writeValues: async (cells) => {
          if (!this.intent) throw new Error('No intent was saved before the write.');
          this.writes++;
          const land = () => {
            for (const { row, col, value } of cells) {
              while (this.rows.length < row) this.rows.push([]);
              const r = this.rows[row - 1]!;
              while (r.length < col) r.push({ value: '' });
              r[col - 1] = { value };
            }
          };
          const hook = this.onWrite;
          this.onWrite = undefined;
          if (hook) await hook(land);
          else land();
        },
      },
      spreadsheetId: this.spreadsheetId,
      accountId: async () => this.account,
      pendingIntent: async () => this.intent,
      saveIntent: async (i) => void (this.intent = structuredClone(i)),
      settleIntent: async (id, written, rekeyed) => {
        if (this.intent?.id === id) this.intent = undefined;
        this.written = mergeWritten(this.written, written, rekeyed);
      },
      newId: () => `intent-${this.writes + 1}`,
      now: () => this.clock,
      ...over,
    };
  }
}
