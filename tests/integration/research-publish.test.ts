import { describe, expect, it, vi } from 'vitest';
import { DOC_MIME, DriveClient, FOLDER_MIME, MAX_UPLOAD_BYTES, type DriveFileRef, type DriveWriteOutcome } from '../../src/integrations/google-drive/DriveClient';
import { SCOPES } from '../../src/integrations/google-sheets/GoogleAuth';
import { MemoryResearchRepository } from '../../src/research/ResearchRepository';
import { APP_FOLDER_NAME, driveFileName, driveFileUrl, ReportPublisher, type DriveApi } from '../../src/research/ReportPublisher';
import type { ResearchArtifact } from '../../src/research/types';
import type { AuditEntry } from '../../src/shared/types/messages';

/* ------------------------------ DriveClient ------------------------------ */

type Call = { url: string; init: RequestInit };
function client(responses: (Response | Error | 'hang')[], opts: { timeoutMs?: number } = {}) {
  const calls: Call[] = [];
  const auth = { getToken: vi.fn(async () => 'tok'), invalidate: vi.fn(async () => undefined) };
  const fetchFn = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r === 'hang') return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    if (r instanceof Error) throw r;
    return r;
  };
  const c = new DriveClient(auth, fetchFn, { drive: 'https://d/drive/v3', upload: 'https://d/upload/drive/v3' }, { sleep: async () => undefined, timeoutMs: opts.timeoutMs ?? 1000 });
  return { c, calls, auth };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('DriveClient', () => {
  it('uploads Markdown in one multipart request with the drive.file scope', async () => {
    const { c, calls, auth } = client([json(200, { id: 'f1', name: 'R.md', webViewLink: 'https://drive.google.com/file/d/f1/view' })]);
    const out = await c.uploadMarkdown({ name: 'R.md', parents: ['fold'], asDoc: false, appProperties: { biaPublishKey: 'k1' } }, '# R\n\nbody');
    expect(out).toEqual({ status: 'created', file: { id: 'f1', name: 'R.md', webViewLink: 'https://drive.google.com/file/d/f1/view' } });
    expect(auth.getToken).toHaveBeenCalledWith([SCOPES.driveFile], false);
    expect(calls[0]!.url).toBe('https://d/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,webViewLink');
    const ct = (calls[0]!.init.headers as Record<string, string>)['content-type']!;
    const boundary = /boundary=(\S+)/.exec(ct)![1]!;
    const body = String(calls[0]!.init.body);
    expect(body.startsWith(`--${boundary}\r\n`)).toBe(true);
    expect(body).toContain('{"name":"R.md","parents":["fold"],"mimeType":"text/markdown","appProperties":{"biaPublishKey":"k1"}}');
    expect(body).toContain('content-type: text/markdown; charset=UTF-8\r\n\r\n# R\n\nbody\r\n');
    expect(body.endsWith(`--${boundary}--`)).toBe(true);
  });

  it('asks Google to convert to a Doc only when asked', async () => {
    const { c, calls } = client([json(200, { id: 'f2', name: 'R' })]);
    await c.uploadMarkdown({ name: 'R', asDoc: true, appProperties: {} }, 'x');
    expect(String(calls[0]!.init.body)).toContain(`"mimeType":"${DOC_MIME}"`);
  });

  it('never repeats a write: 503, timeouts and network errors are uncertain', async () => {
    for (const r of [json(503, {}), new Error('reset'), 'hang' as const, json(200, { name: 'no id' })]) {
      const { c, calls } = client([r, json(200, { id: 'dup' })], { timeoutMs: 20 });
      const out = await c.uploadMarkdown({ name: 'R.md', asDoc: false, appProperties: {} }, 'x');
      expect(out.status).toBe('uncertain');
      expect(calls).toHaveLength(1);
    }
  });

  it('reports refused writes as failed, and renews the token once on 401', async () => {
    const { c, calls, auth } = client([json(401, {}), json(403, { error: { message: 'insufficient scope' } })]);
    const out = await c.createFolder('F', { a: 'b' });
    expect(out).toMatchObject({ status: 'failed', message: expect.stringContaining('insufficient scope') });
    expect(auth.invalidate).toHaveBeenCalledWith('tok');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]!.init.body))).toEqual({ name: 'F', mimeType: FOLDER_MIME, appProperties: { a: 'b' } });
  });

  it('retries reads, reads the account and escapes searches', async () => {
    const { c, calls } = client([
      json(503, {}),
      json(200, { user: { emailAddress: 'a@example.com', displayName: 'A' }, importFormats: { 'text/markdown': [DOC_MIME] } }),
      json(200, { files: [{ id: 'x', name: 'n' }] }),
    ]);
    expect(await c.account()).toEqual({ email: 'a@example.com', name: 'A', canConvertMarkdown: true });
    expect(await c.findByAppProperty('k', "it's", FOLDER_MIME)).toEqual([{ id: 'x', name: 'n' }]);
    const q = new URL(calls[2]!.url).searchParams.get('q');
    expect(q).toBe(`appProperties has { key='k' and value='it\\'s' } and trashed=false and mimeType='${FOLDER_MIME}'`);
  });

  it('refuses to go on without the account email', async () => {
    const { c } = client([json(200, { user: {} })]);
    await expect(c.account()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });
});

