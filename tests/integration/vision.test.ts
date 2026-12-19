import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings, type SettingsPatch } from '../../src/shared/types/settings';
import type { ImageAnnotator } from '../../src/vision/annotate';
import { PageVisualizer, type PageLook } from '../../src/vision/PageVisualizer';
import { el, fail, ok } from '../agent/helpers';
import { LookStore } from '../../src/vision/LookStore';

function snap(p: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    url: 'https://site.test/',
    title: 'Icons',
    documentId: 'd1',
    viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 800, scrollWidth: 1000 },
    elements: [el({ ref: 'e1', name: '', tag: 'button', box: { x: 10, y: 10, width: 40, height: 40 } })],
    truncated: 0,
    frames: [],
    headings: [],
    sensitive: [{ kind: 'password', box: { x: 10, y: 100, width: 200, height: 30 } }],
    ...p,
  };
}

/* ------------------------------ PageVisualizer ------------------------------ */

const fakeAnnotator = (): ImageAnnotator & { calls: number } => {
  const a = {
    calls: 0,
    async annotate(_dataUrl: string, makePlan: Parameters<ImageAnnotator['annotate']>[1]) {
      a.calls++;
      const r = makePlan({ width: 2000, height: 1600 });
      return r.ok ? { ok: true as const, image: 'data:image/jpeg;base64,AAAA', plan: r.plan } : r;
    },
  };
  return a;
};

function visualizer(snaps: PageSnapshot[], shot: (a: BrowserAction) => ActionResult = (a) => ok(a, 'not_applicable', { dataUrl: 'data:image/png;base64,iVBOR' })) {
  const actions: BrowserAction[] = [];
  const annotator = fakeAnnotator();
  const v = new PageVisualizer({
    executeAction: async (a) => {
      actions.push(a);
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snaps.shift() ?? snap());
      return shot(a);
    },
    annotator,
  });
  return { v, actions, annotator };
}

describe('PageVisualizer', () => {
  it('snapshots the viewport around the capture and returns a masked, marked image', async () => {
    const t = visualizer([snap(), snap()]);
    const look = await t.v.look(7);
    expect(t.actions.map((a) => a.type)).toEqual(['snapshot', 'screenshot', 'snapshot']);
    expect(t.actions[0]).toEqual({ type: 'snapshot', viewportOnly: true, maxElements: 300, tabId: 7 });
    expect(look).toEqual({
      image: 'data:image/jpeg;base64,AAAA',
      width: 1280,
      height: 1024,
      url: 'https://site.test/',
      refs: ['e1'],
      maskedFields: 1,
      maskedFrames: 0,
      // The password box (10,100,200x30) padded by 4px, scaled by 1.28 and rounded.
      masks: [{ x: 8, y: 123, width: 266, height: 49 }],
      view: { documentId: 'd1', width: 1000, height: 800, scrollX: 0, scrollY: 0 },
    });
  });

  it('tries again when the page changed during the capture, then sends nothing', async () => {
    const scrolled = snap({ viewport: { ...snap().viewport, scrollY: 300 } });
    const once = visualizer([snap(), scrolled, snap(), snap()]);
    await expect(once.v.look()).resolves.toMatchObject({ refs: ['e1'] });
    expect(once.annotator.calls).toBe(1);

    const always = visualizer([snap(), scrolled, snap(), scrolled]);
    await expect(always.v.look()).rejects.toThrow(/No screenshot was sent\. The page kept changing/);
    expect(always.annotator.calls).toBe(0);
  });

  it('sends nothing when planning fails or the capture is refused', async () => {
    const noList = visualizer([snap({ sensitive: undefined }), snap({ sensitive: undefined })]);
    await expect(noList.v.look()).rejects.toThrow(/did not report its sensitive fields/);
    const refused = visualizer([snap()], (a) => fail(a, 'PERMISSION_REQUIRED'));
    await expect(refused.v.look()).rejects.toMatchObject({ code: 'PERMISSION_REQUIRED' });
  });
});

/* ----------------------- Orchestrator: look_at_page ----------------------- */

const reply = (name: string, args: Record<string, unknown> = {}): CompletionResponse => ({
  finishReason: 'tool_calls',
  message: { role: 'assistant', content: null, toolCalls: [{ id: `t_${name}`, name, arguments: JSON.stringify(args) }] },
});

