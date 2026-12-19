/**
 * #144 live failure "Element e12 is no longer attached to the page. Take a
 * new snapshot.", through the orchestrator with a scripted model and a page
 * that re-renders between the snapshot and the click:
 * - a stale element makes the agent read the page again and choose again on
 *   its own (bounded), with no question to the user and no replan counted;
 * - when the page keeps changing, the user is asked to let it settle, in
 *   words without element references;
 * - recovery never widens what the task may do: a read-only task still never
 *   clicks, and its extract_text reads the whole page, not through a ref.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_RECOVERY_LIMITS } from '../../src/agent/recovery/RecoverySupervisor';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { el, fail, ok } from '../agent/helpers';

type Step = { name: string; args?: Record<string, unknown> } | ((req: CompletionRequest) => { name: string; args?: Record<string, unknown> });

class ScriptedModel implements ModelProvider {
  requests: CompletionRequest[] = [];
  constructor(
    public actor: Step[],
    private readonly plan = [{ id: 's1', kind: 'subgoal', description: 'Archive conversation A' }],
    private readonly readOnly = false,
  ) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(req);
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Archive conversation A', inputs: {}, constraints: [], success_criteria: [], ...(this.readOnly && { read_only: true }) });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.plan });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Done.' } };
    const next = this.actor.shift() ?? { name: 'give_up', args: { reason: 'script exhausted' } };
    const s = typeof next === 'function' ? next(req) : next;
    return reply(s.name, s.args ?? {});
  }
}

const reply = (name: string, args: Record<string, unknown>): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

const userText = (req: CompletionRequest) => req.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');

/** A React page: every snapshot after a re-render lists the same controls under new refs. */
function reactPage() {
  let render = 0;
  const elements = (): ResolvedElement[] => [el({ ref: `e${1001 + render * 10}`, role: 'button', name: 'Archive A' }), el({ ref: `e${1002 + render * 10}`, role: 'button', name: 'Archive B' })];
  const snapshot = (): PageSnapshot => ({
    url: 'https://mail.example.test/inbox',
    title: 'Inbox',
    documentId: 'doc-1',
    generation: render + 1,
    viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 },
    elements: elements(),
    truncated: 0,
    frames: [],
    headings: [],
  });
  return { snapshot, rerender: () => void render++, current: () => elements() };
}

function setup(model: ScriptedModel, execute: (a: BrowserAction) => ActionResult, page = reactPage()) {
  const repo = new MemoryTaskRepository();
  const actions: BrowserAction[] = [];
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: async (a) => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', page.snapshot());
      actions.push(a);
      return execute(a);
    },
    getProvider: async () => model,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  return {
    orch,
    actions,
    async run(instruction = 'Archive conversation A in my inbox') {
      const t = await orch.start({ instruction, tabId: 1 });
      await orch.idle(t.id);
      return (await orch.get(t.id))!;
    },
  };
}

const STALE = (a: BrowserAction, ref: string) =>
  fail(a, 'STALE_REF', false, { reason: 'detached', ref }) as ActionResult & { error: { message: string } };

describe('stale element recovery (#144)', () => {
  it('a click on a re-rendered element re-reads the page and succeeds with the fresh ref, without asking the user', async () => {
    const page = reactPage();
    const model = new ScriptedModel([
      { name: 'click', args: { ref: 'e1001' } },
      // The model sees the fresh snapshot and picks the new ref of the same control.
      (req) => {
        const text = userText(req);
        expect(text).toContain('The page has been read again');
        expect(text).toContain('e1011');
        return { name: 'click', args: { ref: 'e1011' } };
      },
      { name: 'step_done', args: { evidence: 'Archived A' } },
    ]);
    const s = setup(
      model,
      (a) => {
        const ref = (a as { target?: { ref?: string } }).target?.ref ?? '';
        if (ref === 'e1001') {
          page.rerender(); // React re-rendered between the snapshot and the click
          const r = STALE(a, ref);
          r.error!.message = 'Element e1001 (button "Archive A") was removed from the page and no single visible element matches it now.';
          return r;
        }
        return ok(a);
      },
      page,
    );
    const t = await s.run();
    expect(t.status).toBe('completed');
    expect(t.pending).toBeUndefined();
    expect(s.actions.map((a) => (a as { target?: { ref?: string } }).target?.ref)).toEqual(['e1001', 'e1011']);
    expect(t.recovery?.replans ?? 0).toBe(0);
    expect(t.log.some((e) => /Recovery: targeting \(STALE_REF\) → reselect/.test(e.text))).toBe(true);
    // No question, no log line addressed to the user, mentions an element reference.
    expect(t.log.filter((e) => /Asking the user/.test(e.text))).toEqual([]);
  });

  it('a page that keeps changing is re-read a bounded number of times, then the user is asked in plain words', async () => {
    const page = reactPage();
    let n = 0;
    const model = new ScriptedModel(Array.from({ length: 10 }, () => () => ({ name: 'click', args: { ref: page.current()[0]!.ref } })));
    const s = setup(
      model,
      (a) => {
        n++;
        const ref = (a as { target?: { ref?: string } }).target?.ref ?? '';
        page.rerender();
        return STALE(a, ref);
      },
      page,
    );
    const t = await s.run();
    expect(n).toBe(DEFAULT_RECOVERY_LIMITS.maxStaleRefreshesPerStep + 1);
    expect(t.status).toBe('awaiting_user');
    const q = t.pending && 'question' in t.pending ? t.pending.question : '';
    expect(q).toMatch(/kept changing/);
    expect(q).not.toMatch(/\be\d+\b|\bref(erence)?\b|snapshot/i);
    expect(t.recovery?.replans ?? 0).toBe(0);
  });

  it('a read-only task never clicks during recovery, and reads the whole page instead of an element ref', async () => {
    const page = reactPage();
    const model = new ScriptedModel(
      [
        { name: 'click', args: { ref: 'e1001' } },
        { name: 'extract_text', args: { ref: 'e1002' } },
        { name: 'extract_text', args: { ref: 'f3:e12' } },
        { name: 'step_done', args: { evidence: 'Read the inbox' } },
      ],
      [{ id: 's1', kind: 'subgoal', description: 'Read the inbox list' }],
      true,
    );
    const s = setup(model, (a) => (a.type === 'extractText' ? ok(a, 'not_applicable', { text: 'Archive A Archive B' }) : ok(a)), page);
    const t = await s.run('Read what conversations are in the list on this page and summarize them for me. Do not click anything.');
    expect(s.actions.some((a) => a.type === 'click')).toBe(false);
    const extracts = s.actions.filter((a) => a.type === 'extractText');
    // A page ref is dropped (the whole page is read); a frame ref still reaches the embedded frame.
    expect(extracts.map((a) => (a as { target?: { ref?: string } }).target?.ref)).toEqual([undefined, 'f3:e12']);
    expect(t.spec?.readOnly).toBe(true);
    expect(extracts.length).toBeGreaterThan(0);
    expect(t.status).not.toBe('awaiting_user');
  });
});
