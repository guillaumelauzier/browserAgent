/**
 * Exact mode: dispatch-mode and master-prompt configuration, and the verbatim
 * rollover handoff (owner decisions 2026-12-19). Synthetic only.
 */
import { describe, expect, it } from 'vitest';
import { buildConfig } from '../../src/research/loop/ResearchLoopEngine';
import { MAX_EXACT_MASTER_PROMPT } from '../../src/research/loop/types';
import { MemoryRegistryStore } from '../../src/research/orchestration/RegistryStore';
import { MemoryRolloverStore, RolloverManager } from '../../src/research/orchestration/rollover';
import { promptFingerprint } from '../../src/research/loop/dispatch';
import { T0, chatgptUrl, fixtureProject, seqRandom } from '../orchestrationFixtures';

const COORD = chatgptUrl('unit-coord-1');
const base = () => buildConfig(undefined, { projectName: 'Project A', coordinatorUrl: COORD, protocol: 'exact' });
const MASTER = '  Synthetic master prompt (fixture).\n\n- keep this line  \n';

describe('exact dispatch mode configuration', () => {
  it('accepts the three modes, keeps the saved one, and refuses anything else', () => {
    expect(base().dispatchMode).toBeUndefined();
    for (const m of ['sequential', 'prefetch', 'rolling'] as const) {
      const c = buildConfig(base(), { projectName: 'Project A', coordinatorUrl: COORD, dispatchMode: m });
      expect(c.dispatchMode).toBe(m);
      expect(buildConfig(c, { projectName: 'Project A', coordinatorUrl: COORD }).dispatchMode).toBe(m);
    }
    expect(() => buildConfig(base(), { projectName: 'Project A', coordinatorUrl: COORD, dispatchMode: 'eager' as never })).toThrow(/Unknown dispatch mode/);
  });

  it('keeps the master prompt verbatim (local), removes it on null or empty, and bounds its length', () => {
    const c = buildConfig(base(), { projectName: 'Project A', coordinatorUrl: COORD, exactMasterPrompt: MASTER });
    expect(c.exactMasterPrompt).toBe(MASTER);
    expect(buildConfig(c, { projectName: 'Project A', coordinatorUrl: COORD }).exactMasterPrompt).toBe(MASTER);
    expect(buildConfig(c, { projectName: 'Project A', coordinatorUrl: COORD, exactMasterPrompt: null }).exactMasterPrompt).toBeUndefined();
    expect(buildConfig(c, { projectName: 'Project A', coordinatorUrl: COORD, exactMasterPrompt: '   ' }).exactMasterPrompt).toBeUndefined();
    expect(() => buildConfig(c, { projectName: 'Project A', coordinatorUrl: COORD, exactMasterPrompt: 'x'.repeat(MAX_EXACT_MASTER_PROMPT + 1) })).toThrow(/longer than/);
  });
});

describe('verbatim rollover handoff (exact mode)', () => {
  async function setup() {
    const registry = new MemoryRegistryStore();
    const project = await registry.save(fixtureProject({ perplexity: 1, gemini: 1 }), null);
    let t = T0;
    const m = new RolloverManager({ intents: new MemoryRolloverStore(), registry, now: () => ++t, random: seqRandom('vx') });
    const i = await m.begin(project.id, 'owner_request', { pending: [], waves: { lastWave: 1, usedWaveIds: [] } });
    await m.captureConversation(i.id, chatgptUrl('unit-coord-2'));
    return { m, i, registry, project };
  }

  it('fixes the master prompt exactly as given: nothing added, trimmed or rewritten', async () => {
    const { m, i } = await setup();
    const ready = await m.prepareHandoff(i.id, MASTER, { verbatim: true });
    expect(ready.handoff).toEqual({ text: MASTER, fingerprint: promptFingerprint(MASTER), verbatim: true });
    expect(await m.handoffText(i.id)).toBe(MASTER);
    expect(ready.handoff!.text).not.toContain(i.marker);
    expect(ready.handoff!.text).not.toContain(i.nonce);
  });

  it('refuses an empty master prompt', async () => {
    const { m, i } = await setup();
    await expect(m.prepareHandoff(i.id, '  \n', { verbatim: true })).rejects.toThrow(/No master prompt/);
  });

  it('reconciles an unclear send by the page, never re-sending blindly; a finished reply confirms; then activates', async () => {
    const { m, i, registry, project } = await setup();
    await m.prepareHandoff(i.id, MASTER, { verbatim: true });
    await m.recordSubmit(i.id, 'unclear');
    expect((await m.reconcileVerbatim(i.id, 'unclear')).state).toBe('submit_uncertain');
    expect((await m.reconcileVerbatim(i.id, 'absent')).state).toBe('handoff_prepared');
    await m.recordSubmit(i.id, 'unclear');
    expect((await m.reconcileVerbatim(i.id, 'shown')).state).toBe('handoff_submitted');
    expect((await m.acceptVerbatim(i.id)).state).toBe('verified');
    expect((await m.activate(i.id)).state).toBe('activated');
    const p = (await registry.get(project.id))!;
    expect(p.coordinator.active.generation).toBe(project.coordinator.active.generation + 1);
    expect(p.coordinator.active.promptVersionId).toBeUndefined();
  });

  it('a structured handoff still needs its coordinator_ready confirmation', async () => {
    const { m, i } = await setup();
    await m.prepareHandoff(i.id, 'Rendered structured prompt (fixture).');
    await m.recordSubmit(i.id, 'sent');
    await expect(m.acceptVerbatim(i.id)).rejects.toThrow(/coordinator_ready/);
  });
});
