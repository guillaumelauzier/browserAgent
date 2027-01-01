import { describe, expect, it } from 'vitest';
import { loopVerificationHook } from '../../src/background/verificationComposition';
import { normalizeProfile } from '../../src/research/verification/projectProfile';
import { createVerificationHub } from '../../src/research/verification/projectScope';
import { exactLoop } from './exactHarness';
import { fixtureProject } from '../orchestrationFixtures';

type Fixture = Awaited<ReturnType<typeof exactLoop>>;
const report = 'Synthetic findings with supporting evidence. '.repeat(12);
const nexts = (h: Fixture) => h.sends.filter((m) => m.url === h.coord && m.text === 'Next');
const assignments = async (h: Fixture, wave = 1) => (await h.engine.view(h.id)).assignments.filter((a) => a.round === wave);
const complete = async (h: Fixture, wave = 1) => (await assignments(h, wave)).filter((a) => a.artifact);

async function stepSeveral(h: Fixture) {
  for (let i = 0; i < 12; i++) await h.step();
}

describe('exact mode advances only on independently checked deliveries', () => {
  it('refuses to dispatch when a submission folder leaves the authorized root after preflight', async () => {
    const h = await exactLoop();
    await h.engine.start(h.id);
    await h.until((p) => p.phase === 'requesting_next');
    const folder = h.folders[h.rp.researchers[0]!.id]!;
    const other = h.drive.folder('fixtureDetachedFolderParent');
    h.drive.move(folder, other);
    h.drive.calls.length = 0;
    const stopped = await h.until((p) => p.status === 'awaiting_user');
    expect(stopped.blockedReason).toMatch(/outside the authorized project folder/);
    expect(h.typed()).toEqual([]);
    expect(h.drive.calls).not.toContain(`listFolder:${folder}`);
    expect(h.drive.calls).not.toContain(`listFolder:${other}`);
    h.restart();
    await expect(h.engine.verifyNow(h.id)).rejects.toThrow(/outside the authorized project folder/);
    h.drive.move(folder, h.rp.drive.folderId!);
    expect((await h.engine.verifyNow(h.id)).status).toBe('awaiting_user');
    expect(h.typed()).toEqual([]);
    await h.engine.resume(h.id);
    await h.until(async () => (await complete(h)).length === 8);
  });

  it('rechecks the queued researcher’s destination before typing after a restart', async () => {
    const h = await exactLoop({ waves: 1 });
    await h.engine.start(h.id);
    // Move the next destination after the queue is persisted and the first insert starts.
    const researcher = h.rp.researchers[1]!;
    const original = h.world.insert.bind(h.world);
    h.world.insert = async (...args) => {
      const result = await original(...args);
      if (h.typed().length === 1) {
        const outside = h.drive.folder('fixtureDetachedDuringWave');
        h.drive.move(h.folders[researcher.id]!, outside);
      }
      return result;
    };
    await h.until((p) => p.status === 'awaiting_user');
    expect(h.typed().some((m) => m.url === researcher.conversationUrl)).toBe(false);
    expect(h.submitted().filter((m) => m.url === h.rp.researchers[0]!.conversationUrl)).toHaveLength(1);
    h.restart();
    h.drive.move(h.folders[researcher.id]!, h.rp.drive.folderId!);
    await h.engine.resume(h.id);
    await h.until(async () => (await complete(h)).length === 8);
    expect(h.submitted().filter((m) => m.url === researcher.conversationUrl)).toHaveLength(1);
    expect(h.submitted().filter((m) => m.url === h.rp.researchers[0]!.conversationUrl)).toHaveLength(1);
  });

  it('invalidates an already verified delivery when its whole submission folder is moved', async () => {
    const h = await exactLoop();
    await h.engine.start(h.id);
    await h.until(async (p) => p.phase === 'requesting_next' && (await complete(h)).length === 8);
    const delivery = (await complete(h))[0]!.artifact!;
    const other = h.drive.folder('fixtureUnrelatedDeliveryParent');
    h.drive.move(delivery.parents![0]!, other);
    h.drive.calls.length = 0;
    await h.until((p) => p.status === 'awaiting_user');
    expect(nexts(h)).toEqual([]);
    expect(h.drive.calls).not.toContain(`readText:${delivery.fileId}`);
  });

  it('never lists or reads a registered foreign project nested under the Exact research root', async () => {
    const h = await exactLoop({ ownFolders: false, withhold: new Set([0, 1, 2, 3, 4, 5, 6, 7]) });
    const nested = h.drive.folder('fixtureNestedForeignRoot', h.rp.drive.folderId!);
    const foreign = fixtureProject({ tag: 'nested-foreign' });
    await h.registry.save({ ...foreign, drive: { ...foreign.drive, folderId: nested } }, null);
    await h.engine.start(h.id);
    await h.until(async () => (await assignments(h)).filter((a) => a.researchDoneAt).length === 8);
    h.drive.now = h.clock.t;
    const foreignReport = h.drive.doc('Foreign report', nested, report);
    h.sheet.values.push([foreignReport, 'integrated']);
    await stepSeveral(h);
    expect(h.drive.calls).not.toContain(`listFolder:${nested}`);
    expect(h.drive.calls).not.toContain(`readText:${foreignReport}`);
    expect(await complete(h)).toEqual([]);
    expect(nexts(h)).toEqual([]);
  });

  it('holds a success claim through missing, wrong-folder, empty and partial files; accepts the complete registered document', async () => {
    const h = await exactLoop({ dispatchMode: 'prefetch', withhold: new Set([7]) });
    const last = h.rp.researchers[7]!;
    await h.engine.start(h.id);
    await h.until(async () => (await assignments(h)).filter((a) => a.researchDoneAt).length === 8);
    expect(h.convs.get(last.id)!.messages.at(-1)?.text).toMatch(/document is in Drive/);
    await stepSeveral(h);
    expect(nexts(h)).toEqual([]);

    h.drive.now = h.clock.t;
    const other = h.drive.folder('fixtureUnrelatedFolder');
    const wrong = h.drive.doc('Wrong destination', other, report);
    h.sheet.values.push([wrong, 'integrated']);
    await stepSeveral(h);
    expect(await complete(h)).toHaveLength(7);
    expect(nexts(h)).toEqual([]);

    const actual = h.drive.doc('Report in authorized folder', h.folders[last.id]!, '');
    h.sheet.values.push([actual, 'integrated']);
    await stepSeveral(h);
    expect((await assignments(h)).find((a) => a.exact?.researcherId === last.id)?.verification.lastMessage).toMatch(/0 characters/);
    expect(nexts(h)).toEqual([]);
    h.drive.edit(actual, 'Partial draft.', h.clock.t);
    await stepSeveral(h);
    expect((await assignments(h)).find((a) => a.exact?.researcherId === last.id)?.verification.lastMessage).toMatch(/14 characters/);
    expect(nexts(h)).toEqual([]);

    h.drive.edit(actual, report, h.clock.t);
    const originalUnrelated = [...h.sheet.values.find((row) => row[0] === wrong)!];
    await h.until(() => nexts(h).length === 1);
    const delivered = (await complete(h)).find((a) => a.exact?.researcherId === last.id)!;
    expect(delivered.artifact).toMatchObject({ fileId: actual, parents: [h.folders[last.id]], content: 'checked' });
    expect(h.drive.calls).toContain(`readText:${actual}`);
    expect(h.drive.calls).not.toContain(`readText:${wrong}`);
    expect(h.sheet.values).toContainEqual(originalUnrelated);
  });

  it('rejects substrings, notes, duplicate identities and partial register rows before Next', async () => {
    const h = await exactLoop({ register: false });
    await h.engine.start(h.id);
    await h.until((p) => p.status === 'awaiting_user');
    const files = (await complete(h)).map((a) => a.artifact!.fileId);
    expect(files).toHaveLength(8);
    const first = files[0]!;
    h.sheet.values = [['file_id', 'status', 'note'], ...files.slice(1).map((id) => [id, 'integrated']), [`${first}Suffix`, 'integrated', first]];
    await h.engine.resume(h.id);
    const wrong = await h.until((p) => p.status === 'awaiting_user');
    expect(wrong.blockedReason).toMatch(/missing from the Master Register file_id column/);
    expect(nexts(h)).toEqual([]);

    const link = `https://docs.google.com/document/d/${first}/edit`;
    h.sheet.values.push([link, ''], [first, 'integrated']);
    await h.engine.resume(h.id);
    expect((await h.until((p) => p.status === 'awaiting_user')).blockedReason).toMatch(/more than once/);
    expect(nexts(h)).toEqual([]);
    h.sheet.values.pop();
    await h.engine.resume(h.id);
    expect((await h.until((p) => p.status === 'awaiting_user')).blockedReason).toMatch(/no integrated status/);
    expect(nexts(h)).toEqual([]);
    h.sheet.values.at(-1)![1] = 'integrated';
    await h.engine.resume(h.id);
    await h.until(() => nexts(h).length === 1);
  });

  it('reads Drive again after the register gate and refuses stale receipt content and revoked Drive access', async () => {
    const h = await exactLoop();
    await h.engine.start(h.id);
    await h.until(async (p) => p.phase === 'requesting_next' && (await complete(h)).length === 8);
    const file = (await complete(h))[0]!.artifact!.fileId;
    const original = h.drive.nodes.get(file)!.text;
    h.drive.edit(file, report + 'A different revision.', h.clock.t);
    const stale = await h.until((p) => p.status === 'awaiting_user');
    expect(stale.blockedReason).toMatch(/changed after verification/);
    expect((await h.engine.view(h.id)).rounds.find((r) => r.seq === 1)?.exact?.register).toMatchObject({
      ok: false, problems: [expect.stringMatching(/changed after verification/)],
    });
    expect(nexts(h)).toEqual([]);

    h.drive.edit(file, original, h.clock.t);
    h.drive.failures.set(file, 'auth');
    await h.engine.resume(h.id);
    const denied = await h.until((p) => p.status === 'awaiting_user');
    expect(denied.blockedReason).toMatch(/could not be read/);
    expect(nexts(h)).toEqual([]);
    h.drive.failures.delete(file);
    await h.engine.resume(h.id);
    await h.until(() => nexts(h).length === 1);
  });

  it('preserves earlier register records and holds for revoked Sheets access', async () => {
    const h = await exactLoop({ waves: 2 });
    await h.engine.start(h.id);
    await h.until(() => nexts(h).length === 1);
    const previous = (await complete(h))[0]!.artifact!.fileId;
    const historical = h.sheet.values.find((row) => row[0] === previous)!;
    h.sheet.values = h.sheet.values.filter((row) => row !== historical);
    const missing = await h.until((p) => p.status === 'awaiting_user');
    expect(missing.blockedReason).toContain(previous);
    expect(await complete(h, 2)).toHaveLength(8);
    expect(nexts(h)).toHaveLength(1);
    h.sheet.values.push(historical);
    const repaired = structuredClone(h.sheet.values);
    h.sheet.failure = 'auth';
    await h.engine.resume(h.id);
    expect((await h.until((p) => p.status === 'awaiting_user')).blockedReason).toMatch(/Master Register could not be read/);
    expect(nexts(h)).toHaveLength(1);
    delete h.sheet.failure;
    await h.engine.resume(h.id);
    await h.until(() => nexts(h).length === 2);
    expect(h.sheet.values).toEqual(repaired);
  });

  it('holds a timed-out researcher even if a candidate file and register row exist', async () => {
    const h = await exactLoop({ dispatchMode: 'prefetch' });
    const last = h.rp.researchers[7]!;
    const p = (await h.repo.getProject(h.id))!;
    p.config.researchTimeoutMs = 10_000;
    await h.repo.putProject(p);
    h.convs.get(last.id)!.respond = () => ({ text: 'Delayed synthetic response', polls: 10_000 });
    await h.engine.start(h.id);
    await h.until(async () => (await assignments(h)).some((a) => a.exact?.researcherId === last.id && !!a.submittedAt));
    h.drive.now = h.clock.t;
    const file = h.drive.doc('Premature candidate', h.folders[last.id]!, report);
    h.sheet.values.push([file, 'integrated']);
    await h.until(async () => (await assignments(h)).some((a) => a.exact?.researcherId === last.id && a.status === 'timed_out'));
    expect(nexts(h)).toEqual([]);
    expect(h.drive.calls).not.toContain(`readText:${file}`);
  });

  it('enforces the linked profile account, folder and required document sections', async () => {
    const h = await exactLoop();
    const profile = normalizeProfile({
      projectId: h.rp.id,
      accountId: 'acct-synthetic-fixture',
      submissionFolders: h.folders,
      deliveryPolicy: { expectedSections: ['Findings', 'Sources'] },
    }, h.clock.t);
    let accountId = 'acct-synthetic-unrelated';
    h.deps.verification = loopVerificationHook({ hub: createVerificationHub({
      entries: async () => [{ project: h.rp, profile }],
      portsFor: () => ({ drive: h.drive, sheets: h.sheet }),
      currentAccountId: async () => accountId,
      now: h.clock.now,
    }) });
    delete h.deps.exactScope;
    h.restart();
    const initial = h.drive.calls.length;
    await h.engine.start(h.id);
    expect((await h.until((p) => p.status === 'awaiting_user')).blockedReason).toMatch(/Google account/);
    expect(h.drive.calls.slice(initial)).toEqual([]);
    expect(h.sheet.calls).toEqual([]);
    expect(nexts(h)).toEqual([]);

    accountId = profile.accountId!;
    await h.engine.resume(h.id);
    await h.until(async () => (await assignments(h)).every((a) => /required document sections/.test(a.verification.lastMessage ?? '')) && (await assignments(h)).length === 8);
    expect(await complete(h)).toEqual([]);
    expect(nexts(h)).toEqual([]);
    for (const [id, file] of h.drive.nodes) {
      if (file.text) h.drive.edit(id, `Findings\n${report}\nSources\nSynthetic source A.`, h.clock.t);
    }
    await h.until(() => nexts(h).length === 1);
    expect(await complete(h)).toHaveLength(8);
  });
});
