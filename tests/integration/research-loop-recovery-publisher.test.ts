/**
 * The opt-in recovery publisher (#326) driven by the exact-mode engine: when
 * it may write (not after Stop, not while paused, not after the step lease
 * was lost) and how the owner settles a write that never landed. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import type { DriveFileMeta, DriveWriteOutcome } from '../../src/integrations/google-drive/DriveClient';
import type { DriveReadPort } from '../../src/research/orchestration/deliveryReceipt';
import type { RecoveryPorts } from '../../src/research/loop/recoveryPublisher';
import { exactLoop, LABELS } from './exactHarness';

const idOf = (i: number) => `fixture-wave01-report0${i + 1}`;
const body = (id: string, extra = '') => `BIA-DELIVERY-ID: ${id}\n# Findings\n${'Synthetic research with evidence. '.repeat(12)}${extra}`;
const promptFor = (id: string) => `BIA-DELIVERY-ID: ${id}\nBIA-RECOVERY: INLINE\nReturn the complete report in one block.`;
const reply = () => `Wave 1.\n\n${LABELS.map((l, i) => `### ${l}\n\n\`\`\`text\n${promptFor(idOf(i))}\n\`\`\`\n`).join('\n')}`;

type Upload = 'placed' | 'lost_reply' | 'refused' | 'lost_request';

async function setup(outcome: Upload = 'placed') {
  const h = await exactLoop({ waves: 1, reply });
  // Drive reports a creation time (the shared fake does not).
  const dated = (f: DriveFileMeta): DriveFileMeta => ({ ...f, createdTime: created.get(f.id) ?? f.modifiedTime });
  const created = new Map<string, string>();
  const read: DriveReadPort = {
    fileMeta: async (id) => dated(await h.drive.fileMeta(id)),
    listFolder: async (id, after) => (await h.drive.listFolder(id, after)).map(dated),
    readText: (f) => h.drive.readText(f),
  };
  h.deps.orchestration!.drive = read;
  h.rp.researchers.forEach((r, i) => {
    h.convs.get(r.id)!.respond = () => ({ text: `BIA-RECOVERY-BEGIN\n${body(idOf(i))}\nBIA-RECOVERY-END`, polls: 2 });
  });
  const uploads: string[] = [];
  const state = { outcome, beforeWrite: undefined as (() => unknown) | undefined, asked: 0 };
  let reserved = 0;
  h.deps.recovery = async (): Promise<RecoveryPorts> => {
    state.asked++;
    return {
      read,
      accountId: 'fixture-account',
      excludedFolders: new Set(),
      stillAuthorized: async () => true,
      write: {
        generateIds: async () => {
          await state.beforeWrite?.();
          return [`fixtureReserved${++reserved}`];
        },
        uploadMarkdown: async (meta, markdown): Promise<DriveWriteOutcome> => {
          uploads.push(meta.name);
          if (state.outcome === 'refused') return { status: 'failed', code: 'PERMISSION_REQUIRED', message: 'fixture: refused' };
          if (state.outcome === 'lost_request') return { status: 'uncertain', message: 'fixture: no reply' };
          h.drive.now = h.clock.t;
          h.drive.doc(meta.name, meta.parents[0]!, markdown, { id: meta.id, mimeType: 'text/markdown' });
          h.sheet.values.push([meta.id, 'integrated']);
          created.set(meta.id, new Date(h.clock.t).toISOString());
          return state.outcome === 'lost_reply' ? { status: 'uncertain', message: 'fixture: no reply' } : { status: 'created', file: await read.fileMeta(meta.id) };
        },
        moveFileWithinProject: async () => {
          throw new Error('no move expected');
        },
      },
    };
  };
  h.restart();
  const assignments = async () => (await h.engine.view(h.id)).assignments;
  /** The owner puts a document into a researcher's folder by hand. */
  const place = (i: number, extra = '') => {
    h.drive.now = h.clock.t;
    const id = h.drive.doc(idOf(i), h.folders[h.rp.researchers[i]!.id]!, body(idOf(i), extra));
    h.sheet.values.push([id, 'integrated']);
    return id;
  };
  return { ...h, get engine() { return h.engine; }, uploads, state, assignments, place };
}

