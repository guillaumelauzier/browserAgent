/**
 * M10 rollout gate 5 (#11): the side panel's delegation tree (jsdom).
 * Synthetic fixtures only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import type { DelegationView } from '../../src/agent/multi/DelegationService';
import type { Budget, CapabilityGrant } from '../../src/agent/multi/types';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));

const { DelegationPanel, DelegationTreeView, budgetLines, expiresIn, redactForDisplay } = await import('../../src/ui/components/agent/DelegationTree');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const T0 = 1_700_000_000_000;
const ROOT = 'task_root0000';
const READER = 'task_reader0000';
const WRITER = 'task_writer0000';

const b = (actions: number, modelCalls: number, activeMs: number): Budget => ({ actions, modelCalls, activeMs });
const grant = (over: Partial<CapabilityGrant>): CapabilityGrant => ({ tools: ['extractText', 'scroll'], effects: ['read'], tabs: [7], resources: [], executionMode: 'autonomous', maxDelegationDepth: 0, maxChildren: 0, ...over });

function fixtureView(over: Partial<DelegationView> = {}): DelegationView {
  return {
    treeId: ROOT,
    now: T0,
    agents: [
      { id: ROOT, roleId: 'coordinator', depth: 0, status: 'running', remaining: b(30, 80, 600_000), granted: b(100, 200, 1_800_000), spent: b(30, 0, 0), reserved: b(40, 120, 1_200_000), grant: grant({ tools: ['extractText', 'click', 'type'], effects: ['read', 'browser.write'], domains: ['example.com'], maxDelegationDepth: 1, maxChildren: 2 }) },
      { id: READER, parentId: ROOT, roleId: 'reader', depth: 1, status: 'completed', task: 's1.reader.0000abcd', remaining: b(18, 40, 600_000), granted: b(20, 40, 600_000), spent: b(2, 0, 0), reserved: b(0, 0, 0), grant: grant({}) },
      { id: WRITER, parentId: ROOT, roleId: 'writer', depth: 1, status: 'running', task: 's2.writer.0000beef', remaining: b(17, 40, 600_000), granted: b(20, 40, 600_000), spent: b(3, 0, 0), reserved: b(0, 0, 0), grant: grant({ tools: ['click', 'type'], effects: ['read', 'browser.write'], executionMode: 'supervised' }) },
    ],
    leases: [{ resource: 'tab:7', holder: WRITER, fence: 2, acquiredAt: T0 - 15_000, expiresAt: T0 + 45_000 }],
    uncertain: [],
    quarantined: [],
    ...over,
  };
}

function task(id: string, over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id,
    instruction: `Synthetic instruction for ${id}`,
    status: 'running',
    mode: 'autonomous',
    variables: {},
    completed: [],
    log: [],
    stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 },
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

const rootTask = task(ROOT, { status: 'paused', delegation: { treeId: ROOT, role: 'coordinator', waitingFor: WRITER } });
const readerTask = task(READER, { status: 'completed', delegation: { treeId: ROOT, role: 'reader', parentTaskId: ROOT } });
const writerTask = task(WRITER, { stats: { actions: 3, verified: 2, unverified: 0, failed: 0, modelCalls: 9 }, activeMs: 120_000, delegation: { treeId: ROOT, role: 'writer', parentTaskId: ROOT } });
const allTasks = [rootTask, readerTask, writerTask];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  request.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (el: React.ReactElement) => act(() => root.render(el));
const agents = () => [...container.querySelectorAll<HTMLElement>('[data-testid="delegation-agent"]')];
const button = (name: string) => [...container.querySelectorAll('button')].find((x) => x.getAttribute('aria-label') === name || x.textContent === name);
const flush = () => act(async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
});

describe('delegation tree view', () => {
  it('renders the tree: each agent with role, status, grant, budget and held leases, helpers nested under the coordinator', () => {
    render(<DelegationTreeView view={fixtureView()} tasks={new Map(allTasks.map((t) => [t.id, t]))} busy={false} onStop={() => undefined} onResolve={() => undefined} />);
    const list = agents();
    expect(list.map((a) => [a.dataset.role, a.dataset.status])).toEqual([
      ['coordinator', 'running'],
      ['reader', 'completed'],
      ['writer', 'running'],
    ]);
    // Helpers are nested inside the coordinator's item.
    expect(list[0]!.contains(list[1]!)).toBe(true);
    expect(list[0]!.contains(list[2]!)).toBe(true);
    expect(container.querySelector('[aria-label="Delegation tree"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Helpers of the coordinator"]')).not.toBeNull();

    const [coord, reader, writer] = list;
    expect(coord!.textContent).toContain('Coordinator');
    expect(coord!.textContent).toContain('read, browser.write; autonomous mode; tabs 7; sites example.com; may delegate 1 level(s), up to 2 at once');
    expect(writer!.textContent).toContain('Writer helper');
    expect(writer!.textContent).toContain('supervised mode');
    expect(writer!.textContent).toContain('cannot delegate');
    expect(writer!.textContent).toContain('s2.writer.0000beef');
    // Leases: only the holder lists it, with its fence and expiry on the view's clock.
    expect(writer!.querySelector('[data-testid="delegation-leases"]')!.textContent).toBe('tab:7 (fence 2, expires in 45 s)');
    expect(reader!.querySelector('[data-testid="delegation-leases"]')!.textContent).toBe('none held');
    // Status is announced politely.
    const summary = container.querySelector('[data-testid="delegation-summary"]')!;
    expect(summary.getAttribute('aria-live')).toBe('polite');
    expect(summary.textContent).toBe('3 agents: Coordinator running, Reader helper completed, Writer helper running.');
  });

  it('renders budgets as used / granted / left; a helper counts its task\'s model calls and time, the root its ledger and reservations', () => {
    render(<DelegationTreeView view={fixtureView()} tasks={new Map(allTasks.map((t) => [t.id, t]))} busy={false} onStop={() => undefined} onResolve={() => undefined} />);
    const [coord, , writer] = agents();
    const line = (el: HTMLElement, k: string) => el.querySelector(`:scope > dl [data-testid="delegation-budget-${k}"]`)!.textContent;
    expect(line(writer!, 'actions')).toBe('Actions: 3 used of 20, 17 left');
    expect(line(writer!, 'modelCalls')).toBe('Model calls: 9 used of 40, 31 left');
    expect(line(writer!, 'activeMs')).toBe('Active time: 2 min used of 10 min, 8 min left');
    expect(line(coord!, 'actions')).toBe('Actions: 30 used of 100, 30 left (40 reserved for helpers)');
    expect(line(coord!, 'modelCalls')).toBe('Model calls: 0 used of 200, 80 left (120 reserved for helpers)');

    const a = fixtureView().agents[2]!;
    // Never more left than the ledger says, never negative.
    expect(budgetLines({ ...a, remaining: b(1, 40, 0) }, writerTask).map((l) => l.left)).toEqual([1, 31, 0]);
    expect(budgetLines(a, task(WRITER, { stats: { actions: 50, verified: 0, unverified: 0, failed: 0, modelCalls: 0 } }))[0]!.left).toBe(0);
    expect(expiresIn(T0 - 1, T0)).toBe('expired');
  });

  it('offers Stop for live helpers only (not the root, not finished helpers) and stops that subtree by its agent id', () => {
    const onStop = vi.fn();
    render(<DelegationTreeView view={fixtureView()} tasks={new Map(allTasks.map((t) => [t.id, t]))} busy={false} onStop={onStop} onResolve={() => undefined} />);
    const stops = [...container.querySelectorAll('button')].filter((x) => x.textContent === 'Stop');
    expect(stops.map((x) => x.getAttribute('aria-label'))).toEqual(['Stop writer helper and its helpers']);
    act(() => stops[0]!.click());
    expect(onStop).toHaveBeenCalledWith(WRITER);
    // Disabled while an action is in flight; a helper whose task already ended has no Stop.
    render(<DelegationTreeView view={fixtureView()} tasks={new Map([...allTasks, task(WRITER, { status: 'stopped' })].map((t) => [t.id, t]))} busy={false} onStop={onStop} onResolve={() => undefined} />);
    expect(button('Stop writer helper and its helpers')).toBeUndefined();
    render(<DelegationTreeView view={fixtureView()} tasks={new Map(allTasks.map((t) => [t.id, t]))} busy onStop={onStop} onResolve={() => undefined} />);
    expect(button('Stop writer helper and its helpers')!.disabled).toBe(true);
  });

  it('explains an uncertain command, shows its held resources, and resolves it with Continue or Stop; free text is redacted', () => {
    const onResolve = vi.fn();
    const view = fixtureView({
      uncertain: [{ seq: 4, commandType: 'act', agents: [WRITER], resources: ['tab:7'], fences: { 'tab:7': 2 }, message: 'Writer click on https://synthetic:secret0000@example.com/form may have been applied; see https://docs.google.com/document/d/SyntheticDoc0000/edit' }],
      quarantined: ['tab:7'],
    });
    render(<DelegationTreeView view={view} tasks={new Map(allTasks.map((t) => [t.id, t]))} busy={false} onStop={() => undefined} onResolve={onResolve} />);
    const box = container.querySelector('[data-testid="delegation-uncertain"]')!;
    expect(box.textContent).toContain('Uncertain delegation command #4');
    expect(box.textContent).toContain('may or may not have taken effect');
    expect(box.textContent).toContain('tab:7 is held until you decide');
    expect(box.textContent).not.toContain('secret0000');
    expect(box.textContent).not.toContain('SyntheticDoc0000');
    expect(box.textContent).toContain('[private:google-document]');
    expect(container.querySelector('[data-testid="delegation-summary"]')!.textContent).toContain('1 decision needed.');
    expect(agents()[2]!.textContent).toContain('Held until you decide: tab:7.');

    act(() => button('Continue after uncertain command 4')!.click());
    act(() => button('Stop after uncertain command 4')!.click());
    expect(onResolve.mock.calls).toEqual([
      [4, 'continue'],
      [4, 'stop'],
    ]);
    expect(redactForDisplay('see https://example.com/?access_token=Synthetic0000abcdef')).not.toContain('Synthetic0000abcdef');
  });
});

describe('delegation panel (background routes)', () => {
  it('renders nothing when the task has no tree (delegation off): the route returns null', async () => {
    request.mockResolvedValue(null);
    const plain = task('task_plain0000');
    render(<DelegationPanel task={plain} tasks={[plain]} onError={() => undefined} />);
    await flush();
    expect(container.innerHTML).toBe('');
    request.mockResolvedValue(null);
    render(<DelegationPanel task={rootTask} tasks={allTasks} onError={() => undefined} />);
    await flush();
    expect(request).toHaveBeenLastCalledWith({ type: 'delegationView', id: ROOT });
    expect(container.innerHTML).toBe('');
  });

  it('loads the tree, stops a subtree through stopTask and resolves an uncertain command through delegationResolveUncertain, then reloads', async () => {
    const view = fixtureView({ uncertain: [{ seq: 4, commandType: 'act', agents: [WRITER], resources: ['tab:7'], fences: {}, message: 'Synthetic uncertain click.' }] });
    request.mockImplementation(async (req: { type: string }) => (req.type === 'delegationView' ? view : rootTask));
    const onError = vi.fn();
    render(<DelegationPanel task={rootTask} tasks={allTasks} onError={onError} />);
    await flush();
    expect(agents()).toHaveLength(3);

    await act(async () => button('Stop writer helper and its helpers')!.click());
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'stopTask', id: WRITER });

    await act(async () => button('Continue after uncertain command 4')!.click());
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'delegationResolveUncertain', id: ROOT, seq: 4, decision: 'continue' });
    expect(request.mock.calls.filter(([r]) => (r as { type: string }).type === 'delegationView').length).toBeGreaterThanOrEqual(3);

    // A refusal from the background is reported, not swallowed.
    request.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'delegationView') return view;
      throw new Error('Needs your decision first.');
    });
    await act(async () => button('Stop after uncertain command 4')!.click());
    await flush();
    expect(onError).toHaveBeenCalledWith('Needs your decision first.');
  });

  it('reloads when a task of the tree changes', async () => {
    request.mockResolvedValue(fixtureView());
    render(<DelegationPanel task={rootTask} tasks={allTasks} onError={() => undefined} />);
    await flush();
    const before = request.mock.calls.length;
    render(<DelegationPanel task={rootTask} tasks={[rootTask, readerTask, { ...writerTask, status: 'stopped', updatedAt: T0 + 1 }]} onError={() => undefined} />);
    await flush();
    expect(request.mock.calls.length).toBe(before + 1);
  });
});
