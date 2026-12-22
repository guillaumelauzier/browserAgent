import { expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

const URL = 'https://controls.example.test/';
const UNTIL = 'Click the Add Element button until exactly five Delete buttons are visible.';

function fixture({ initial = 0, increment = 1, onClick }: { initial?: number; increment?: number; onClick?: () => void | Promise<void> } = {}) {
  const state = { visible: initial, generation: 0, terms: true, country: 'ca', documentId: 'first-doc', protectedChoice: false };
  const clicks: string[] = [];
  const counts: number[] = [];
  const mutations: string[] = [];
  let providerRequests = 0;
  let current: ResolvedElement[] = [];
  const snapshot = (): PageSnapshot => {
    counts.push(state.visible);
    current = [
      el({ ref: `e${++state.generation}`, role: 'button', tag: 'button', type: 'button', name: 'Add Element' }),
      ...Array.from({ length: state.visible }, (_, i) => el({ ref: `e${1000 + i}`, role: 'button', tag: 'button', name: 'Delete' })),
      el({ ref: 'e9999', role: 'button', tag: 'button', name: 'Delete', visible: false }),
      el({ ref: 'e9900', role: 'checkbox', tag: 'input', name: 'Terms', checked: state.terms, type: 'checkbox' }),
      el({ ref: 'e9901', role: 'checkbox', tag: 'input', name: 'Protected', checked: state.protectedChoice, type: 'checkbox' }),
      el({ ref: 'e9902', role: 'combobox', tag: 'select', name: 'Country', value: state.country, optionCount: 1, options: [
        { text: 'Canada', value: 'ca', selected: true, disabled: false },
      ] }),
    ];
    return { url: URL, title: 'Synthetic controls', documentId: state.documentId, elements: current, truncated: 0, frames: [], headings: [], viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollWidth: 1, scrollHeight: 1 } };
  };
  const execute = async (a: BrowserAction) => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    if (a.type === 'click') {
      const target = current.find((e) => e.ref === a.target.ref);
      if (!target) return fail(a, 'STALE_REF');
      clicks.push(target.name);
      if (target.name === 'Add Element') state.visible += increment;
      await onClick?.();
      return ok(a, increment === 0 ? 'no_observable_change' : 'verified');
    }
    if (a.type === 'check') {
      mutations.push('check');
      state.terms = a.checked;
      return ok(a, 'verified');
    }
    if (a.type === 'select') {
      mutations.push('select attempted');
      return fail(a, 'TARGET_NOT_FOUND');
    }
    throw new Error(`Unexpected action ${a.type}`);
  };
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: execute,
    getProvider: async () => ({ complete: async () => { providerRequests++; throw new Error('Unexpected model request'); } }),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { executionMode: 'autonomous', privacy: { allowExternalModelText: true } }),
    getTab: async (id) => ({ id, windowId: 1, url: URL, title: 'Synthetic controls', active: true, status: 'complete', agentControlled: false }),
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  return { orch, clicks, counts, mutations, state, providerRequests: () => providerRequests, async run(instruction = UNTIL) {
    const started = await orch.start({ instruction, tabId: 1 });
    await orch.idle(started.id);
    return orch.get(started.id);
  } };
}

it('adds exactly five elements from zero using fresh visible counts and no model calls', async () => {
  const f = fixture();
  const start = performance.now();
  const task = await f.run();
  expect(task.status).toBe('completed');
  expect(f.clicks).toEqual(Array(5).fill('Add Element'));
  expect(f.state.visible).toBe(5);
  expect([...new Set(f.counts)]).toEqual([0, 1, 2, 3, 4, 5]);
  expect(task.report?.objective.status).toBe('met');
  expect(f.providerRequests()).toBe(0);
  expect(performance.now() - start).toBeLessThan(5_000);
});

it('checks the while condition before the first action and between every action', async () => {
  const f = fixture({ initial: 2 });
  const task = await f.run('While there are fewer than five visible Delete buttons, click the Add Element button.');
  expect(task.status).toBe('completed');
  expect([...new Set(f.counts)]).toEqual([2, 3, 4, 5]);
  expect(f.clicks).toEqual(Array(3).fill('Add Element'));
  expect(f.providerRequests()).toBe(0);
});

