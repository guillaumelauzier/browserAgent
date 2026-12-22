/**
 * Provider confirmation policy in the research loop (Milestone 03, #33).
 *
 * Default `ask`: every Perplexity confirmation holds for the owner with the
 * parsed operation. Opt-in `auto_exact`: an exact match with the approved
 * assignment is answered once through the dispatch ledger; a mismatch, a
 * text-only request or a REPEATED confirmation (certification item I88) holds
 * and is never answered twice. Synthetic pages, Drive and conversations only.
 */
import { describe, expect, it } from 'vitest';
import { setConfirmationPolicy } from '../../src/research/loop/confirmationAnswer';
import { LimitedChatDriver } from '../../src/research/loop/chatActionLimiter';
import { ResearchLoopEngine } from '../../src/research/loop/ResearchLoopEngine';
import type { LoopAssignment } from '../../src/research/loop/types';
import { FOLDER, PPLX, isNext } from './loopFakes';
import { setup, until } from './loopHarness';

const confirms = (s: ReturnType<typeof setup>) => s.world.calls.filter((c) => c.op === 'confirm').length;
const inserts = (s: ReturnType<typeof setup>) => s.world.calls.filter((c) => c.op === 'insert' && c.url === PPLX).length;
const ledger = async (s: ReturnType<typeof setup>, id: string) => (await s.engine.view(id)).turns.filter((t) => t.session === 'perplexity').flatMap((t) => t.confirmations ?? []);
const nexts = (s: ReturnType<typeof setup>) => s.world.userTexts('https://chatgpt.com/g/g-p-proj123456/c/coord-0000-1111').filter(isNext).length;

async function researching(policy?: { mode: 'ask' | 'auto_exact'; folderName?: string }) {
  const s = setup({ userUrls: true, slow: { perplexity: 4 } });
  const p0 = await s.create();
  if (policy) await setConfirmationPolicy(s.engine, { id: p0.id, ...policy, expectedMode: 'ask' }, s.clock.now);
  await s.engine.initialize(p0.id);
  await until(s, p0.id, () => s.world.submissions(PPLX).length === 1);
  const a = (await s.engine.view(p0.id)).assignments.find((x) => x.agent === 'perplexity')!;
  return { s, id: p0.id, a };
}

/** The request a Perplexity page would show for this assignment (synthetic wording). */
const exactRequest = (a: LoopAssignment) => ({
  text: `Shall I create the Google Doc "${a.expectedFile}" in the folder https://drive.google.com/drive/folders/${a.driveFolderId} for research ID: ${a.researchId}?`,
  options: ['Yes', 'No'],
  via: 'buttons' as const,
});

