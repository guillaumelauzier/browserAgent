import { STORES, requestToPromise, transactionDone } from '../../storage/indexeddb/db';
import { AgentError } from '../../shared/types/results';
import { newId } from '../../shared/util/id';
import { parseCsv } from './csv';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS, pad, type CellWrite, type LocalTableRecord, type RowRead, type TableSource, type TableSourceRef } from './types';

export interface LocalTableRepository {
  get(id: string): Promise<LocalTableRecord | undefined>;
  put(t: LocalTableRecord): Promise<void>;
  list(): Promise<LocalTableRecord[]>;
  delete(id: string): Promise<void>;
}

export class IndexedDbLocalTables implements LocalTableRepository {
  constructor(private readonly getDb: () => Promise<IDBDatabase>) {}
  async get(id: string) {
    const db = await this.getDb();
    return (await requestToPromise(db.transaction(STORES.tables, 'readonly').objectStore(STORES.tables).get(id))) as LocalTableRecord | undefined;
  }
  async put(t: LocalTableRecord) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.tables, 'readwrite');
    tx.objectStore(STORES.tables).put(structuredClone(t));
    await transactionDone(tx);
  }
  async list() {
    const db = await this.getDb();
    const all = (await requestToPromise(db.transaction(STORES.tables, 'readonly').objectStore(STORES.tables).getAll())) as LocalTableRecord[];
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async delete(id: string) {
    const db = await this.getDb();
    const tx = db.transaction(STORES.tables, 'readwrite');
    tx.objectStore(STORES.tables).delete(id);
    await transactionDone(tx);
  }
}

export class MemoryLocalTables implements LocalTableRepository {
  readonly tables = new Map<string, LocalTableRecord>();
  async get(id: string) {
    const t = this.tables.get(id);
    return t ? structuredClone(t) : undefined;
  }
  async put(t: LocalTableRecord) {
    this.tables.set(t.id, structuredClone(t));
  }
  async list() {
    return [...this.tables.values()].map((t) => structuredClone(t));
  }
  async delete(id: string) {
    this.tables.delete(id);
  }
}

/** Validates and stores a CSV file as a local table. */
export async function importCsv(repo: LocalTableRepository, name: string, text: string, now = Date.now()): Promise<LocalTableRecord> {
  if (text.length > 10_000_000) throw new AgentError('INVALID_ACTION', 'CSV file is too large (max 10 MB).');
  const rows = parseCsv(text);
  while (rows.length && rows.at(-1)!.every((c) => !c.trim())) rows.pop();
  if (!rows.length) throw new AgentError('INVALID_ACTION', 'The CSV file is empty.');
  if (rows.length > MAX_TABLE_ROWS) throw new AgentError('INVALID_ACTION', `The CSV has ${rows.length} rows; the limit is ${MAX_TABLE_ROWS}.`);
  const width = Math.max(...rows.map((r) => r.length));
  if (width > MAX_TABLE_COLS) throw new AgentError('INVALID_ACTION', `The CSV has ${width} columns; the limit is ${MAX_TABLE_COLS}.`);
  const record: LocalTableRecord = {
    id: newId('tbl_'),
    name: name.replace(/\.(csv|tsv|txt)$/i, '').slice(0, 100) || 'Imported table',
    rows: rows.map((r) => pad(r, width)),
    createdAt: now,
    updatedAt: now,
  };
  await repo.put(record);
  return record;
}

export class LocalTable implements TableSource {
  readonly ref: TableSourceRef;
  constructor(
    private readonly repo: LocalTableRepository,
    private readonly record: Pick<LocalTableRecord, 'id' | 'name'>,
  ) {
    this.ref = { kind: 'local', tableId: record.id, name: record.name };
  }

  private async load(): Promise<LocalTableRecord> {
    const t = await this.repo.get(this.record.id);
    if (!t) throw new AgentError('NOT_FOUND', `Local table "${this.record.name}" no longer exists.`);
    return t;
  }

  async readAll(maxRows: number) {
    return (await this.load()).rows.slice(0, maxRows);
  }

  async readRow(row: number, lastCol: number) {
    return pad((await this.load()).rows[row - 1], lastCol);
  }

  async readRows(rows: readonly RowRead[]) {
    const t = await this.load();
    return rows.map((r) => pad(t.rows[r.row - 1], r.lastCol));
  }

  async write(cells: CellWrite[]) {
    if (!cells.length) return;
    const t = await this.load();
    for (const c of cells) {
      if (c.col > MAX_TABLE_COLS || c.row > MAX_TABLE_ROWS) throw new AgentError('INVALID_ACTION', 'Write outside the table limits.');
      while (t.rows.length < c.row) t.rows.push([]);
      const r = t.rows[c.row - 1]!;
      while (r.length < c.col) r.push('');
      r[c.col - 1] = c.value;
    }
    const width = Math.max(...t.rows.map((r) => r.length));
    t.rows = t.rows.map((r) => pad(r, width));
    t.updatedAt = Date.now();
    await this.repo.put(t);
  }
}