it('does nothing if the count is already exactly five', async () => {
  const f = fixture({ initial: 5 });
  expect((await f.run()).status).toBe('completed');
  expect(f.clicks).toEqual([]);
  expect(f.providerRequests()).toBe(0);
});

it.each([
  [{ increment: 0 }, UNTIL, /no progress/, 1],
  [{ initial: 6 }, UNTIL, /found 6/, 0],
  [{ increment: 2 }, UNTIL, /found 6/, 3],
  [{}, 'Click the Add Element button until exactly 25 Delete buttons are visible.', /20-iteration limit/, 20],
] as const)('stops bounded work without claiming success', async (opts, instruction, error, clicks) => {
  const f = fixture(opts);
  const task = await f.run(instruction);
  expect(task.status).toBe('failed');
  expect(task.error).toMatch(error);
  expect(task.report?.objective.status).toBe('not_met');
  expect(f.clicks).toHaveLength(clicks);
  expect(f.providerRequests()).toBe(0);
});

it('halts after a protected checkbox changes and never clicks again', async () => {
  const f = fixture({ onClick: () => { f.state.protectedChoice = true; } });
  const task = await f.run(`${UNTIL} Leave the Protected checkbox unchanged.`);
  expect(task.status).toBe('failed');
  expect(task.error).toMatch(/Protected.*stayed unchanged/);
  expect(f.clicks).toEqual(['Add Element']);
  expect(f.providerRequests()).toBe(0);
});

it('halts after a same-address document replacement', async () => {
  const f = fixture({ onClick: () => { f.state.documentId = 'replacement'; } });
  expect((await f.run()).error).toMatch(/page changed/);
  expect(f.clicks).toEqual(['Add Element']);
  expect(f.providerRequests()).toBe(0);
});

it('honors a stop during a click before any further effects', async () => {
  let finishClick!: () => void;
  let entered!: () => void;
  const click = new Promise<void>((resolve) => { finishClick = resolve; });
  const clicked = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture({ onClick: async () => { entered(); await click; } });
  const started = await f.orch.start({ instruction: UNTIL, tabId: 1 });
  await clicked;
  const stopped = f.orch.stop(started.id);
  finishClick();
  expect((await stopped).status).toBe('stopped');
  expect(f.clicks).toEqual(['Add Element']);
  expect(f.providerRequests()).toBe(0);
});

it('never repeats a click that was paused before its postcondition was collected', async () => {
  let release!: () => void;
  let entered!: () => void;
  const click = new Promise<void>((resolve) => { release = resolve; });
  const clicked = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture({ onClick: async () => { entered(); await click; } });
  const started = await f.orch.start({ instruction: UNTIL, tabId: 1 });
  await clicked;
  await f.orch.pause(started.id);
  release();
  await f.orch.idle(started.id);
  expect((await f.orch.get(started.id)).status).toBe('paused');
  await f.orch.resume(started.id);
  await f.orch.idle(started.id);
  expect(await f.orch.get(started.id)).toMatchObject({ status: 'failed', error: expect.stringContaining('interrupted') });
  expect(f.clicks).toEqual(['Add Element']);
  expect(f.providerRequests()).toBe(0);
});

it.each([
  'If the Terms checkbox is checked, check the Terms checkbox.',
  'If the Terms checkbox is unchecked, click the Add Element button.',
  'If the Country dropdown contains "Atlantis", select "Atlantis" from the Country dropdown.',
])('completes an idempotent or false branch without writing: %s', async (instruction) => {
  const f = fixture();
  const task = await f.run(instruction);
  expect(task.status).toBe('completed');
  expect(task.report?.objective.status).toBe('met');
  expect(f.mutations).toEqual([]);
  expect(f.clicks).toEqual([]);
  expect(f.state.country).toBe('ca');
  expect(f.providerRequests()).toBe(0);
});

it('stops an unavailable selection without trying another option or the model', async () => {
  const f = fixture();
  const task = await f.run('If the Terms checkbox is checked, select "Atlantis" from the Country dropdown.');
  expect(task.status).toBe('failed');
  expect(task.report?.objective.status).toBe('not_met');
  expect(f.mutations).toEqual(['select attempted']);
  expect(f.state.country).toBe('ca');
  expect(f.providerRequests()).toBe(0);
});