class Model implements ModelProvider {
  actorRequests: CompletionRequest[] = [];
  plan?: unknown[];
  constructor(public actor: ((req: CompletionRequest) => CompletionResponse)[]) {}
  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const names = (req.tools ?? []).map((t) => t.name);
    if (names.includes('submit_task')) return reply('submit_task', { goal: 'Open settings', inputs: {}, constraints: [], success_criteria: [] });
    if (names.includes('submit_plan')) return reply('submit_plan', { steps: this.plan ?? [{ id: 's1', kind: 'subgoal', description: 'Open settings' }] });
    if (!names.length) return { finishReason: 'stop', message: { role: 'assistant', content: 'Summary.' } };
    this.actorRequests.push(req);
    return (this.actor.shift() ?? (() => reply('give_up', { reason: 'script exhausted' })))(req);
  }
}

function orchestrator(
  model: Model,
  o: { settings?: SettingsPatch; capable?: boolean; look?: () => Promise<PageLook>; url?: () => string; verification?: ActionResult['verification']['status']; plan?: unknown[] } = {},
) {
  let settings: Settings = mergeSettings(DEFAULT_SETTINGS, { executionMode: 'autonomous', privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, ...o.settings });
  const looks: (number | undefined)[] = [];
  const actions: BrowserAction[] = [];
  const store = new LookStore();
  const orch = new ExecutionOrchestrator({
    repo: new MemoryTaskRepository(),
    executeAction: async (a) => {
      if (a.type === 'snapshot') return ok(a, 'not_applicable', snap({ url: o.url?.() ?? 'https://site.test/' }));
      actions.push(a);
      return o.verification ? ok(a, o.verification) : ok(a);
    },
    getProvider: async () => model,
    getSettings: async () => settings,
    getTab: async () => undefined,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    look: async (tabId) => {
      looks.push(tabId);
      return o.look ? o.look() : LOOK;
    },
    visionCapable: async () => o.capable ?? true,
    onLook: (taskId, look) => store.record(taskId, look),
  });
  return {
    orch,
    store,
    looks,
    actions,
    setSettings: (p: SettingsPatch) => (settings = mergeSettings(settings, p)),
    async run() {
      const t = await orch.start({ instruction: 'Open settings', tabId: 3 });
      await orch.idle(t.id);
      return (await orch.get(t.id))!;
    },
  };
}

const LOOK: PageLook = {
  image: 'data:image/jpeg;base64,SHOT',
  width: 1280,
  height: 1024,
  url: 'https://site.test/',
  refs: ['e1'],
  maskedFields: 1,
  maskedFrames: 0,
  masks: [{ x: 100, y: 100, width: 200, height: 40 }],
  view: { documentId: 'd1', width: 1000, height: 800, scrollX: 0, scrollY: 40 },
};

const imageOf = (req: CompletionRequest) => {
  const c = req.messages.at(-1)!.content;
  return Array.isArray(c) ? c.find((p) => p.type === 'image_url') : undefined;
};
const toolNames = (req: CompletionRequest) => (req.tools ?? []).map((t) => t.name);