/* ----------------------------- ReportPublisher ----------------------------- */

class FakeDrive implements DriveApi {
  email = 'me@example.com';
  canConvert = true;
  files: (DriveFileRef & { appProperties: Record<string, string>; mimeType: string; parents?: string[]; content?: string })[] = [];
  uploads = 0;
  next: 'ok' | 'uncertain-created' | 'uncertain-lost' | 'refused' = 'ok';
  folderFails = false;
  async account() {
    return { email: this.email, name: 'Me', canConvertMarkdown: this.canConvert };
  }
  async findByAppProperty(key: string, value: string, mimeType?: string) {
    return this.files.filter((f) => f.appProperties[key] === value && (!mimeType || f.mimeType === mimeType)).map(({ id, name }) => ({ id, name }));
  }
  async getFile(id: string) {
    const f = this.files.find((x) => x.id === id);
    if (!f) throw new Error('404');
    return { id: f.id, name: f.name, webViewLink: `https://docs.google.com/x/${id}` };
  }
  async createFolder(name: string, appProperties: Record<string, string>): Promise<DriveWriteOutcome> {
    if (this.folderFails) return { status: 'failed', message: 'quota', code: 'DATA_SOURCE_ERROR' };
    const f = { id: `folder${this.files.length}`, name, appProperties, mimeType: FOLDER_MIME };
    this.files.push(f);
    return { status: 'created', file: { id: f.id, name } };
  }
  async uploadMarkdown(meta: { name: string; parents?: string[]; asDoc: boolean; appProperties: Record<string, string> }, markdown: string): Promise<DriveWriteOutcome> {
    this.uploads++;
    if (this.next === 'refused') return { status: 'failed', message: 'Google Drive denied access: no', code: 'DATA_SOURCE_ERROR' };
    if (this.next === 'uncertain-lost') return { status: 'uncertain', message: 'No reply. The file may have been created.' };
    const f = { id: `file${this.files.length}`, name: meta.name, appProperties: meta.appProperties, mimeType: meta.asDoc ? DOC_MIME : 'text/markdown', ...(meta.parents && { parents: meta.parents }), content: markdown };
    this.files.push(f);
    if (this.next === 'uncertain-created') return { status: 'uncertain', message: 'No reply. The file may have been created.' };
    return { status: 'created', file: { id: f.id, name: f.name, webViewLink: 'https://evil.example/phish' } };
  }
}

async function setup(markdown = '# Report\n\nBody') {
  const repo = new MemoryResearchRepository();
  const artifact: ResearchArtifact = { id: 'a1', projectId: 'p1', kind: 'report', title: 'Solar / storage', markdown, createdAt: 1 };
  await repo.putArtifact(artifact);
  const drive = new FakeDrive();
  const audit: AuditEntry[] = [];
  const auth = { getToken: vi.fn(async () => 'tok') };
  let t = 1000;
  let id = 0;
  const changes: string[] = [];
  const pub = new ReportPublisher({ repo, drive, auth, audit: async (e) => void audit.push(e), now: () => t, newId: () => `id${++id}`, onChange: (a) => changes.push(a.id) });
  return { repo, drive, audit, auth, pub, changes, tick: (ms: number) => (t += ms) };
}

