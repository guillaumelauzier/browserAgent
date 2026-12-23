/**
 * Incremental CSV reader for a connections export (#358).
 *
 * Text arrives in chunks of any size; records come out one by one and only
 * the record being read is kept in memory. The result never depends on where
 * the chunks were cut. A record that cannot be read is reported with a
 * reason, never dropped: an opening quote with no closing one gives up only
 * the line it is on, and reading continues on the next line.
 */
export type Delimiter = ',' | ';' | '\t';
export const DELIMITERS: readonly Delimiter[] = [',', ';', '\t'];

export type CsvProblem = 'unterminated_quote' | 'text_after_quote' | 'too_many_cells' | 'too_long';

export interface CsvRecord {
  /** 1-based line of the file the record starts on. */
  line: number;
  cells: string[];
  problem?: CsvProblem;
}

/** Longest record kept in memory. A quoted cell still open after this many characters is treated as unterminated. */
export const MAX_RECORD_CHARS = 16_384;

const QUOTE = 34;
const LF = 10;
const CR = 13;

const isBlank = (cells: readonly string[]) => cells.every((c) => !c.trim());

export class CsvStream {
  /** Cells per record once the header is known; a record with more (non-blank) cells is a problem. */
  columns?: number;
  /** Wholly empty lines passed over (they are not records). */
  blankLines = 0;

  private buf = '';
  /** Start of the current record in `buf`, and the read position. */
  private start = 0;
  private pos = 0;
  /** Start of the text not yet copied into `cell`. */
  private from = 0;
  private line = 1;
  private cells: string[] = [];
  private cell = '';
  private state: 'plain' | 'quoted' | 'closed' | 'skipping' = 'plain';
  private problem?: CsvProblem;
  private readonly delimiter: number;

  constructor(delimiter: Delimiter, private readonly onRecord: (r: CsvRecord) => void) {
    this.delimiter = delimiter.charCodeAt(0);
  }

  push(text: string): void {
    this.buf += text;
    this.scan(false);
    // Only the unfinished record is kept.
    this.buf = this.buf.slice(this.start);
    this.pos -= this.start;
    this.from -= this.start;
    this.start = 0;
  }

  /** End of the file: the last record, or whatever an unclosed quote was holding. */
  end(): void {
    this.scan(true);
  }

  private scan(final: boolean): void {
    for (;;) {
      this.read(final);
      if (!final) {
        if (this.pos - this.start > MAX_RECORD_CHARS + 1) {
          this.overLimit();
          continue;
        }
        return;
      }
      if (this.state === 'quoted') {
        this.giveUp();
        continue;
      }
      if (this.pos > this.start) this.endRecord(this.buf.length, 0);
      return;
    }
  }

  private read(final: boolean): void {
    const s = this.buf;
    const n = s.length;
    while (this.pos < n) {
      if (this.pos - this.start > MAX_RECORD_CHARS) {
        this.overLimit();
        continue;
      }
      const c = s.charCodeAt(this.pos);
      if (this.state === 'quoted') {
        if (c !== QUOTE) {
          const q = s.indexOf('"', this.pos);
          this.pos = q < 0 ? n : q;
          continue;
        }
        // The next chunk decides whether this closes the cell or is an escaped quote.
        if (this.pos + 1 === n && !final) return;
        this.cell += s.slice(this.from, this.pos);
        if (s.charCodeAt(this.pos + 1) === QUOTE) {
          this.cell += '"';
          this.pos += 2;
        } else {
          this.state = 'closed';
          this.pos++;
        }
        this.from = this.pos;
        continue;
      }
      if (c === LF || c === CR) {
        if (c === CR && this.pos + 1 === n && !final) return;
        this.endRecord(this.pos, c === CR && s.charCodeAt(this.pos + 1) === LF ? 2 : 1);
        continue;
      }
      if (this.state === 'skipping') {
        this.pos++;
        this.start = this.from = this.pos;
        continue;
      }
      if (c === this.delimiter) {
        this.endCell(this.pos);
        this.pos++;
        this.from = this.pos;
        continue;
      }
      if (c === QUOTE && this.state === 'plain' && this.pos === this.from && !this.cell) {
        this.state = 'quoted';
        this.pos++;
        this.from = this.pos;
        continue;
      }
      if (this.state === 'closed') {
        // Text after a closing quote. If the cell ran over a line break, the quote that opened it was a stray one.
        if (this.spansLines()) {
          this.giveUp();
          continue;
        }
        this.problem ??= 'text_after_quote';
        this.state = 'plain';
      }
      this.pos++;
    }
  }

  /** Always gives up at the same character, so the outcome is the same however the text was cut. */
  private overLimit(): void {
    this.pos = this.start + MAX_RECORD_CHARS + 1;
    this.giveUp();
  }

  private spansLines(): boolean {
    const nl = this.firstBreak();
    return nl >= 0 && nl < this.pos;
  }

  /** Position of the first line break of the current record, or -1. */
  private firstBreak(): number {
    for (let i = this.start; i < this.pos; i++) {
      const c = this.buf.charCodeAt(i);
      if (c === LF || c === CR) return i;
    }
    return -1;
  }

  private endCell(to: number): void {
    this.cells.push(this.cell + this.buf.slice(this.from, to));
    this.cell = '';
    this.state = 'plain';
  }

  private endRecord(to: number, breakLength: number): void {
    if (this.state === 'skipping') return this.next(to + breakLength, 1);
    this.endCell(to);
    const extra = this.columns !== undefined && this.cells.length > this.columns && !isBlank(this.cells.slice(this.columns));
    if (extra && this.spansLines()) return this.giveUp();
    if (extra) this.problem ??= 'too_many_cells';
    if (!this.problem && this.cells.length === 1 && isBlank(this.cells)) this.blankLines++;
    else this.onRecord({ line: this.line, cells: this.cells, ...(this.problem && { problem: this.problem }) });
    let lines = 1;
    for (let i = this.start; i < to; i++) {
      const c = this.buf.charCodeAt(i);
      if (c === LF || (c === CR && this.buf.charCodeAt(i + 1) !== LF)) lines++;
    }
    this.next(to + breakLength, lines);
  }

  /** Reports the current line as unreadable and continues on the next one. */
  private giveUp(): void {
    const nl = this.firstBreak();
    if (nl < 0) {
      // One very long line, or an unclosed quote on the last line: the rest of the line is passed over.
      this.onRecord({ line: this.line, cells: [], problem: this.state === 'quoted' && this.pos - this.start <= MAX_RECORD_CHARS ? 'unterminated_quote' : 'too_long' });
      this.reset(this.pos);
      this.state = 'skipping';
      return;
    }
    this.onRecord({ line: this.line, cells: [], problem: 'unterminated_quote' });
    this.next(nl + (this.buf.charCodeAt(nl) === CR && this.buf.charCodeAt(nl + 1) === LF ? 2 : 1), 1);
  }

  private next(at: number, lines: number): void {
    this.line += lines;
    this.reset(at);
  }

  private reset(at: number): void {
    this.start = this.pos = this.from = at;
    this.cells = [];
    this.cell = '';
    this.state = 'plain';
    delete this.problem;
  }
}
