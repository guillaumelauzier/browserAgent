/**
 * #239 gap 1 (exactly-once side effects): an engine click interrupted by a worker restart is never repeated by the engine.
 *
 * The first worker dies while the deterministic engine's click is in flight; the page did take the click. After a
 * restart the owner answers "continue" to the uncertain-resume question. The engine must not click again on its own:
 * the step goes to the supervised model path, where repeating the same click is refused and the owner is asked.
 * Synthetic page and fakes only.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { Model, page, URL } from '../agent/interactionFixture';

const LT05 = 'Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task.';

function orchestrator(repo: MemoryTaskRepository, model: Model, execute: (a: BrowserAction) => Promise<ActionResult>) {
  return new ExecutionOrchestrator({
    repo,
    executeAction: execute,
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Synthetic form', active: true, status: 'complete', agentControlled: false }) as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    nativeRoutes: true,
  });
}

async function until(check: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not reached');
}

/** Runs LT05 until the engine's click is in flight, the page takes it, and the worker "dies"; returns a restarted repository. */
async function interruptedClick(p: ReturnType<typeof page>): Promise<{ repo: MemoryTaskRepository; id: string }> {
  const first = new MemoryTaskRepository();
  const dying = orchestrator(first, new Model(), async (a) => {
    if (a.type === 'click') {
      await p.execute(a); // the page took the click...
      return new Promise<ActionResult>(() => undefined); // ...and the worker died before the result came back
    }
    return p.execute(a);
  });
  const t = await dying.start({ instruction: LT05, tabId: 1 });
  await until(async () => !!(await first.get(t.id))?.inFlight);
  // A restarted worker reads what was persisted, nothing more.
  const repo = new MemoryTaskRepository();
  await repo.put(structuredClone((await first.get(t.id)) as TaskRecord));
  return { repo, id: t.id };
}

describe('#239 gap 1: an interrupted engine click is never repeated after a restart', () => {
  it('"continue" after the restart: no second click; the model path refuses to repeat it and asks the owner', async () => {
    const p = page();
    const { repo, id } = await interruptedClick(p);
    expect(p.state.deletes).toBe(1);
    const inFlight = (await repo.get(id))!.inFlight!;
    expect(inFlight).toMatchObject({ idempotent: false, action: { type: 'click' } });

    // After the restart the model, if asked, proposes the same click again.
    const model = new Model(undefined, () => ['click', { ref: 'e9' }]);
    const orch = orchestrator(repo, model, p.execute);
    expect(await orch.recover()).toEqual([id]);
    let t = await orch.resume(id);
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'uncertain_resume' });

    await orch.answer(id, 'continue');
    await orch.idle(id);
    t = await orch.get(id);
    expect(p.state.deletes).toBe(1);
    expect(p.actions.filter((a) => a.type === 'click')).toHaveLength(1);
    expect(t.status).not.toBe('completed');
    expect(t.status).toBe('awaiting_user');
    expect(t.pending).toMatchObject({ kind: 'question', question: expect.stringContaining('may already have happened') });
    expect(t.interaction?.handedOff?.[inFlight.stepKey]).toBe('INTERRUPTED');
    expect(t.recovery?.uncertain).toMatchObject({ stepKey: inFlight.stepKey, code: 'INTERRUPTED', target: { role: 'button', name: 'Add Element' } });
  });

  it('the owner answers "it happened": the click is still not repeated', async () => {
    const p = page();
    const { repo, id } = await interruptedClick(p);
    const model = new Model(undefined, (n) => (n === 1 ? ['click', { ref: 'e9' }] : ['step_done', { evidence: 'One Delete button is on the page.' }]));
    const orch = orchestrator(repo, model, p.execute);
    await orch.recover();
    await orch.resume(id);
    await orch.answer(id, 'continue');
    await orch.idle(id);
    await orch.answer(id, 'it happened');
    await orch.idle(id);
    expect(p.state.deletes).toBe(1);
    expect(p.actions.filter((a) => a.type === 'click')).toHaveLength(1);
  });
});