describe('look_at_page in the agent', () => {
  it('attaches the screenshot to the next decision only, and logs that it was sent', async () => {
    const m = new Model([() => reply('look_at_page', { reason: 'The buttons have no names.' }), () => reply('click', { ref: 'e1' }), () => reply('step_done', { evidence: 'Clicked the gear icon, verified.' })]);
    const o = orchestrator(m);
    const t = await o.run();
    expect(t.status).toBe('completed');
    expect(o.looks).toEqual([3]);
    expect(toolNames(m.actorRequests[0]!)).toContain('look_at_page');
    expect(imageOf(m.actorRequests[0]!)).toBeUndefined();
    expect(imageOf(m.actorRequests[1]!)).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,SHOT' } });
    expect(JSON.stringify(m.actorRequests[1]!.messages.at(-1)!.content)).toContain('Black areas hide 1 sensitive field(s)');
    expect(imageOf(m.actorRequests[2]!)).toBeUndefined();
    expect(o.actions).toEqual([{ type: 'click', target: { ref: 'e1' }, tabId: 3 }]);
    expect(t.log.some((e) => e.kind === 'info' && /Screenshot of the visible page sent to the model .* 1 element\(s\) marked; 1 sensitive field\(s\) blacked out/.test(e.text))).toBe(true);
    // The image itself is never stored in the task.
    expect(JSON.stringify(t)).not.toContain('SHOT');
  });

  it('is not offered without screenshot consent or a vision-capable model', async () => {
    for (const o of [{ settings: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false } } }, { capable: false }]) {
      const m = new Model([() => reply('step_done', { evidence: 'nothing to do' })]);
      const run = orchestrator(m, o);
      await run.run();
      expect(toolNames(m.actorRequests[0]!)).not.toContain('look_at_page');
      expect(run.looks).toEqual([]);
    }
  });

  it('re-checks consent at capture time and reports failures to the model', async () => {
    const m = new Model([() => reply('look_at_page'), () => reply('look_at_page'), (req) => reply('give_up', { reason: JSON.stringify(req.messages.at(-1)!.content).includes('look_at_page failed') ? 'saw failure' : 'no note' })]);
    let calls = 0;
    const o = orchestrator(m, {
      look: async () => {
        calls++;
        throw new Error('No screenshot was sent. The page kept changing while the screenshot was taken.');
      },
    });
    const started = o.orch.start({ instruction: 'x', tabId: 3 });
    const t0 = await started;
    await o.orch.idle(t0.id);
    const t = (await o.orch.get(t0.id))!;
    expect(calls).toBe(2);
    expect(t.status).toBe('awaiting_user');
    expect(t.log.filter((e) => e.kind === 'error' && e.text.startsWith('No screenshot sent')).length).toBe(2);

    // Consent withdrawn mid-step: the look is refused before capturing.
    const m2 = new Model([() => reply('look_at_page'), () => reply('give_up', { reason: 'stop' })]);
    const o2 = orchestrator(m2);
    m2.actor.unshift(() => {
      o2.setSettings({ privacy: { allowExternalModelScreenshots: false } });
      return reply('look_at_page');
    });
    m2.actor.splice(1, 1);
    await o2.run();
    expect(o2.looks).toEqual([]);
  });

  it('drops a screenshot of a page that changed, and caps looks per step', async () => {
    const m = new Model([
      () => reply('look_at_page'),
      () => reply('look_at_page'),
      () => reply('look_at_page'),
      () => reply('look_at_page'),
      () => reply('give_up', { reason: 'done looking' }),
    ]);
    const o = orchestrator(m, { look: async () => ({ image: 'data:image/jpeg;base64,X', width: 1, height: 1, url: 'https://elsewhere.test/', refs: [], maskedFields: 0, maskedFrames: 0, masks: [], view: LOOK.view }) });
    await o.run();
    expect(o.looks).toHaveLength(3);
    expect(m.actorRequests.slice(1).every((r) => imageOf(r) === undefined)).toBe(true);
    expect(JSON.stringify(m.actorRequests[1]!.messages.at(-1)!.content)).toContain('The page changed after look_at_page');
    expect(toolNames(m.actorRequests[3]!)).not.toContain('look_at_page');
  });
});

describe('click_at in the agent', () => {
  it('is offered with the screenshot only, and becomes a clickAt in CSS pixels of that view', async () => {
    const m = new Model([
      () => reply('look_at_page'),
      () => reply('click_at', { x: 640, y: 512, description: 'the red square on the canvas', reason: 'The square has no ref.' }),
      () => reply('step_done', { evidence: 'The canvas repainted, verified.' }),
    ]);
    const o = orchestrator(m);
    const t = await o.run();
    expect(t.status).toBe('completed');
    expect(toolNames(m.actorRequests[0]!)).not.toContain('click_at');
    expect(toolNames(m.actorRequests[1]!)).toContain('click_at');
    expect(JSON.stringify(m.actorRequests[1]!.messages.at(-1)!.content)).toContain('It is 1280×1024 pixels');
    expect(toolNames(m.actorRequests[2]!)).not.toContain('click_at');
    expect(o.actions).toEqual([
      {
        type: 'clickAt',
        x: 500,
        y: 400,
        description: 'the red square on the canvas',
        expect: { documentId: 'd1', scrollX: 0, scrollY: 40, viewportWidth: 1000, viewportHeight: 800 },
        tabId: 3,
      },
    ]);
    expect(t.log.some((e) => e.kind === 'action' && e.text.startsWith('Click at (500, 400): the red square'))).toBe(true);
  });

  it('refuses a point in a blacked-out area and tells the model why', async () => {
    const m = new Model([
      () => reply('look_at_page'),
      () => reply('click_at', { x: 150, y: 120, description: 'the password field' }),
      () => reply('give_up', { reason: 'user must do it' }),
    ]);
    const o = orchestrator(m);
    const t = await o.run();
    expect(o.actions).toEqual([]);
    expect(JSON.stringify(m.actorRequests[2]!.messages.at(-1)!.content)).toContain('blacked-out area');
    expect(t.log.some((e) => e.kind === 'thought' && /Point click refused/.test(e.text))).toBe(true);
  });
});

