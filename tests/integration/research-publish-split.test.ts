import { describe, expect, it, vi } from 'vitest';
import { DOC_MIME, DriveClient, FOLDER_MIME, type DriveFileRef, type DriveWriteOutcome } from '../../src/integrations/google-drive/DriveClient';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { ReportPublisher, type DriveApi } from '../../src/research/ReportPublisher';
import { PART_PROPS, reservedFileUrl, type PartLimit } from '../../src/research/reportParts';
import type { ResearchArtifact } from '../../src/research/types';
import type { AuditEntry } from '../../src/shared/types/messages';
import { routeResearch, type ResearchDeps } from '../../src/background/researchRoutes';

/* Synthetic Drive with reserved ids: a second create with the same id is refused, as Drive does. */
type Stored = DriveFileRef & { appProperties: Record<string, string>; mimeType: string; parents?: string[]; content: string };
type Fault = 'refused' | 'uncertain-lost' | 'uncertain-created' | 'throw';

class SplitDrive implements DriveApi {
  email = 'me@example.com';
  files: Stored[] = [];
  uploads: string[] = [];
  /** Faults for the next upload of a file name (consumed once). */
  faults = new Map<string, Fault>();
  /** getFile fails (not 404) this many times. */
  readFailures = 0;
  /** Changes what Drive returns for a file when read back. */
  tamper?: (f: Stored) => Stored;
  private reserved = 0;
  async account() {
    return { email: this.email, name: 'Me', canConvertMarkdown: true };
  }
  async generateIds(count: number) {
    return Array.from({ length: count }, () => `Synthetic0000Id${String(++this.reserved).padStart(4, '0')}`);
  }
  async findByAppProperty(key: string, value: string, mimeType?: string): Promise<DriveFileRef[]> {
    return this.files.filter((f) => f.appProperties[key] === value && (!mimeType || f.mimeType === mimeType)).map(({ id, name, appProperties }) => ({ id, name, appProperties: { ...appProperties } }));
  }
  async getFile(id: string): Promise<DriveFileRef> {
    if (this.readFailures > 0) {
      this.readFailures--;
      throw new Error('Cannot reach Google Drive: reset');
    }
    const f = this.files.find((x) => x.id === id);
    if (!f) throw new Error('Google Drive error 404');
    const g = this.tamper ? this.tamper(f) : f;
    return { id: g.id, name: g.name, appProperties: { ...g.appProperties } };
  }
  async createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome> {
    const f: Stored = { id: `Synthetic0000Folder${this.files.length}`, name, appProperties, mimeType: FOLDER_MIME, content: '' };
    this.files.push(f);
    return { status: 'created', file: { id: f.id, name } };
  }
  async uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string>; id?: string }, markdown: string): Promise<DriveWriteOutcome> {
    this.uploads.push(meta.name);
    const fault = this.faults.get(meta.name);
    this.faults.delete(meta.name);
    if (fault === 'throw') throw new Error('sign-in expired');
    if (fault === 'refused') return { status: 'failed', message: 'Google Drive error 500: quota', code: 'DATA_SOURCE_ERROR' };
    if (fault === 'uncertain-lost') return { status: 'uncertain', message: 'No reply. The file may have been created.' };
    if (meta.id && this.files.some((f) => f.id === meta.id)) return { status: 'failed', message: 'A file already exists with the provided ID.', code: 'DATA_SOURCE_ERROR' };
    const f: Stored = { id: meta.id ?? `Synthetic0000Auto${this.files.length}`, name: meta.name, appProperties: { ...meta.appProperties }, mimeType: meta.asDoc ? DOC_MIME : 'text/markdown', ...(meta.parents && { parents: meta.parents }), content: markdown };
    this.files.push(f);
    if (fault === 'uncertain-created') return { status: 'uncertain', message: 'No reply. The file may have been created.' };
    return { status: 'created', file: { id: f.id, name: f.name } };
  }
  docs() {
    return this.files.filter((f) => f.mimeType !== FOLDER_MIME);
  }
}

