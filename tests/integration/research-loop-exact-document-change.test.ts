/**
 * Exact mode (#37): a verified document that changes before "Next" holds the
 * wave, and the owner can restore it, accept its current version or choose a
 * replacement. Every choice is checked in Drive again. Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { exactLoop } from './exactHarness';

type Fixture = Awaited<ReturnType<typeof exactLoop>>;
const report = 'Synthetic findings with supporting evidence. '.repeat(12);
const nexts = (h: Fixture) => h.sends.filter((m) => m.url === h.coord && m.text === 'Next');
const wave = async (h: Fixture, seq = 1) => (await h.engine.view(h.id)).assignments.filter((a) => a.round === seq);

/** All 8 documents verified and "Next" about to be typed; `gate`: held at the wave's own gate (empty register) or at the check before "Next". */
async function ready(gate: 'wave' | 'next') {
  const h = await exactLoop({ register: gate === 'next' });
  await h.engine.start(h.id);
  if (gate === 'next') await h.until((p) => p.phase === 'requesting_next' && p.status === 'running' && !!p.currentRoundId && nexts(h).length === 0 && h.sends.length === 8 && h.sheet.values.length > 8);
  else {
    await h.until((p) => p.status === 'awaiting_user');
    for (const a of await wave(h)) h.sheet.values.push([a.artifact!.fileId, 'integrated']);
  }
  const all = await wave(h);
  expect(all.filter((a) => a.artifact)).toHaveLength(8);
  return { h, a: all[0]!, other: all[1]!, file: all[0]!.artifact!.fileId };
}
const held = async (h: Fixture) => {
  if ((await h.engine.view(h.id)).project.status === 'awaiting_user') await h.engine.resume(h.id);
  return h.until((p) => p.status === 'awaiting_user');
};
const problem = async (h: Fixture) => (await wave(h))[0]!.exact!.documentProblem;

describe.each(['wave', 'next'] as const)('a verified document changes (%s gate)', (gate) => {
  it('an edited document: "Next" waits, the owner accepts the current version, then "Next" goes out once', async () => {
    const { h, a, file } = await ready(gate);
    h.drive.edit(file, `${report}A later revision.`, h.clock.t);
    expect((await held(h)).blockedReason).toMatch(/changed after verification/);
    expect(await problem(h)).toMatchObject({ fileId: file, changed: true });
    // Resuming alone never accepts it.
    await held(h);
    expect(nexts(h)).toEqual([]);

    await h.engine.exactResolve(a.id, { kind: 'pick', fileId: file });
    await h.until(() => nexts(h).length === 1);
    const now = (await wave(h))[0]!;
    expect(now.exact!.documentProblem).toBeUndefined();
    expect(now.exact!.deliveryFingerprint).not.toBe(a.exact!.deliveryFingerprint);
  });

  it('a trashed document: the owner chooses the replacement, which must be registered too', async () => {
    const { h, a, file } = await ready(gate);
    h.drive.trash(file);
    await held(h);
    expect(await problem(h)).toMatchObject({ fileId: file });
    expect((await problem(h))!.changed).toBeUndefined();
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: file })).rejects.toThrow(/current document/);

    h.drive.now = h.clock.t;
    const next = h.drive.doc('Replacement report', h.folders[a.exact!.researcherId!]!, report);
    await h.engine.attestPublication(a.id, `https://docs.google.com/document/d/${next}/edit`);
    const wait = await h.until((p) => p.status === 'awaiting_user');
    expect(wait.blockedReason).toContain(next);
    expect(nexts(h)).toEqual([]);
    h.sheet.values.push([next, 'integrated']);
    await h.engine.resume(h.id);
    await h.until(() => nexts(h).length === 1);
    expect((await wave(h))[0]!.artifact!.fileId).toBe(next);
  });
});

describe('what may replace a verified document', () => {
  it('refuses another assignment\'s document, a document outside its folder and one that is too short', async () => {
    const { h, a, other, file } = await ready('wave');
    h.drive.edit(file, 'Short.', h.clock.t);
    await held(h);
    h.drive.now = h.clock.t;
    const outside = h.drive.doc('Elsewhere', h.drive.folder('fixtureElsewhere'), report);
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: other.artifact!.fileId })).rejects.toThrow(/already counts/);
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: outside })).rejects.toThrow(/authorized submission folder/);
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: file })).rejects.toThrow(/fewer than/);
    expect((await wave(h))[0]!.artifact!.fileId).toBe(file);
    expect(nexts(h)).toEqual([]);
  });

  it('never opens a document that still passes, one whose read failed, or a wave already followed by "Next"', async () => {
    const { h, a, other, file } = await ready('wave');
    await expect(h.engine.exactResolve(other.id, { kind: 'pick', fileId: other.artifact!.fileId })).rejects.toThrow(/already verified/);
    h.drive.failures.set(file, 'auth');
    await held(h);
    expect(await problem(h)).toBeUndefined();
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: file })).rejects.toThrow(/already verified/);
    h.drive.failures.delete(file);

    // Restoring the verified text clears the problem without a decision.
    const text = h.drive.nodes.get(file)!.text;
    h.drive.edit(file, `${report}Changed.`, h.clock.t);
    await held(h);
    expect(await problem(h)).toBeDefined();
    h.drive.edit(file, text, h.clock.t);
    await h.engine.resume(h.id);
    await h.until(() => nexts(h).length === 1);
    expect(await problem(h)).toBeUndefined();
    await expect(h.engine.exactResolve(a.id, { kind: 'pick', fileId: file })).rejects.toThrow(/no longer open/);
  });
});