describe('recovery publisher in the exact-mode loop (#326)', () => {
  it.each(['placed', 'lost_reply'] as const)('uploads each inline report once, and "Next" goes out only after all eight are verified (%s)', async (outcome) => {
    const h = await setup(outcome);
    await h.engine.initialize(h.id);
    await h.until(() => h.nextAt.length === 1);
    expect(h.uploads.toSorted()).toEqual(LABELS.map((_, i) => `${idOf(i)}.md`));
    const done = (await h.assignments()).filter((a) => a.exact);
    expect(done).toHaveLength(8);
    expect(done.every((a) => a.artifact?.fileId === a.exact!.recoveryIntent?.fileId)).toBe(true);
  });

  it('writes nothing once the owner pressed Stop, even between the reply and the upload', async () => {
    const h = await setup();
    let stop: Promise<unknown> | undefined;
    h.state.beforeWrite = () => {
      stop ??= h.engine.stop(h.id);
    };
    await h.engine.initialize(h.id);
    for (let i = 0; i < 60 && !stop; i++) await h.step();
    expect(stop).toBeDefined();
    await stop;
    expect(h.uploads).toEqual([]);
    expect((await h.engine.view(h.id)).project.status).toBe('stopped');
    expect(h.nextAt).toEqual([]);
  });

  it.each([false, true])('keeps Verify Drive read-only before authorized publication (paused=%s)', async (paused) => {
    const h = await setup();
    const recovery = h.deps.recovery!;
    delete h.deps.recovery;
    h.restart();
    await h.engine.initialize(h.id);
    await h.until(async () => (await h.assignments()).filter((a) => a.exact && a.researchDoneAt).length === 8);
    if (paused) await h.engine.pause(h.id);
    h.deps.recovery = recovery;
    h.restart();
    await h.engine.verifyNow(h.id);
    expect(h.state.asked).toBe(0);
    expect(h.uploads).toEqual([]);
    if (paused) await h.engine.resume(h.id);
    await h.until(() => h.nextAt.length === 1);
    expect(h.uploads).toHaveLength(8);
  });

  it.each(['refused', 'lost_request'] as const)('a write that never landed is not repeated; the owner places the document and confirms it (%s)', async (outcome) => {
    const h = await setup(outcome);
    await h.engine.initialize(h.id);
    await h.until(() => h.uploads.length === 8);
    for (let i = 0; i < 30; i++) await h.step();
    expect(h.uploads).toHaveLength(8);
    expect(h.nextAt).toEqual([]);

    const placed = LABELS.map((_, i) => h.place(i));
    await h.until(async () => (await h.assignments()).filter((a) => a.exact?.hold?.kind === 'attribution').length === 8);
    // Never counted by itself: the owner says it is the document, and it is still checked in Drive.
    expect(h.nextAt).toEqual([]);
    for (const a of await h.assignments()) {
      const candidate = a.exact!.hold!.candidates![0]!.id;
      expect(placed).toContain(candidate);
      await h.engine.exactResolve(a.id, { kind: 'pick', fileId: candidate });
    }
    await h.until(() => h.nextAt.length === 1);
    expect(h.uploads).toHaveLength(8);
  });

  it('another document is refused while the recovered one is still in Drive', async () => {
    const h = await setup('lost_reply');
    let first = true;
    h.state.beforeWrite = () => {
      // The upload lands but cannot be read back yet.
      if (first) h.drive.failures.set('text:fixtureReserved1', '404');
      first = false;
    };
    await h.engine.initialize(h.id);
    await h.until(() => h.uploads.length === 8);
    const a = (await h.assignments()).find((x) => x.exact?.recoveryIntent?.fileId === 'fixtureReserved1')!;
    const i = h.rp.researchers.findIndex((r) => r.id === a.exact!.researcherId);
    const other = h.place(i, 'Another version.');
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: other })).rejects.toThrow(/recovery/);
    expect(h.nextAt).toEqual([]);
  });

  it('the owner can accept a later edit of a recovered document (#305)', async () => {
    const h = await setup();
    let edited: string | undefined;
    await h.engine.initialize(h.id);
    await h.until(async () => {
      const a = (await h.assignments()).find((x) => x.artifact && x.exact?.recoveryIntent);
      if (a && !edited) {
        edited = a.artifact!.fileId;
        const i = h.rp.researchers.findIndex((r) => r.id === a.exact!.researcherId);
        h.drive.edit(edited, body(idOf(i), 'Edited by the owner.'), h.clock.t);
      }
      return (await h.assignments()).some((x) => x.exact?.documentProblem);
    });
    const a = (await h.assignments()).find((x) => x.exact?.documentProblem)!;
    await h.engine.exactResolve(a.id, { kind: 'pick', fileId: a.artifact!.fileId });
    await h.until(() => h.nextAt.length === 1);
    expect(h.uploads).toHaveLength(8);
  });
});