const LIMIT: Partial<PartLimit> = { maxBytes: 4000, maxChars: 4000, margin: 0.1 };
const words = (n: number, seed: string) => Array.from({ length: n }, (_, i) => `${seed}${i}`).join(' ');
/** A synthetic report of 6 sections, about 1 KB each: 3 parts under the test limit. */
const REPORT = ['# Synthetic report', '', ...Array.from({ length: 6 }, (_, i) => [`## Section ${i + 1}`, '', words(200, `s${i}w`), ''].join('\n'))].join('\n');
const name = (i: number, of: number) => `Synthetic report — Part ${i} of ${of}`;

async function setup(markdown = REPORT, drive: DriveApi = new SplitDrive()) {
  const repo = new MemoryResearchRepository();
  const artifact: ResearchArtifact = { id: 'a1', projectId: 'p1', kind: 'report', title: 'Synthetic report', markdown, createdAt: 1 };
  await repo.putArtifact(artifact);
  const audit: AuditEntry[] = [];
  const auth = { getToken: vi.fn(async () => 'tok') };
  let id = 0;
  const pub = new ReportPublisher({ repo, drive, auth, audit: async (e) => void audit.push(e), now: () => 1000, newId: () => `id${++id}`, partLimit: LIMIT });
  const publish = async (format: 'doc' | 'markdown' = 'doc') => {
    const p = await pub.prepare('a1');
    return pub.confirm(p.prepareId, { format, folder: 'app' });
  };
  return { repo, drive: drive as SplitDrive, audit, auth, pub, publish };
}

