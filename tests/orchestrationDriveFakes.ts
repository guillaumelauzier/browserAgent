/**
 * In-memory read-only Drive and Sheets fakes for #37/#38 tests. Every ID is
 * fictional (`fixture…`); nothing here talks to Google.
 */
import { DOC_MIME, FOLDER_MIME, type DriveFileMeta } from '../src/integrations/google-drive/DriveClient';
import { AgentError } from '../src/shared/types/results';
import type { DriveReadPort } from '../src/research/orchestration/deliveryReceipt';

export type FakeFailure = 'auth' | '403' | '404';

interface Node {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  version: number;
  modifiedTime: number;
  text: string;
}

export function failure(kind: FakeFailure): AgentError {
  if (kind === 'auth') return new AgentError('AUTH_REQUIRED', 'sign in');
  if (kind === '403') return new AgentError('DATA_SOURCE_ERROR', 'denied', false, { status: 403 });
  return new AgentError('NOT_FOUND', 'not found', false, { status: 404 });
}

export class FakeDrive implements DriveReadPort {
  readonly nodes = new Map<string, Node>();
  /** Per-ID failures for fileMeta/readText/listFolder. */
  readonly failures = new Map<string, FakeFailure>();
  /** Every call, for asserting read-only use. */
  readonly calls: string[] = [];
  now: number;
  private seq = 0;

  constructor(now: number) {
    this.now = now;
  }

  folder(id: string, parent?: string, name = `Folder ${id}`): string {
    this.nodes.set(id, { id, name, mimeType: FOLDER_MIME, parents: parent ? [parent] : [], trashed: false, version: 1, modifiedTime: this.now, text: '' });
    return id;
  }

  doc(name: string, parent: string, text: string, opts: { id?: string; modified?: number; mimeType?: string } = {}): string {
    const id = opts.id ?? `fixtureDoc${String(++this.seq).padStart(6, '0')}`;
    this.nodes.set(id, { id, name, mimeType: opts.mimeType ?? DOC_MIME, parents: [parent], trashed: false, version: 1, modifiedTime: opts.modified ?? this.now, text });
    return id;
  }

  /** An edit: new text, new version, new modifiedTime. */
  edit(id: string, text: string, at = this.now): void {
    const n = this.nodes.get(id)!;
    n.text = text;
    n.version++;
    n.modifiedTime = at;
  }

  move(id: string, parent: string): void {
    const n = this.nodes.get(id)!;
    n.parents = [parent];
    n.version++;
  }

  trash(id: string): void {
    this.nodes.get(id)!.trashed = true;
  }

  private meta(n: Node): DriveFileMeta {
    return { id: n.id, name: n.name, mimeType: n.mimeType, parents: [...n.parents], trashed: n.trashed, version: String(n.version), modifiedTime: new Date(n.modifiedTime).toISOString() };
  }

  private fail(id: string): void {
    const f = this.failures.get(id) ?? this.failures.get('*');
    if (f) throw failure(f);
  }

  async fileMeta(id: string): Promise<DriveFileMeta> {
    this.calls.push(`fileMeta:${id}`);
    this.fail(id);
    const n = this.nodes.get(id);
    if (!n) throw failure('404');
    return this.meta(n);
  }

  async listFolder(folderId: string, modifiedAfter?: Date): Promise<DriveFileMeta[]> {
    this.calls.push(`listFolder:${folderId}`);
    this.fail(folderId);
    if (!this.nodes.has(folderId)) throw failure('404');
    return [...this.nodes.values()].filter((n) => !n.trashed && n.parents.includes(folderId) && (!modifiedAfter || n.modifiedTime > modifiedAfter.getTime())).map((n) => this.meta(n));
  }

  async readText(file: Pick<DriveFileMeta, 'id' | 'mimeType'>): Promise<string> {
    this.calls.push(`readText:${file.id}`);
    this.fail(`text:${file.id}`);
    this.fail(file.id);
    const n = this.nodes.get(file.id);
    if (!n) throw failure('404');
    return n.text;
  }
}

/** A read-only sheet: `getValues` only. */
export class FakeSheet {
  values: string[][] = [];
  /** Other spreadsheets by ID (M03 package sheets); any other ID reads `values` (the register). */
  readonly sheets = new Map<string, string[][]>();
  failure?: FakeFailure | 'network';
  readonly calls: string[] = [];

  async getValues(spreadsheetId: string, range: string): Promise<string[][]> {
    this.calls.push(`getValues:${spreadsheetId}:${range}`);
    if (this.failure === 'network') throw new AgentError('DATA_SOURCE_ERROR', 'Cannot reach Google', true);
    if (this.failure) throw failure(this.failure);
    return (this.sheets.get(spreadsheetId) ?? this.values).map((r) => [...r]);
  }
}
