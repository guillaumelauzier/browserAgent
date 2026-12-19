import { describe, expect, it } from 'vitest';
import { capability } from '../../src/research/loop/capabilities';
import { setup, until } from './loopHarness';
import { COORD, GEM } from './loopFakes';

describe('capability checks and remediation (#41)', () => {
  it('a verified Drive document marks the agent able to publish', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter((t) => t === 'Next').length === 2);
    const p = (await s.repo.getProject(p0.id))!;
    expect(capability(p, 'perplexity', 'drive_publish')).toMatchObject({ state: 'available', evidence: expect.stringMatching(/verified in Drive/) });
    expect(capability(p, 'gemini', 'drive_publish').state).toBe('available');
    expect(capability(p, 'gemini', 'session_access').state).toBe('available');
    expect(capability(p, 'gemini', 'ui').state).toBe('available');
  });

  it('an agent that reports it could not publish blocks further research to it until the owner acts', async () => {
    const s = setup({ userUrls: true });
    s.world.conv(GEM).respond = () => ({ text: `Could not publish.\n\`\`\`json\n${JSON.stringify({ type: 'publication_report', research_id: 'DFS-001', agent: 'gemini', status: 'failed' })}\n\`\`\``, polls: 1 });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'failed'));
    const p = (await s.repo.getProject(p0.id))!;
    expect(capability(p, 'gemini', 'drive_publish')).toMatchObject({ state: 'blocked', evidence: expect.stringMatching(/could not publish/) });
    // Nothing was uploaded by the extension, and the prompt was not repeated.
    expect(s.drive.files.filter((f) => /Gemini/.test(f.name))).toHaveLength(0);
    expect(s.world.userTexts(GEM)).toHaveLength(1);
  });

  it('a blocked Drive capability holds a new research prompt; resuming re-checks it', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    // Evidence from earlier work: Gemini could not publish.
    const p = (await s.repo.getProject(p0.id))!;
    p.capabilities = { gemini: { drive_publish: { state: 'blocked', evidence: 'The agent reported that it could not publish to Drive.', at: 1 } } };
    await s.repo.putProject(p);
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'perplexity' && a.status === 'completed'));
    let v = await s.engine.view(p0.id);
    const gem = v.assignments.find((a) => a.agent === 'gemini')!;
    expect(gem.status).toBe('manual_intervention');
    expect(gem.error).toMatch(/cannot publish to Google Drive/);
    expect(s.world.userTexts(GEM)).toHaveLength(0);
    expect(s.world.userTexts(COORD).filter((t) => t === 'Next')).toHaveLength(1);
    await s.engine.pause(p0.id);
    await s.engine.resume(p0.id);
    await until(s, p0.id, () => s.world.userTexts(COORD).filter((t) => t === 'Next').length === 2);
    v = await s.engine.view(p0.id);
    expect(s.world.userTexts(GEM).length).toBeGreaterThanOrEqual(1);
    expect(capability(v.project, 'gemini', 'drive_publish').state).toBe('available');
  });

  it('a usage-limit notice is recorded with a cooldown and nothing is sent', async () => {
    const s = setup({ userUrls: true });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    // The notice appears after the session check, before Gemini's prompt is typed.
    await until(s, p0.id, (x) => x.phase === 'requesting_next');
    s.world.conv(GEM).blocker = { kind: 'rate_limit', message: 'You have reached your limit. Try again later.' };
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'manual_intervention'));
    const p = (await s.repo.getProject(p0.id))!;
    expect(capability(p, 'gemini', 'quota')).toMatchObject({ state: 'blocked', until: expect.any(Number) });
    expect(capability(p, 'gemini', 'quota').until!).toBeGreaterThan(s.clock.now());
    expect(s.world.userTexts(GEM)).toHaveLength(0);
  });

  it('publication follow-ups are short, keep the assignment, and stop after the limit', async () => {
    const s = setup({ userUrls: true, behaviour: { gemini: 'claim-only' } });
    const p0 = await s.create();
    await s.engine.initialize(p0.id);
    await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.some((a) => a.agent === 'gemini' && a.status === 'waiting_for_publication'));
    s.clock.tick(31 * 60_000);
    await s.run(p0.id);
    let gem = (await s.engine.view(p0.id)).assignments.find((a) => a.agent === 'gemini')!;
    expect(gem.status).toBe('timed_out');
    expect(capability((await s.repo.getProject(p0.id))!, 'gemini', 'drive_publish').state).toBe('partial');
    const original = s.world.userTexts(GEM)[0]!;

    // The agent keeps claiming without publishing.
    s.world.conv(GEM).respond = () => ({ text: 'I have uploaded it again.', polls: 1 });
    for (let i = 0; i < 2; i++) {
      await s.engine.requestPublication(gem.id);
      await until(s, p0.id, async () => (await s.engine.view(p0.id)).assignments.find((a) => a.id === gem.id)!.status === 'waiting_for_publication');
      s.clock.tick(31 * 60_000);
      await s.run(p0.id);
    }
    gem = (await s.engine.view(p0.id)).assignments.find((a) => a.id === gem.id)!;
    expect(gem.turnIds).toHaveLength(3);
    const followups = s.world.userTexts(GEM).slice(1);
    expect(followups).toHaveLength(2);
    for (const f of followups) {
      expect(f).toContain(gem.researchId);
      expect(f.length).toBeLessThan(original.length);
      expect(f).not.toContain('Research the technical architecture.');
    }
    await expect(s.engine.requestPublication(gem.id)).rejects.toThrow(/already asked 2 times/);
    expect(s.world.userTexts(GEM)).toHaveLength(3);
    // The round never advanced on claims alone.
    expect(s.world.userTexts(COORD).filter((t) => t === 'Next')).toHaveLength(1);
  });
});