describe('ReportPublisher', () => {
  it('previews without uploading, then publishes once after confirmation, verified and audited', async () => {
    const t = await setup();
    const p = await t.pub.prepare('a1');
    expect(t.auth.getToken).toHaveBeenCalledWith([SCOPES.driveFile], true);
    expect(p).toMatchObject({
      account: { email: 'me@example.com', name: 'Me' },
      fileNames: { markdown: 'Solar storage.md', doc: 'Solar storage' },
      folders: { root: 'My Drive', app: `My Drive › ${APP_FOLDER_NAME}` },
      canConvertMarkdown: true,
      bytes: 14,
      publishedBefore: 0,
    });
    expect(t.drive.uploads).toBe(0);

    const a = await t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'app' });
    expect(t.drive.uploads).toBe(1);
    const folder = t.drive.files.find((f) => f.mimeType === FOLDER_MIME)!;
    const file = t.drive.files.find((f) => f.mimeType === 'text/markdown')!;
    expect(folder.name).toBe(APP_FOLDER_NAME);
    expect(file).toMatchObject({ name: 'Solar storage.md', parents: [folder.id], content: '# Report\n\nBody' });
    expect(a.publications).toEqual([
      expect.objectContaining({ state: 'published', account: 'me@example.com', fileId: file.id, url: `https://docs.google.com/x/${file.id}`, verified: true, folder: 'app', format: 'markdown' }),
    ]);
    expect(file.appProperties.biaPublishKey).toBe(a.publications![0]!.key);
    expect(t.audit).toEqual([
      expect.objectContaining({ actionType: 'publish', initiator: 'user', risk: 'sensitive', outcome: 'success', verification: 'verified', targetSummary: `Google Drive (me@example.com) → My Drive › ${APP_FOLDER_NAME} › Solar storage.md` }),
    ]);
    expect(JSON.stringify(t.audit)).not.toContain('Body'); // the report itself is not in the audit log
    expect(t.changes.length).toBeGreaterThanOrEqual(2); // write-ahead, then result

    // The confirmation is single use; publishing again is a new, counted copy in the same folder.
    await expect(t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'app' })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const p2 = await t.pub.prepare('a1');
    expect(p2.publishedBefore).toBe(1);
    await t.pub.confirm(p2.prepareId, { format: 'doc', folder: 'app' });
    expect(t.drive.files.filter((f) => f.mimeType === FOLDER_MIME)).toHaveLength(1);
    expect(t.drive.files.filter((f) => f.mimeType === DOC_MIME)).toHaveLength(1);
  });

  it('only links to Google pages', () => {
    expect(driveFileUrl({ id: 'f', name: 'n', webViewLink: 'https://evil.example/phish' })).toBe('https://drive.google.com/file/d/f/view');
    expect(driveFileUrl({ id: 'f', name: 'n', webViewLink: 'https://docs.google.com/document/d/f/edit' })).toBe('https://docs.google.com/document/d/f/edit');
    expect(driveFileName('a\u0000b\\c', 'markdown')).toBe('a b c.md');
    expect(driveFileName('   ', 'doc')).toBe('Research report');
  });

  it('refuses expired confirmations, changed reports and a switched account, uploading nothing', async () => {
    const t = await setup();
    const p1 = await t.pub.prepare('a1');
    t.tick(11 * 60_000);
    await expect(t.pub.confirm(p1.prepareId, { format: 'markdown', folder: 'root' })).rejects.toThrow(/expired/);

    const p2 = await t.pub.prepare('a1');
    const a = (await t.repo.getArtifact('a1'))!;
    await t.repo.putArtifact({ ...a, markdown: `${a.markdown}\nchanged` });
    await expect(t.pub.confirm(p2.prepareId, { format: 'markdown', folder: 'root' })).rejects.toThrow(/changed after you reviewed/);

    const p3 = await t.pub.prepare('a1');
    t.drive.email = 'other@example.com';
    await expect(t.pub.confirm(p3.prepareId, { format: 'markdown', folder: 'root' })).rejects.toThrow(/now signed in to Google as other@example.com/);

    const p4 = await t.pub.prepare('a1');
    t.drive.canConvert = false;
    await expect(t.pub.confirm(p4.prepareId, { format: 'doc', folder: 'root' })).rejects.toThrow(/Publish the Markdown file instead/);

    expect(t.drive.uploads).toBe(0);
    expect((await t.repo.getArtifact('a1'))!.publications).toBeUndefined();
  });

  it('refuses a report over 5 MB before signing in', async () => {
    const t = await setup('x'.repeat(MAX_UPLOAD_BYTES + 1));
    await expect(t.pub.prepare('a1')).rejects.toThrow(/limited to 5 MB/);
    expect(t.auth.getToken).not.toHaveBeenCalled();
  });

  it('holds an unclear upload until a check finds the file', async () => {
    const t = await setup();
    t.drive.next = 'uncertain-created';
    const p = await t.pub.prepare('a1');
    let a = await t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'root' });
    const pub = a.publications![0]!;
    expect(pub).toMatchObject({ state: 'uncertain', error: expect.stringContaining('may have been created') });
    expect(t.audit[0]).toMatchObject({ outcome: 'failure', errorCode: 'UNCERTAIN' });

    // No new upload while the result is unknown.
    await expect(t.pub.prepare('a1')).rejects.toThrow(/Check Google Drive for it first/);

    // Checking with another account is refused.
    t.drive.email = 'other@example.com';
    await expect(t.pub.check('a1', pub.key)).rejects.toThrow(/Sign in to Google as that account/);
    t.drive.email = 'me@example.com';

    a = await t.pub.check('a1', pub.key);
    expect(a.publications![0]).toMatchObject({ state: 'published', verified: true, url: expect.stringMatching(/^https:\/\/drive\.google\.com\//) });
    expect(t.drive.uploads).toBe(1);
    expect(t.audit[1]).toMatchObject({ outcome: 'success', action: expect.objectContaining({ step: 'check' }) });
  });

  it('marks a lost upload not published after a check, and allows publishing again', async () => {
    const t = await setup();
    t.drive.next = 'uncertain-lost';
    const p = await t.pub.prepare('a1');
    const a = await t.pub.confirm(p.prepareId, { format: 'markdown', folder: 'root' });
    const checked = await t.pub.check('a1', a.publications![0]!.key);
    expect(checked.publications![0]).toMatchObject({ state: 'failed', error: expect.stringContaining('did not happen') });
    t.drive.next = 'ok';
    const p2 = await t.pub.prepare('a1');
    expect((await t.pub.confirm(p2.prepareId, { format: 'markdown', folder: 'root' })).publications!.map((x) => x.state)).toEqual(['failed', 'published']);
  });

  it('records refusals and folder failures without uploading the file', async () => {
    const t = await setup();
    t.drive.next = 'refused';
    let a = await t.pub.confirm((await t.pub.prepare('a1')).prepareId, { format: 'markdown', folder: 'root' });
    expect(a.publications![0]).toMatchObject({ state: 'failed', error: expect.stringContaining('denied') });

    t.drive.next = 'ok';
    t.drive.folderFails = true;
    a = await t.pub.confirm((await t.pub.prepare('a1')).prepareId, { format: 'markdown', folder: 'app' });
    expect(a.publications![1]).toMatchObject({ state: 'failed', error: expect.stringContaining('Nothing was uploaded') });
    expect(t.drive.uploads).toBe(1);
  });

  it('turns an upload interrupted by a restart into an unknown result', async () => {
    const t = await setup();
    const a = (await t.repo.getArtifact('a1'))!;
    await t.repo.putArtifact({ ...a, publications: [{ target: 'drive', key: 'k', state: 'sending', account: 'me@example.com', fileName: 'R.md', folder: 'root', format: 'markdown', bytes: 1, startedAt: 1 }] });
    await t.pub.recover();
    expect((await t.repo.getArtifact('a1'))!.publications![0]).toMatchObject({ state: 'uncertain', error: expect.stringContaining('restarted') });
  });
});