describe('visual checks (from_screenshot)', () => {
  const canvasClick = () => reply('click_at', { x: 640, y: 512, description: 'the play button on the canvas' });

  it('accepts a step the page could not confirm when the model saw it in a screenshot taken after the action', async () => {
    const m = new Model([
      () => reply('look_at_page'),
      canvasClick,
      () => reply('look_at_page'),
      () => reply('step_done', { evidence: 'The canvas now shows a pause icon.', from_screenshot: true }),
    ]);
    const o = orchestrator(m, { verification: 'no_observable_change' });
    const t = await o.run();
    expect(t.status).toBe('completed');
    const done = t.log.find((e) => e.visual);
    expect(done).toMatchObject({ kind: 'thought', visual: true });
    expect(done!.text).toBe('Step done (visual check, judged from the screenshot of https://site.test/): The canvas now shows a pause icon.');
    // Both screenshots are marked in the log, and the last one is kept in memory for the panel, never in the task.
    expect(t.log.filter((e) => e.look)).toHaveLength(2);
    expect(o.store.get(t.id)).toMatchObject({ taskId: t.id, image: LOOK.image, url: LOOK.url, marked: 1, maskedFields: 1 });
    expect(JSON.stringify(t)).not.toContain('SHOT');
  });

  it('without the flag, a point click with no observable change is not accepted on the first claim', async () => {
    const m = new Model([() => reply('look_at_page'), canvasClick, () => reply('step_done', { evidence: 'Clicked.' }), (req) => reply('give_up', { reason: JSON.stringify(req.messages.at(-1)!.content).includes('not accepted') ? 'rejected' : 'accepted' })]);
    const o = orchestrator(m, { verification: 'no_observable_change' });
    const t = await o.run();
    expect(t.status).toBe('awaiting_user');
    expect(t.log.some((e) => e.visual)).toBe(false);
  });

  it('refuses from_screenshot without a screenshot in the same decision', async () => {
    const m = new Model([
      () => reply('look_at_page'),
      canvasClick,
      // No new look: the screenshot shown with the click predates it.
      () => reply('step_done', { evidence: 'It looks playing.', from_screenshot: true }),
      (req) => reply('give_up', { reason: JSON.stringify(req.messages.at(-1)!.content).includes('Call look_at_page first') ? 'told' : 'not told' }),
    ]);
    const o = orchestrator(m, { verification: 'no_observable_change' });
    const t = await o.run();
    expect(t.status).toBe('awaiting_user');
    expect(t.log.some((e) => e.kind === 'thought' && e.text.startsWith('Visual check refused'))).toBe(true);
    expect(t.log.some((e) => e.visual)).toBe(false);
    expect(JSON.stringify(t.log)).toContain('told');
  });

  it('never waives a failed action', async () => {
    const m = new Model([() => reply('look_at_page'), canvasClick, () => reply('look_at_page'), () => reply('step_done', { evidence: 'Looks fine.', from_screenshot: true }), () => reply('give_up', { reason: 'x' })]);
    const o = orchestrator(m, { verification: 'failed' });
    const t = await o.run();
    expect(t.status).toBe('awaiting_user');
    expect(t.log.some((e) => e.visual)).toBe(false);
  });

  it('records a condition answered from a screenshot as a visual check', async () => {
    const m = new Model([() => reply('look_at_page'), () => reply('evaluate_condition', { result: false, evidence: 'No banner in the image.', from_screenshot: true })]);
    m.plan = [{ id: 'c', kind: 'condition', description: 'If a banner', when: 'a banner is visible', then: [{ id: 'd', kind: 'subgoal', description: 'Dismiss it' }] }];
    const o = orchestrator(m);
    const t = await o.run();
    expect(t.status).toBe('completed');
    expect(t.log.find((e) => e.visual)?.text).toBe('No (visual check, judged from the screenshot of https://site.test/): No banner in the image.');
  });
});