describe('provider confirmation policy (Milestone 03, #33)', () => {
  it('default ask: an exact match still holds, with the parsed operation shown; nothing is pressed', async () => {
    const { s, id, a } = await researching();
    s.world.conv(PPLX).signals = { confirmation: exactRequest(a) };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Parsed operation: create a Google Doc named/);
    expect(held.attentionHold?.sessions[0]).toMatchObject({ kind: 'provider_confirmation', review: { mode: 'ask' } });
    expect(confirms(s)).toBe(0);
    expect(await ledger(s, id)).toEqual([]);
  });

  it('auto_exact: an exact match is answered once (ledger first), then the reply is read and the wave goes on', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    expect(a.driveFolderId).toBe(FOLDER);
    s.world.conv(PPLX).signals = { confirmation: exactRequest(a) };
    await until(s, id, () => nexts(s) === 2);
    expect(confirms(s)).toBe(1);
    expect(await ledger(s, id)).toEqual([expect.objectContaining({ outcome: 'answered', option: 'Yes' })]);
    expect(inserts(s)).toBe(1);
    const events = (await s.engine.view(id)).events.map((e) => e.message);
    expect(events.some((m) => /answered the provider's confirmation with "Yes" once/.test(m))).toBe(true);
  });

  it('auto_exact answers through the driver the extension uses (LimitedChatDriver), once', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    const chat = new LimitedChatDriver(s.world, { actions: () => 1, inspections: () => 1, now: s.clock.now });
    const engine = new ResearchLoopEngine({ repo: s.repo, chat, verifier: s.drive.verifier(), now: s.clock.now, timing: { replyQuietMs: 1_000, verifyIntervalMs: 5_000, verifyMaxIntervalMs: 20_000 } });
    s.world.conv(PPLX).signals = { confirmation: exactRequest(a) };
    for (let i = 0; i < 40 && nexts(s) < 2; i++) {
      s.clock.tick(3_000);
      await engine.tick();
    }
    expect(nexts(s)).toBe(2);
    expect(confirms(s)).toBe(1);
    expect(await ledger(s, id)).toEqual([expect.objectContaining({ outcome: 'answered', option: 'Yes' })]);
  });

  it('I88 repeated confirmation: the same request shown again is never answered a second time', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    s.world.conv(PPLX).confirmOutcome = 'again';
    s.world.conv(PPLX).signals = { confirmation: exactRequest(a) };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.status).toBe('awaiting_user');
    expect(held.blockedReason).toMatch(/Repeated confirmation: this operation was already answered once/);
    expect(confirms(s)).toBe(1);
    // Resuming while it is still shown never answers it either.
    await s.engine.resume(id);
    await s.run(id, 5);
    expect(confirms(s)).toBe(1);
    expect(await ledger(s, id)).toHaveLength(1);
  });

  it('auto_exact: a mismatching folder holds with the difference shown; nothing is pressed', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    s.world.conv(PPLX).signals = { confirmation: { ...exactRequest(a), text: exactRequest(a).text.replace(a.driveFolderId, '1AnotherFolderZzYyXx') } };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.blockedReason).toMatch(/Not answered automatically: .*not the authorized project folder/);
    expect(confirms(s)).toBe(0);
  });

  it('auto_exact: a plain-text request is never answered (no "yes" is typed)', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    s.world.conv(PPLX).signals = { confirmation: { ...exactRequest(a), via: 'text' } };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.blockedReason).toMatch(/never types "yes"/);
    expect(confirms(s)).toBe(0);
    expect(inserts(s)).toBe(1);
  });

  it('auto_exact: an unclear press is recorded and held; it is never pressed again', async () => {
    const { s, id, a } = await researching({ mode: 'auto_exact' });
    s.world.conv(PPLX).confirmOutcome = 'unclear';
    s.world.conv(PPLX).signals = { confirmation: exactRequest(a) };
    const held = await until(s, id, (x) => x.status !== 'running');
    expect(held.blockedReason).toMatch(/pressed but the page did not confirm it/);
    await s.engine.resume(id);
    await s.run(id, 5);
    expect(confirms(s)).toBe(1);
    expect((await ledger(s, id))[0]?.outcome).toBe('unclear');
  });

  it('the policy is changed by compare-and-set on the mode the owner saw', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await expect(setConfirmationPolicy(s.engine, { id: p0.id, mode: 'ask', expectedMode: 'auto_exact' })).rejects.toThrow(/Refresh before changing it/);
    const on = await setConfirmationPolicy(s.engine, { id: p0.id, mode: 'auto_exact', folderName: 'Synthetic', expectedMode: 'ask' });
    expect(on.providerConfirmations).toMatchObject({ mode: 'auto_exact', folderName: 'Synthetic' });
    await expect(setConfirmationPolicy(s.engine, { id: p0.id, mode: 'yes_always', expectedMode: 'auto_exact' })).rejects.toThrow(/must be/);
    const off = await setConfirmationPolicy(s.engine, { id: p0.id, mode: 'ask', expectedMode: 'auto_exact' });
    expect(off.providerConfirmations).toBeUndefined();
  });
});
