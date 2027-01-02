import { beforeEach, describe, expect, it } from 'vitest';
import { AgentError } from '../../src/shared/types/results';
import { DrivePublicationVerifier } from '../../src/research/loop/DriveVerifier';
import { setup, until } from './loopHarness';
import { pool } from './poolHarness';

const DOC_A = 'The widget market was worth $4.2 billion in 2025 ([report](https://example.com/a)).';
const DOC_B = 'The widget market was worth $6.1 billion in 2025 ([study](https://example.org/b)).';

describe('evidence check of a wave', () => {
  let s: ReturnType<typeof setup>;
  let id: string;
  let reads: string[];
  let markdown: (fileId: string) => string;
  beforeEach(async () => {
    reads = [];
    markdown = (f) => s.drive.texts.get(f) ?? '';
    const port = () => s.drive.verifier().readPort();
    const fileMeta = (f: string) => port().fileMeta(f);
    const verifier = new DrivePublicationVerifier(
      { fileMeta, listFolder: (f: string, after?: Date) => port().listFolder(f, after) },
      {
        fileMeta,
        readMarkdown: async (f) => {
          reads.push(f.id);
          return markdown(f.id);
        },
        readText: async (f) => s.drive.texts.get(f.id)!.replace(/\]\(https?:[^)]*\)/g, ']'),
      },
    );
    s = setup({ userUrls: true, autoContinue: false, deps: { verifier } });
    id = (await s.create()).id;
  });
  const wave = async () => {
    await s.engine.initialize(id);
    await until(s, id, (p) => p.status === 'awaiting_user' || p.status === 'paused' || p.phase === 'ready');
    await s.engine.start(id);
    await until(s, id, async () => (await s.engine.view(id)).assignments.filter((a) => a.artifact).length === 2);
  };
  const write = (texts: string[]) => s.drive.files.forEach((f, i) => s.drive.texts.set(f.id, texts[i]!));

  it('finds a contradiction between two documents, changes nothing and sends nothing', async () => {
    await wave();
    write([DOC_A, DOC_B]);
    const before = JSON.stringify(await s.repo.detail(id));
    const sent = s.world.submissions().length;
    const r = await s.engine.reviewWave(id);
    expect(r.documents).toMatchObject([{ researcher: 'Perplexity', state: 'read' }, { researcher: 'Gemini', state: 'read' }]);
    expect(r.counts.join(' ')).toContain('1 possible conflict');
    expect(r.openPoints[0]).toContain('Perplexity: "The widget market was worth $4.2 billion in 2025');
    expect(r.questions[0]).toContain('primary sources');
    expect(reads).toHaveLength(2);
    expect(JSON.stringify(await s.repo.detail(id))).toBe(before);
    expect(sent).toBeGreaterThan(0);
    expect(s.world.submissions()).toHaveLength(sent);
    expect(JSON.stringify(r)).not.toContain(s.drive.files[0]!.id);
  });

  it('reads the plain text when the Markdown export is refused', async () => {
    await wave();
    write([DOC_A, DOC_B]);
    markdown = () => {
      throw new AgentError('DATA_SOURCE_ERROR', 'Google Drive returned an error.', false, { status: 400 });
    };
    const r = await s.engine.reviewWave(id);
    expect(r.documents.every((d) => d.state === 'read')).toBe(true);
    expect(r.openPoints.join(' ')).toContain('no readable source address');
  });

  it('does not read a document that was moved or deleted after it was verified', async () => {
    await wave();
    write([DOC_A, DOC_B]);
    s.drive.files[0]!.parents = ['someOtherFolder0001'];
    s.drive.files[1]!.trashed = true;
    const r = await s.engine.reviewWave(id);
    expect(reads).toEqual([]);
    expect(r.documents.map((d) => d.note)).toEqual(['The document was moved after it was verified.', 'The document is in the trash.']);
    expect(r.counts).toEqual([]);
  });

  it('ignores embedded pictures and the escapes of the export', async () => {
    await wave();
    write([`${DOC_A.replace('$4.2', '\\$4.2')}\n\n[image1]: <data:image/png;base64,${'A'.repeat(600_000)}>`, DOC_B]);
    const r = await s.engine.reviewWave(id);
    expect(r.truncated).toBe(false);
    expect(r.counts.join(' ')).toContain('1 possible conflict');
  });

  it('says when there is nothing to compare', async () => {
    await expect(s.engine.reviewWave(id)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await expect(s.engine.reviewWave('missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('evidence check of a linked pool wave (4 Perplexity + 4 Gemini)', () => {
  it('reads the eight documents once each and names each researcher from the pool', async () => {
    const s = await pool({ perplexity: 4, gemini: 4, tag: 'ev1' });
    await s.engine.linkRegistry(s.id, s.rp.id);
    await s.engine.start(s.id);
    await s.until((x) => x.phase === 'ready', 600);
    const before = JSON.stringify(await s.engine.view(s.id).then((v) => [v.project, v.rounds, v.assignments]));
    const r = await s.engine.reviewWave(s.id);
    expect(r.documents.map((d) => d.researcher).sort()).toEqual(s.rp.researchers.map((x) => x.label).sort());
    expect(new Set(r.documents.map((d) => d.name)).size).toBe(8);
    expect(r.documents.every((d) => d.state === 'read')).toBe(true);
    expect(JSON.stringify(await s.engine.view(s.id).then((v) => [v.project, v.rounds, v.assignments]))).toBe(before);
    expect(s.nexts).toHaveLength(1);
  });
});