describe('ReportPublisher: oversize reports in linked parts (#7)', () => {
  it('previews the parts without uploading, then publishes every part and an index that link to each other', async () => {
    const t = await setup();
    const p = await t.pub.prepare('a1');
    expect(p.split).toMatchObject({ parts: 3, fileNames: { doc: [name(1, 3), name(2, 3), name(3, 3)] }, indexNames: { doc: 'Synthetic report — Index', markdown: 'Synthetic report — Index.md' } });
    expect(t.drive.uploads).toEqual([]);

    const a = await t.pub.confirm(p.prepareId, { format: 'doc', folder: 'app' });
    // Parts in order, the index last.
    expect(t.drive.uploads).toEqual([name(1, 3), name(2, 3), name(3, 3), 'Synthetic report — Index']);
    const pubn = a.publications![0]!;
    const split = pubn.split!;
    expect(pubn).toMatchObject({ state: 'published', verified: true, fileId: split.index.fileId, url: reservedFileUrl(split.index.fileId, 'doc'), fileName: 'Synthetic report — Index' });
    expect([...split.parts, split.index].map((f) => f.state)).toEqual(['verified', 'verified', 'verified', 'verified']);
    expect(split.problems).toEqual([]);

    const docs = t.drive.docs();
    const folder = t.drive.files.find((f) => f.mimeType === FOLDER_MIME)!;
    for (const [i, f] of split.parts.entries()) {
      const d = docs.find((x) => x.id === f.fileId)!;
      expect(d).toMatchObject({ name: name(i + 1, 3), mimeType: DOC_MIME, parents: [folder.id] });
      expect(d.appProperties).toMatchObject({ biaPublishKey: f.key, [PART_PROPS.series]: split.seriesKey, [PART_PROPS.part]: String(i + 1), [PART_PROPS.of]: '3' });
      expect(d.content).toContain(`[Index](${split.index.url})`);
      if (i > 0) expect(d.content).toContain(`[← Part ${i}](${split.parts[i - 1]!.url})`);
      if (i < 2) expect(d.content).toContain(`[Part ${i + 2} →](${split.parts[i + 1]!.url})`);
      expect(new TextEncoder().encode(d.content).length).toBeLessThanOrEqual(4000);
    }
    const index = docs.find((x) => x.id === split.index.fileId)!;
    split.parts.forEach((f, i) => expect(index.content).toContain(`${i + 1}. [${name(i + 1, 3)}](${f.url})`));
    // Every section is in exactly one part.
    for (let s = 1; s <= 6; s++) expect(docs.filter((d) => d.content.includes(`## Section ${s}\n`))).toHaveLength(1);

    expect(t.audit).toEqual([expect.objectContaining({ actionType: 'publish', outcome: 'success', verification: 'verified', action: expect.objectContaining({ step: 'upload', parts: 3, partsVerified: 3, attempt: 1 }) })]);
    expect(JSON.stringify(t.audit)).not.toContain('s0w1'); // no report text in the audit log
  });

  it('reports nothing as delivered when a part fails, keeps the parts already made, and Retry reuses them', async () => {
    const t = await setup();
    t.drive.faults.set(name(2, 3), 'refused');
    const a = await t.publish();
    const pubn = a.publications![0]!;
    const split = pubn.split!;
    expect(pubn.state).toBe('incomplete');
    expect(pubn.verified).toBe(false);
    expect(pubn.url).toBeUndefined();
    expect(pubn.fileId).toBeUndefined();
    expect([...split.parts, split.index].map((f) => f.state)).toEqual(['verified', 'failed', 'pending', 'pending']);
    expect(pubn.error).toMatch(/^Not delivered: .*Part 2 of 3: Google Drive error 500: quota/);
    expect(pubn.error).toContain(`1 of 4 files are already in Google Drive and kept for Retry`);
    expect(pubn.error).toContain(name(1, 3));
    // No index was written, and part 3 was not started.
    expect(t.drive.uploads).toEqual([name(1, 3), name(2, 3)]);
    // One part file was made. The audit records that it exists, not its Drive ID (#44 G1): IDs are private research history.
    expect(t.audit[0]).toMatchObject({ outcome: 'failure', action: expect.objectContaining({ partsVerified: 1, partFileIds: ['[private:drive-id]'] }) });
    expect(JSON.stringify(t.audit)).not.toContain(split.parts[0]!.fileId);
    // The failed publication is stored; nothing is deleted.
    expect((await t.repo.getArtifact('a1'))!.publications![0]!.split!.parts[0]!.state).toBe('verified');

    const r = await t.pub.retry('a1', pubn.key);
    const done = r.publications![0]!;
    expect(done.state).toBe('published');
    expect(done.split!.attempts).toBe(2);
    // Part 1 was checked in place, not uploaded again.
    expect(t.drive.uploads).toEqual([name(1, 3), name(2, 3), name(2, 3), name(3, 3), 'Synthetic report — Index']);
    for (const f of [...done.split!.parts, done.split!.index]) expect(t.drive.files.filter((x) => x.appProperties.biaPublishKey === f.key)).toHaveLength(1);
    expect(t.drive.docs()).toHaveLength(4);
    expect(t.audit[1]).toMatchObject({ outcome: 'success', action: expect.objectContaining({ step: 'retry', attempt: 2 }) });
    // Retrying a published report does nothing.
    await t.pub.retry('a1', pubn.key);
    expect(t.drive.uploads).toHaveLength(5);
  });

  it('adopts a part whose reply was lost but which Drive created, by its reserved id: no duplicate', async () => {
    const t = await setup();
    t.drive.faults.set(name(2, 3), 'uncertain-created');
    const a = await t.publish();
    expect(a.publications![0]!.state).toBe('published');
    expect(t.drive.uploads.filter((u) => u === name(2, 3))).toHaveLength(1);
    expect(t.drive.docs()).toHaveLength(4);
  });

  it('a lost reply for a part that was not created fails that part; Retry uploads it again under the same id', async () => {
    const t = await setup();
    t.drive.faults.set(name(3, 3), 'uncertain-lost');
    const a = await t.publish();
    const pubn = a.publications![0]!;
    expect(pubn.state).toBe('incomplete');
    expect(pubn.split!.parts[2]).toMatchObject({ state: 'failed', error: expect.stringContaining('Retry uploads it again with the same reserved id') });
    const reserved = pubn.split!.parts[2]!.fileId;
    const r = await t.pub.retry('a1', pubn.key);
    expect(r.publications![0]!.state).toBe('published');
    expect(t.drive.docs().find((d) => d.name === name(3, 3))!.id).toBe(reserved);
  });

  it('an unknown result that cannot be read back stays unknown; Retry checks before uploading anything', async () => {
    const t = await setup();
    t.drive.faults.set(name(1, 3), 'uncertain-created');
    t.drive.readFailures = 1;
    const a = await t.publish();
    const pubn = a.publications![0]!;
    expect(pubn.state).toBe('incomplete');
    expect(pubn.split!.parts[0]).toMatchObject({ state: 'uncertain', error: expect.stringContaining('Retry checks it before uploading anything') });
    expect(pubn.error).toContain('1 of 4 files are already in Google Drive');
    await t.pub.retry('a1', pubn.key);
    expect(t.drive.uploads.filter((u) => u === name(1, 3))).toHaveLength(1);
    expect(t.drive.docs()).toHaveLength(4);
    expect((await t.repo.getArtifact('a1'))!.publications![0]!.state).toBe('published');
  });

  it('a part that fails the part gate blocks delivery and is never adopted or deleted', async () => {
    const t = await setup();
    t.drive.tamper = (f) => (f.name === name(2, 3) ? { ...f, appProperties: { ...f.appProperties, [PART_PROPS.part]: '3' } } : f);
    const a = await t.publish();
    const pubn = a.publications![0]!;
    expect(pubn.state).toBe('incomplete');
    expect(pubn.split!.parts[1]).toMatchObject({ state: 'failed', verification: { status: 'wrong_artifact' } });
    expect(t.drive.uploads).not.toContain('Synthetic report — Index');
    // Retry looks at the existing file again: still not this part, so still not delivered; nothing re-uploaded.
    const r = await t.pub.retry('a1', pubn.key);
    expect(r.publications![0]!.state).toBe('incomplete');
    expect(t.drive.uploads.filter((u) => u === name(2, 3))).toHaveLength(1);
    expect(t.drive.docs()).toHaveLength(2);
  });

  it('reconciliation blocks delivery when Drive holds a duplicate of a part', async () => {
    const t = await setup();
    const real = t.drive.findByAppProperty.bind(t.drive);
    t.drive.findByAppProperty = async (k, v, m) => {
      const r = await real(k, v, m);
      return r.length && r[0]!.name === name(1, 3) ? [...r, { id: 'Synthetic0000Copy', name: name(1, 3) }] : r;
    };
    const a = await t.publish();
    const pubn = a.publications![0]!;
    expect(pubn.state).toBe('incomplete');
    expect(pubn.split!.problems).toEqual(['Part 1 of 3 is in Google Drive 2 times. Nothing was deleted.']);
    expect(pubn.error).toContain('Not delivered: Part 1 of 3 is in Google Drive 2 times');
    expect(pubn.url).toBeUndefined();
  });

  it('a folder failure uploads nothing and records a failed publication', async () => {
    const t = await setup();
    t.drive.createFolder = async () => ({ status: 'failed', message: 'quota', code: 'DATA_SOURCE_ERROR' });
    const a = await t.publish();
    expect(a.publications![0]).toMatchObject({ state: 'failed', error: expect.stringContaining('could not be created') });
    expect(t.drive.uploads).toEqual([]);
  });

  it('refuses Retry for a changed report or another account, and Check for split uploads; recovers after a restart', async () => {
    const t = await setup();
    t.drive.faults.set(`${name(2, 3)}.md`, 'throw');
    const a = await t.publish('markdown');
    const key = a.publications![0]!.key;
    expect(a.publications![0]!.split!.parts[1]!.error).toContain('Nothing was uploaded: sign-in expired');
    await expect(t.pub.check('a1', key)).rejects.toThrow(/use Retry/);

    t.drive.email = 'other@example.com';
    await expect(t.pub.retry('a1', key)).rejects.toThrow(/Sign in to Google as that account/);
    t.drive.email = 'me@example.com';

    const stored = (await t.repo.getArtifact('a1'))!;
    await t.repo.putArtifact({ ...stored, markdown: `${stored.markdown}\nchanged` });
    await expect(t.pub.retry('a1', key)).rejects.toThrow(/report changed/);
    await t.repo.putArtifact(stored);

    // Simulate a restart in the middle of an upload.
    const s2 = (await t.repo.getArtifact('a1'))!;
    s2.publications![0]!.state = 'sending';
    s2.publications![0]!.split!.parts[1]!.state = 'sending';
    await t.repo.putArtifact(s2);
    await t.pub.recover();
    const rec = (await t.repo.getArtifact('a1'))!.publications![0]!;
    expect(rec).toMatchObject({ state: 'uncertain', error: expect.stringContaining('Retry checks each part') });
    // An upload of unknown result blocks a new publication until it is resolved.
    await expect(t.pub.prepare('a1')).rejects.toThrow(/unknown result/);
    const r = await t.pub.retry('a1', key);
    expect(r.publications![0]!.state).toBe('published');
    expect(t.drive.docs().map((d) => d.mimeType)).toEqual(Array(4).fill('text/markdown'));
    expect(t.drive.docs().map((d) => d.name)).toContain('Synthetic report — Part 2 of 3.md');
  });

  it('refuses reports it cannot split, or a Drive that cannot reserve ids, before signing in', async () => {
    const giant = await setup(`# R\n\n${'x'.repeat(5000)}\n`);
    await expect(giant.pub.prepare('a1')).rejects.toMatchObject({ code: 'INVALID_ACTION', message: expect.stringContaining('cannot be split into parts (a single word or citation is larger than one part). Download it as Markdown instead.') });
    expect(giant.auth.getToken).not.toHaveBeenCalled();

    const plain = new SplitDrive() as DriveApi;
    delete (plain as Partial<SplitDrive>).generateIds;
    Object.defineProperty(plain, 'generateIds', { value: undefined });
    const noIds = await setup(REPORT, plain);
    await expect(noIds.pub.prepare('a1')).rejects.toThrow(/Google Drive cannot reserve file ids here/);

    const failing = new SplitDrive();
    failing.generateIds = async () => {
      throw new Error('quota');
    };
    const t = await setup(REPORT, failing);
    const p = await t.pub.prepare('a1');
    await expect(t.pub.confirm(p.prepareId, { format: 'doc', folder: 'app' })).rejects.toThrow(/did not reserve file ids for the parts \(quota\)\. Nothing was uploaded/);
    expect(failing.uploads).toEqual([]);
    expect((await t.repo.getArtifact('a1'))!.publications).toBeUndefined();
  });

  it('routes researchPublishRetry to the publisher', async () => {
    const retry = vi.fn(async () => ({ id: 'a1' }) as ResearchArtifact);
    const deps = { publisher: { prepare: vi.fn(), confirm: vi.fn(), check: vi.fn(), retry } } as unknown as ResearchDeps;
    await routeResearch({ type: 'researchPublishRetry', artifactId: 'a1', key: 'k' }, deps);
    expect(retry).toHaveBeenCalledWith('a1', 'k');
  });
});

