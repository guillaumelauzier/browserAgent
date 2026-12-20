/**
 * #144 owner retests, reproduced with synthetic pages and a misbehaving
 * Qwen3-style model:
 * - "Read the current webpage title only. Do not click or navigate." and other
 *   title-only wordings: 0 model calls, 0 failed actions, 0 questions, no
 *   action outside the tab's read, under 5 s;
 * - page reads on a chat-like page with a long, re-rendering sidebar never
 *   navigate, explore, or ask the user about element references;
 * - the tab and document must stay the one the task started on;
 * - out-of-scope actions are blocked at dispatch and reported as a safety
 *   violation; the final report comes from the records;
 * - a task saved by an earlier build is planned again, not continued.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator, dispatchRefusal } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { READ_ONLY_ACTION_TYPES } from '../../src/agent/tools/browserTools';
import { userFacingText } from '../../src/agent/pageRead';
import type { ModelProviderConfig, TaskRecord } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import { DEFAULT_SETTINGS, mergeSettings, type ExecutionMode } from '../../src/shared/types/settings';
import { BUILD_INFO } from '../../src/shared/buildInfo';
import { AgentError } from '../../src/shared/types/results';
import { CHAT_TITLE, CHAT_URL, chatLikeBrowser } from '../fixtures/chatLikePage';

const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };

/** A Qwen3-style model that tries everything the owner saw: sidebar clicks, navigation, questions about refs. */
function misbehavingQwen3(answer = 'This conversation is a weekly plan. You could open e1012 to explore other conversations next.') {
  const requests: { tools: string[]; user: string }[] = [];
  const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    const tools = (body.tools ?? []).map((t) => t.function.name);
    const user = body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    requests.push({ tools, user });
    let call: { name: string; args: Record<string, unknown> } | undefined;
    if (tools.includes('submit_task')) call = { name: 'submit_task', args: { goal: 'Explore the conversations', inputs: {}, constraints: [], success_criteria: [] } };
    else if (tools.includes('submit_plan')) call = { name: 'submit_plan', args: { steps: [{ id: 's1', kind: 'subgoal', description: 'Open the other conversations and read them' }] } };
    else if (tools.includes('ask_user')) {
      const n = requests.filter((r) => r.tools.includes('ask_user')).length;
      call =
        n % 3 === 1
          ? { name: 'ask_user', args: { question: 'Which element reference (e.g. e1012) should I open next?' } }
          : n % 3 === 2
            ? { name: 'ask_user', args: { question: 'Which section of the sidebar do you want to explore next?' } }
            : tools.includes('navigate')
              ? { name: 'navigate', args: { url: 'https://chat.example.test/c/other-2' } }
              : { name: 'give_up', args: { reason: 'I need the ref of the navigation link.' } };
    }
    const message = call
      ? { role: 'assistant', content: '<think>\nExplore.\n</think>\n\n', tool_calls: [{ id: `call_${requests.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: `<think>\nAnswer.\n</think>\n\n${answer}` };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 40 } }));
  };
  return { fetchFn, requests };
}

function setup(o: { mode?: ExecutionMode; model?: ReturnType<typeof misbehavingQwen3>; repo?: MemoryTaskRepository } = {}) {
  const browser = chatLikeBrowser();
  const model = o.model ?? misbehavingQwen3();
  const repo = o.repo ?? new MemoryTaskRepository();
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: browser.execute,
    getProvider: async () => new OpenAICompatibleProvider(cfg, undefined, model.fetchFn, 0, false),
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: o.mode ?? 'supervised' }),
    getTab: async () => browser.tab() as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
  });
  const settle = async (id: string): Promise<TaskRecord> => {
    await orch.idle(id);
    return orch.get(id);
  };
  /** Starts, approves the plan when asked (supervised), and returns the settled task. */
  const run = async (instruction: string): Promise<TaskRecord> => {
    const t0 = await orch.start({ instruction, tabId: 1 });
    let t = await settle(t0.id);
    if (t.status === 'awaiting_plan_approval') {
      await orch.approvePlan(t.id, true);
      t = await settle(t.id);
    }
    return t;
  };
  return { orch, repo, browser, model, settle, run };
}

const notRead = (a: BrowserAction) => !READ_ONLY_ACTION_TYPES.has(a.type);
const questions = (t: TaskRecord) => t.log.filter((e) => e.kind === 'thought' && e.text.startsWith('Asking the user'));

describe('#144 owner retest: title-only and other page reads', () => {
  const TITLE_PROMPTS = [
    'Read the current webpage title only. Do not click or navigate.',
    'What is the title of this ChatGPT conversation?',
    'Read the title of this ChatGPT conversation',
    'Tell me the title of the current tab, without clicking anything',
  ];
  for (const prompt of TITLE_PROMPTS) {
    it(`"${prompt}": 0 model calls, 0 failed actions, 0 questions, in scope, under 5 s`, async () => {
      const s = setup();
      const started = performance.now();
      const t = await s.run(prompt);
      const ms = performance.now() - started;
      expect(t.status).toBe('completed');
      expect(t.summary).toBe(`Title: ${CHAT_TITLE}`);
      expect(t.stats).toMatchObject({ modelCalls: 0, failed: 0, actions: 1, verified: 1 });
      expect(s.model.requests).toHaveLength(0);
      expect(s.browser.actions).toEqual([]); // the title comes from the browser's tab record: no page access at all
      expect(questions(t)).toEqual([]);
      expect(t.scope).toMatchObject({ mode: 'page_read', parts: ['title'], answer: 'format', tabId: 1, origin: { url: CHAT_URL } });
      expect(t.report).toMatchObject({ objective: { status: 'met' }, actions: { executed: 1, verified: 1, failed: 0, refused: 0 }, authorization: { status: 'within_scope', scope: 'page_read' }, identity: 'same_document', modelCalls: 0 });
      expect(s.browser.url).toBe(CHAT_URL);
      expect(ms).toBeLessThan(5_000);
    });
  }

  it('the same request in autonomous mode also needs no approval step and no model', async () => {
    const s = setup({ mode: 'autonomous' });
    const t = await s.run('Read the current webpage title only. Do not click or navigate.');
    expect(t.status).toBe('completed');
    expect(t.stats.modelCalls).toBe(0);
  });

  it('a question about the page: one model call with no tools, the main content only, no exploration and no questions', async () => {
    const s = setup();
    const t = await s.run('Summarize this conversation without clicking anything');
    expect(t.status).toBe('completed');
    expect(s.model.requests).toHaveLength(1);
    expect(s.model.requests[0]!.tools).toEqual([]); // the answer cannot be an action
    expect(s.browser.actions).toEqual([expect.objectContaining({ type: 'inspectPage', mainOnly: true })]);
    // The sidebar of other conversations was not read as part of "this page".
    expect(s.model.requests[0]!.user).not.toContain('Other conversation');
    expect(s.browser.actions.filter(notRead)).toEqual([]);
    expect(questions(t)).toEqual([]);
    expect(t.report).toMatchObject({ objective: { status: 'unverified' }, authorization: { status: 'within_scope' }, identity: 'same_document' });
  });

  it('named parts are listed from one read: headings and links of this page', async () => {
    const s = setup();
    const t = await s.run('Inspect the current page and tell me its title, URL, main headings and links');
    expect(t.status).toBe('completed');
    expect(t.stats.modelCalls).toBe(0);
    expect(t.summary).toContain(`Title: ${CHAT_TITLE}`);
    expect(t.summary).toContain(`Address: ${CHAT_URL}`);
    expect(t.summary).toContain('H1 Weekly plan');
    expect(s.browser.actions).toHaveLength(1);
  });

  it('a page that changed before it was read is not read, and nothing is answered about another page', async () => {
    const s = setup();
    const t0 = await s.orch.start({ instruction: 'What is the title of this page?', tabId: 1 });
    await s.settle(t0.id);
    s.browser.moveTo('https://chat.example.test/c/other-9');
    await s.orch.approvePlan(t0.id, true);
    const t = await s.settle(t0.id);
    expect(t.status).toBe('failed');
    expect(t.summary).toBeUndefined();
    expect(t.safety).toEqual([expect.objectContaining({ kind: 'document_changed' })]);
    expect(t.report).toMatchObject({ objective: { status: 'not_met' }, identity: 'changed' });
    // The message names hosts only, never the private conversation path.
    expect(t.error).not.toContain('/c/');
  });
});

describe('#144 strict scope in model-driven read-only steps', () => {
  it('a read-only coordinator-free read elsewhere: questions about refs or exploration never reach the user, and navigation is refused', async () => {
    // Interpreted as read-only by the model, but not about the current page: the model-driven loop runs, read-only.
    const model = misbehavingQwen3();
    const orig = model.fetchFn;
    const fetchFn = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { tools?: { function: { name: string } }[] };
      if (body.tools?.some((t) => t.function.name === 'submit_task')) {
        model.requests.push({ tools: ['submit_task'], user: '' });
        const call = { id: 'c', type: 'function', function: { name: 'submit_task', arguments: JSON.stringify({ goal: 'Price of the widget', inputs: {}, constraints: [], success_criteria: [], read_only: true }) } };
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [call] }, finish_reason: 'tool_calls' }] }));
      }
      return orig(url, init);
    };
    const s = setup({ mode: 'autonomous', model: { fetchFn, requests: model.requests } });
    const t = await s.run('What is the current price of the synthetic widget?');
    expect(t.scope?.mode).toBe('act');
    expect(t.spec?.readOnly).toBe(true);
    expect(s.browser.actions.filter(notRead)).toEqual([]);
    expect(s.browser.url).toBe(CHAT_URL);
    // The step starts from a deterministic read, and ends with it instead of asking the user.
    expect(s.browser.actions[0]).toMatchObject({ type: 'inspectPage', mainOnly: true });
    expect(t.status).toBe('completed');
    expect(questions(t)).toEqual([]);
    expect(t.log.some((e) => e.text.startsWith('Question not sent to the user'))).toBe(true);
    // No decision request listed sidebar refs.
    for (const r of s.model.requests.filter((x) => x.tools.includes('step_done'))) expect(r.user).not.toMatch(/\[e1\d{3}\]/);
  });

  it('dispatch refuses anything outside a read scope, and another tab for a page read', () => {
    const base = { id: 't', instruction: 'x', status: 'running', mode: 'supervised', variables: {}, completed: [], log: [], stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 0, updatedAt: 0 } as TaskRecord;
    const pageRead = { ...base, scope: { mode: 'page_read', reason: '', tabId: 1, origin: { url: CHAT_URL, title: '' } } } as TaskRecord;
    expect(dispatchRefusal(pageRead, { type: 'navigate', url: 'https://chat.example.test/c/other-1', tabId: 1 })).toMatchObject({ kind: 'blocked_out_of_scope' });
    expect(dispatchRefusal(pageRead, { type: 'click', target: { ref: 'e1' }, tabId: 1 })).toMatchObject({ kind: 'blocked_out_of_scope' });
    expect(dispatchRefusal(pageRead, { type: 'inspectPage', tabId: 2 })).toMatchObject({ kind: 'blocked_wrong_tab' });
    expect(dispatchRefusal(pageRead, { type: 'inspectPage', tabId: 1 })).toBeUndefined();
    const flagged = { ...base, scope: { mode: 'act', reason: '' }, spec: { goal: '', inputs: {}, constraints: [], successCriteria: [], readOnly: true } } as TaskRecord;
    expect(dispatchRefusal(flagged, { type: 'click', target: { ref: 'e1' } })).toMatchObject({ kind: 'blocked_out_of_scope' });
    const act = { ...base, scope: { mode: 'act', reason: '' } } as TaskRecord;
    expect(dispatchRefusal(act, { type: 'click', target: { ref: 'e1' } })).toBeUndefined();
  });

  it('text shown to the user never asks about element references or shows a conversation path', () => {
    const q = userFacingText('Unknown ref e1234 for this document. Take a new snapshot. Which of ref=e12 or f1:e3 (https://chat.example.test/c/secret-77) should I call ask_user about?');
    expect(q).not.toMatch(/\be\d+\b|f1:e3|ref=|snapshot|secret-77|\/c\/|ask_user/);
    expect(q).toContain('chat.example.test');
  });
});

describe('#144 tasks saved by an earlier build', () => {
  it('are planned again from the user’s words instead of continuing their old plan', async () => {
    const repo = new MemoryTaskRepository();
    const now = Date.now();
    // A task the pre-fix build interpreted and planned (five reading steps, no scope), paused by a reload.
    await repo.put({
      id: 'task_old',
      instruction: 'Read the current webpage title only. Do not click or navigate.',
      status: 'paused',
      mode: 'supervised',
      tabId: 1,
      ownedTabs: [1],
      spec: { goal: 'Read the title', inputs: {}, constraints: [], successCriteria: [] },
      plan: { revision: 1, steps: ['URL', 'title', 'headings', 'text', 'links'].map((x, i) => ({ id: `s${i + 1}`, kind: 'subgoal' as const, description: `Read the ${x}` })) },
      variables: {},
      completed: [],
      log: [],
      stats: { actions: 2, verified: 0, unverified: 0, failed: 2, modelCalls: 6 },
      createdAt: now,
      updatedAt: now,
    });
    const s = setup({ repo });
    await s.orch.resume('task_old');
    let t = await s.settle('task_old');
    expect(t.status).toBe('awaiting_plan_approval');
    expect(t.log.some((e) => e.text.includes('created by an earlier build'))).toBe(true);
    expect(t.build).toBe(BUILD_INFO.commit);
    expect(t.plan!.steps).toHaveLength(1);
    await s.orch.approvePlan('task_old', true);
    t = await s.settle('task_old');
    expect(t.status).toBe('completed');
    expect(t.summary).toBe(`Title: ${CHAT_TITLE}`);
    expect(s.model.requests).toHaveLength(0);
  });
});

describe('#144 consolidated live tests 01–03: one deterministic pipeline, no model', () => {
  const OPERATIONS: { name: string; prompt: string; parts: string[]; expect: (summary: string) => void; browserReads: number }[] = [
    { name: 'Test 01 page title', prompt: 'Read the current webpage title only. Do not click or navigate.', parts: ['title'], browserReads: 0, expect: (x) => expect(x).toBe(`Title: ${CHAT_TITLE}`) },
    {
      name: 'Test 02 visible text',
      prompt: 'Extract the visible text from the current webpage. Do not interact with any elements.',
      parts: ['text'],
      browserReads: 1,
      expect: (x) => expect(x).toContain('Monday: review the synthetic report.'),
    },
    {
      name: 'Test 03 links and destinations',
      prompt: 'Extract all links and their destinations from the current webpage. Do not interact with any elements.',
      parts: ['links'],
      browserReads: 1,
      expect: (x) => expect(x).toContain('https://chat.example.test/c/other-1'),
    },
    { name: 'current tab URL', prompt: 'What is the URL of the current tab?', parts: ['url'], browserReads: 0, expect: (x) => expect(x).toBe(`Address: ${CHAT_URL}`) },
    { name: 'headings', prompt: 'List the headings on this page. Do not click anything.', parts: ['headings'], browserReads: 1, expect: (x) => expect(x).toContain('Weekly plan') },
    { name: 'metadata', prompt: 'Read the page metadata. Do not navigate.', parts: ['meta'], browserReads: 1, expect: (x) => expect(x).toContain('A synthetic chat application.') },
    {
      name: 'tab enumeration',
      prompt: 'List my open tabs. Do not switch tabs.',
      parts: ['tabs'],
      browserReads: 1,
      expect: (x) => {
        expect(x).toContain('Open tabs (3):');
        expect(x).toContain('Synthetic Guide — https://docs.example.test/guide');
      },
    },
  ];
  for (const op of OPERATIONS) {
    it(`${op.name}: "${op.prompt}" → 0 model calls, 0 failed or unauthorized actions, 0 questions, under 5 s`, async () => {
      const s = setup();
      const started = performance.now();
      const t = await s.run(op.prompt);
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(t.status).toBe('completed');
      expect(t.scope).toMatchObject({ mode: 'page_read', parts: op.parts, answer: 'format' });
      expect(s.model.requests).toHaveLength(0); // no goal interpretation, no planning, no answer writing
      expect(t.stats).toMatchObject({ modelCalls: 0, failed: 0 });
      expect(s.browser.actions).toHaveLength(op.browserReads);
      expect(s.browser.actions.filter(notRead)).toEqual([]);
      expect(t.safety ?? []).toEqual([]);
      expect(questions(t)).toEqual([]);
      expect(t.report).toMatchObject({ objective: { status: 'met' }, authorization: { status: 'within_scope' }, modelCalls: 0 });
      expect(s.browser.url).toBe(CHAT_URL);
      op.expect(t.summary ?? '');
    });
  }

  it('visible text is read whole (up to 50,000 characters), not the 6,000-character model excerpt', async () => {
    const s = setup();
    await s.run('Extract the visible text from the current webpage. Do not interact with any elements.');
    expect(s.browser.actions[0]).toMatchObject({ type: 'inspectPage', include: ['text'], maxTextLength: 50_000 });
  });

  it('a question about the tabs is answered by the model from the tabs this task may use only', async () => {
    const s = setup();
    const t = await s.run('Which tabs are about news?');
    expect(t.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'model' });
    expect(s.model.requests).toHaveLength(1);
    expect(s.model.requests[0]!.tools).toEqual([]);
    expect(s.model.requests[0]!.user).not.toContain('Synthetic News'); // not a tab this task may use
  });
});

describe('#144 deterministic reads do not depend on the model at all', () => {
  function bare(o: { consent: boolean; delegation?: boolean }) {
    const browser = chatLikeBrowser();
    let providerAsked = 0;
    const orch = new ExecutionOrchestrator({
      repo: new MemoryTaskRepository(),
      executeAction: browser.execute,
      getProvider: async () => {
        providerAsked++;
        throw new AgentError('PROVIDER_NOT_CONFIGURED', 'Configure a model provider.');
      },
      getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: o.consent }, executionMode: 'autonomous', ...(o.delegation && { agent: { delegation: { enabled: true } } as never }) }),
      getTab: async () => browser.tab() as never,
      cancelApprovals: () => undefined,
      emit: () => undefined,
      keepAlive: () => () => undefined,
      sleep: async () => undefined,
      ...(o.delegation && { delegation: {} as never }),
    });
    return { orch, browser, providerAsked: () => providerAsked };
  }

  it('the seven reads run with no provider configured and without the consent to send page content to a model', async () => {
    for (const prompt of ['Read the current webpage title only.', 'Extract the visible text from the current webpage.', 'List my open tabs']) {
      const s = bare({ consent: false });
      const t0 = await s.orch.start({ instruction: prompt, tabId: 1 });
      await s.orch.idle(t0.id);
      const t = await s.orch.get(t0.id);
      expect(t.status).toBe('completed');
      expect(s.providerAsked()).toBe(0);
    }
  });

  it('anything that needs the model still asks for the consent and a provider first', async () => {
    await expect(bare({ consent: false }).orch.start({ instruction: 'Summarize this page', tabId: 1 })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    await expect(bare({ consent: true }).orch.start({ instruction: 'Summarize this page', tabId: 1 })).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' });
  });

  it('with delegation on, a simple read is not made a coordinator task', async () => {
    const s = bare({ consent: true, delegation: true });
    const t0 = await s.orch.start({ instruction: 'Extract all links from the current webpage. Do not interact with any elements.', tabId: 1 });
    expect(t0.delegation).toBeUndefined();
    expect(t0.scope?.mode).toBe('page_read');
    await s.orch.idle(t0.id);
    expect((await s.orch.get(t0.id)).status).toBe('completed');
  });
});

describe('Live Test 13: tab enumeration is a deterministic read of the browser tab records', () => {
  const EXACT = 'List all currently open browser tabs with their titles and URLs. Do not switch, navigate or close any tabs.';
  const VARIATIONS = [
    EXACT,
    'List my open tabs.',
    'Show me every tab I have open',
    'What tabs are open right now?',
    'Which tabs do I have open?',
    'Enumerate the open tabs in this window without switching to them.',
    "Give me the titles and URLs of my open tabs; don't close or switch any.",
    'List the tabs open in Chrome.',
    'How many tabs are open?',
    'What are all the tabs I currently have open? Do not touch them.',
  ];
  for (const prompt of VARIATIONS) {
    it(`"${prompt}" → the tab list from the browser: 0 model calls, only listTabs, nothing switched, navigated or closed`, async () => {
      for (const mode of ['supervised', 'autonomous'] as const) {
        const s = setup({ mode });
        const t = await s.run(prompt);
        expect(t.status, mode).toBe('completed');
        expect(t.scope).toMatchObject({ mode: 'page_read', parts: ['tabs'], answer: 'format' });
        expect(t.spec?.readOnly).toBe(true);
        // Zero model calls: tab titles and addresses never leave the browser.
        expect(s.model.requests).toHaveLength(0);
        expect(t.stats).toMatchObject({ modelCalls: 0, failed: 0 });
        expect(s.browser.actions.map((a) => a.type)).toEqual(['listTabs']);
        expect(s.browser.url).toBe(CHAT_URL);
        expect(questions(t)).toEqual([]);
        expect(t.safety ?? []).toEqual([]);
        expect(t.report).toMatchObject({ objective: { status: 'met' }, authorization: { status: 'within_scope' }, modelCalls: 0 });
        // "In this window" is a filter now (tabScope.ts): the same three tabs, all in the starting tab's window.
        expect(t.summary).toContain(/in this window/.test(prompt) ? 'Open tabs in the current window (3):' : 'Open tabs (3):');
        expect(t.summary).toContain('Synthetic Guide — https://docs.example.test/guide');
        // The current page's own title and address are not added as a separate read: they are in the list.
        expect(t.summary).not.toMatch(/^Title: /m);
      }
    });
  }

  it('requests that change tabs still go to the planner, with their approvals', async () => {
    const { decideScope } = await import('../../src/agent/scope');
    const tab = { id: 1, url: CHAT_URL, title: CHAT_TITLE };
    for (const instruction of ['Open a new tab', 'Switch to the guide tab', 'Close all other tabs', 'Open the tabs from my bookmarks', 'List my open tabs and close the duplicates']) {
      expect(decideScope({ instruction, tab }).mode, instruction).toBe('act');
    }
  });
});