describe('DriveClient: reserved ids (#7)', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  function client(responses: Response[]) {
    const calls: { url: string; init: RequestInit }[] = [];
    const auth = { getToken: vi.fn(async () => 'tok'), invalidate: vi.fn(async () => undefined) };
    const c = new DriveClient(auth, async (url, init) => (calls.push({ url, init }), responses.shift()!), { drive: 'https://d/drive/v3', upload: 'https://d/upload/drive/v3' }, { sleep: async () => undefined });
    return { c, calls };
  }

  it('reserves ids with a read, and validates them', async () => {
    const ids = ['Synthetic0000IdA', 'Synthetic0000IdB'];
    const { c, calls } = client([json(503, {}), json(200, { kind: 'drive#generatedIds', ids })]);
    expect(await c.generateIds(2)).toEqual(ids);
    expect(calls[1]!.url).toBe('https://d/drive/v3/files/generateIds?count=2&space=drive&type=files');
    const bad = client([json(200, { ids: ['short', 'Synthetic0000IdB'] })]);
    await expect(bad.c.generateIds(2)).rejects.toThrow(/did not reserve/);
    await expect(client([]).c.generateIds(0)).rejects.toMatchObject({ code: 'INVALID_ACTION' });
  });

  it('creates a file with a reserved id in one request', async () => {
    const { c, calls } = client([json(200, { id: 'Synthetic0000IdA', name: 'P' })]);
    await c.uploadMarkdown({ id: 'Synthetic0000IdA', name: 'P', asDoc: true, appProperties: { k: 'v' } }, 'x');
    expect(calls).toHaveLength(1);
    expect(String(calls[0]!.init.body)).toContain(`{"id":"Synthetic0000IdA","name":"P","mimeType":"${DOC_MIME}","appProperties":{"k":"v"}}`);
  });
});
