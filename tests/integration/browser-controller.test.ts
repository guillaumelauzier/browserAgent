import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import type { TimelineEntry } from '../../src/shared/types/messages';
import { AgentError, type FrameInfo, type PageSnapshot } from '../../src/shared/types/results';
import { FakeContent, FakeNavigation, FakeTabs, element, fakeScreenshots } from './fakes';

let tabs: FakeTabs;
let content: FakeContent;
let approvals: ApprovalManager;
let audit: MemoryAuditLog;
let timeline: TimelineEntry[];
let settings: Settings;
let controller: BrowserController;
let now: number;

beforeEach(() => {
  tabs = new FakeTabs();
  content = new FakeContent({
    resolve: () => element(),
    perform: () => ({ verification: { status: 'verified', evidence: ['target state changed'] }, target: element() }),
    snapshot: () => ({ url: '', title: '', documentId: 'd', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [], truncated: 0, frames: [], headings: [] }),
    extractText: () => ({ text: 'hello', truncated: false }),
  });
  approvals = new ApprovalManager();
  audit = new MemoryAuditLog();
  timeline = [];
  now = 1_000;
  settings = structuredClone(DEFAULT_SETTINGS);
  controller = new BrowserController({
    tabs,
    navigation: new FakeNavigation(tabs),
    content,
    screenshots: fakeScreenshots,
    approvals,
    audit,
    getSettings: async () => settings,
    emit: (e) => timeline.push(e),
    now: () => now,
  });
});

describe('BrowserController pipeline', () => {
  it('executes a routine click: resolve → perform pinned to ref → verified result', async () => {
    const r = await controller.executeAction({ type: 'click', target: { role: 'button', name: 'Next' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, approvalWaitMs: 0, verification: { status: 'verified' }, target: { ref: 'e1' } });
    expect(content.calls.map((c) => c.type)).toEqual(['resolve', 'perform']);
    expect((content.calls[1]!.body as { action: { target: unknown } }).action.target).toEqual({ ref: 'e1', noRebind: true });
    expect(timeline.map((t) => t.phase)).toEqual(['started', 'completed']);
    expect(audit.entries[0]).toMatchObject({ outcome: 'success', risk: 'low', origin: 'https://example.com' });
  });

  it('sensitive click waits for approval and runs once approved', async () => {
    content.handlers.resolve = () => element({ name: 'Delete account' });
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, true));
    });
    const r = await controller.executeAction({ type: 'click', target: { name: 'Delete account' } }, { initiator: 'agent' });
    expect(r.success).toBe(true);
    expect(timeline.map((t) => t.phase)).toEqual(['started', 'awaiting_approval', 'completed']);
    expect(audit.entries[0]!.risk).toBe('sensitive');
  });

  it.each([
    { name: '', tag: 'input', role: 'checkbox', visible: false },
    { name: 'Delete account', disabled: true },
  ])('refuses an unavailable click before asking for approval (%j)', async (unavailable) => {
    content.handlers.resolve = () => element(unavailable);
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, false));
    });
    const r = await controller.executeAction({ type: 'click', target: { selector: '#unavailable' } }, { initiator: 'user' });
    expect(r).toMatchObject({ success: false, error: { code: 'TARGET_NOT_INTERACTABLE' } });
    expect(content.calls.map((c) => c.type)).toEqual(['resolve']);
    expect(timeline.map((t) => t.phase)).toEqual(['started', 'failed']);
  });

  it('rejected approval never performs the action', async () => {
    content.handlers.resolve = () => element({ name: 'Send message' });
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => {
        now += 5_000;
        approvals.resolve(e.approval.id, false);
      });
    });
    const r = await controller.executeAction({ type: 'click', target: { name: 'Send message' } }, { initiator: 'user' });
    expect(r).toMatchObject({ success: false, durationMs: 5_000, approvalWaitMs: 5_000, error: { code: 'APPROVAL_REJECTED' } });
    // The document id is read before asking (for revalidation); nothing is performed.
    expect(content.calls.map((c) => c.type)).toEqual(['resolve', 'pageInfo']);
    expect(audit.entries[0]!.outcome).toBe('rejected');
  });

  it('blocks password typing before anything is typed', async () => {
    content.handlers.resolve = () => element({ role: 'textbox', tag: 'input', editable: true, sensitiveField: 'password' });
    const r = await controller.executeAction({ type: 'type', target: { label: 'Password' }, text: 'secret' }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect(content.calls.map((c) => c.type)).toEqual(['resolve']);
  });

  it('blocks blocklisted domains without touching the page', async () => {
    settings.domainPolicy.block = ['example.com'];
    const r = await controller.executeAction({ type: 'extractText' }, { initiator: 'agent' });
    expect(r.error?.code).toBe('POLICY_BLOCKED');
    expect(content.calls).toHaveLength(0);
    expect(audit.entries[0]!.outcome).toBe('blocked');
  });

  it("a workflow's read-only profile blocks changes on its domain before the page is touched (M5 phase 5.4)", async () => {
    const r = await controller.executeAction({ type: 'click', target: { name: 'Next' } }, { initiator: 'workflow', domainProfiles: [{ domain: 'example.com', mode: 'read_only' }] });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
    expect(audit.entries[0]).toMatchObject({ initiator: 'workflow', outcome: 'blocked' });
    // Reading on the same domain is still allowed.
    expect((await controller.executeAction({ type: 'extractText' }, { initiator: 'workflow', domainProfiles: [{ domain: 'example.com', mode: 'read_only' }] })).success).toBe(true);
  });

  it("a workflow's approve-changes profile asks before a routine click even in autonomous mode (M5 phase 5.4)", async () => {
    settings.executionMode = 'autonomous';
    let asked = 0;
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        asked++;
        queueMicrotask(() => approvals.resolve(e.approval.id, false));
      }
    });
    const r = await controller.executeAction({ type: 'click', target: { name: 'Next' } }, { initiator: 'workflow', domainProfiles: [{ domain: 'example.com', mode: 'approve_changes' }] });
    expect(asked).toBe(1);
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
  });

  it('LinkedIn pages cannot be read by the agent', async () => {
    tabs.tabs.get(1)!.url = 'https://www.linkedin.com/in/someone/';
    const r = await controller.executeAction({ type: 'snapshot' }, { initiator: 'agent' });
    expect(r.error?.code).toBe('POLICY_BLOCKED');
    expect(content.calls).toHaveLength(0);
  });

  it('assisted mode asks before agent actions', async () => {
    settings.executionMode = 'assisted';
    let asked = 0;
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        asked++;
        queueMicrotask(() => approvals.resolve(e.approval.id, true));
      }
    });
    await controller.executeAction({ type: 'scroll', direction: 'down' }, { initiator: 'agent' });
    await controller.executeAction({ type: 'extractText' }, { initiator: 'agent' });
    expect(asked).toBe(1);
  });

  it('propagates ambiguity as a structured error with candidates', async () => {
    content.handlers.resolve = () => {
      throw new AgentError('AMBIGUOUS_TARGET', '2 match', false, { candidates: [element(), element({ ref: 'e2' })] });
    };
    const r = await controller.executeAction({ type: 'click', target: { name: 'Save' } }, { initiator: 'agent' });
    expect(r.error).toMatchObject({ code: 'AMBIGUOUS_TARGET' });
    expect((r.error!.details!.candidates as unknown[]).length).toBe(2);
  });

  it('navigates, verifies the destination and records the working tab', async () => {
    const r = await controller.executeAction({ type: 'navigate', url: 'example.org/contact' }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified' } });
    expect(tabs.working).toBe(1);
    expect(audit.entries[0]!.origin).toBe('https://example.org');
  });

  it('rejects invalid actions before doing anything', async () => {
    const r = await controller.executeAction({ type: 'navigate', url: 'javascript:alert(1)' }, { initiator: 'agent' });
    expect(r.error?.code).toBe('INVALID_ACTION');
    const r2 = await controller.executeAction({ type: 'click' } as never, { initiator: 'agent' });
    expect(r2.error?.code).toBe('INVALID_ACTION');
  });

  describe('waitFor while the tab navigates (a click returns as soon as the old page starts to unload)', () => {
    const wait = { type: 'waitFor', condition: { kind: 'text', text: 'Contact us' } } as const;
    const closed = 'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received';
    /** The first wait loses its page to `url`; later waits are answered there. */
    const navigatesTo = (url: string) => {
      let calls = 0;
      content.handlers.waitFor = () => {
        if (calls++ > 0) return { satisfied: true as const, elapsedMs: 1 };
        const [id, tab] = [...tabs.tabs][0]!;
        tabs.tabs.set(id, { ...tab, url });
        throw new Error(closed);
      };
    };
    const waits = () => content.calls.filter((c) => c.type === 'waitFor').map((c) => (c.body as { timeoutMs: number }).timeoutMs);

    it('continues on the new page in the time that is left', async () => {
      navigatesTo('https://example.com/contact');
      const r = await controller.executeAction({ ...wait, timeoutMs: 2_000 }, { initiator: 'agent' });
      expect(r).toMatchObject({ success: true, verification: { status: 'verified' } });
      expect(waits()).toHaveLength(2);
      expect(waits()[1]).toBeLessThan(2_000);
      expect((r.result as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(40);
    });

    it('does not touch the new page when its site is blocked', async () => {
      settings.domainPolicy.block = ['blocked.test'];
      navigatesTo('https://blocked.test/');
      const r = await controller.executeAction(wait, { initiator: 'agent' });
      expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
      expect(waits()).toHaveLength(1);
      expect(audit.entries[0]).toMatchObject({ outcome: 'blocked', risk: 'blocked' });
    });

    it('stops at the timeout when pages keep being replaced', async () => {
      content.handlers.waitFor = () => {
        throw new Error(closed);
      };
      const r = await controller.executeAction({ ...wait, timeoutMs: 200 }, { initiator: 'agent' });
      expect(r).toMatchObject({ success: false, error: { code: 'TIMEOUT' } });
    });

    it('does not repeat a wait that timed out on its page', async () => {
      content.handlers.waitFor = () => {
        throw new AgentError('TIMEOUT', 'waitFor text timed out', true);
      };
      const r = await controller.executeAction(wait, { initiator: 'agent' });
      expect(r).toMatchObject({ success: false, error: { code: 'TIMEOUT' } });
      expect(waits()).toHaveLength(1);
    });
  });

  it('treats a channel closed by navigation as a verified click', async () => {
    content.handlers.perform = () => {
      tabs.tabs.get(1)!.url = 'https://example.com/next';
      throw new Error('A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received');
    };
    const r = await controller.executeAction({ type: 'click', target: { name: 'Next' } }, { initiator: 'agent' });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ success: true, verification: { status: 'verified', evidence: ['page navigated to https://example.com/next'] } });
  });

  it('redacts typed text in the audit log', async () => {
    content.handlers.resolve = () => element({ role: 'textbox', tag: 'input', editable: true, type: 'text', name: 'Name' });
    await controller.executeAction({ type: 'type', target: { label: 'Name' }, text: 'Ada Lovelace' }, { initiator: 'agent' });
    expect(audit.entries[0]!.action.text).toBe('[12 chars]');
    expect(JSON.stringify(audit.entries)).not.toContain('Lovelace');
  });

  it('never throws even if auditing fails', async () => {
    audit.append = async () => {
      throw new Error('disk full');
    };
    const r = await controller.executeAction({ type: 'listTabs' }, { initiator: 'user' });
    expect(r.success).toBe(true);
  });

  it('keeps the unfiltered tab inventory out of activity events and audit entries', async () => {
    const r = await controller.executeAction({ type: 'listTabs' }, { initiator: 'agent' });
    expect(r.success).toBe(true);
    expect(r.result).toMatchObject([{ id: 1 }]);
    const completed = timeline.find((event) => event.phase === 'completed');
    expect(completed?.result).toMatchObject({ success: true, action: { type: 'listTabs' } });
    expect(completed?.result?.result).toBeUndefined();
    expect(audit.entries).toMatchObject([{ actionType: 'listTabs', action: { type: 'listTabs' } }]);
  });

  it("keeps the agent's raw screenshots out of the timeline, but returns them to the caller", async () => {
    const agent = await controller.executeAction({ type: 'screenshot' }, { initiator: 'agent' });
    expect(agent.result).toMatchObject({ dataUrl: 'data:image/png;base64,AAAA' });
    const done = timeline.find((t) => t.phase === 'completed')!;
    expect(done.result!.result).toEqual({ format: 'png', url: expect.any(String), capturedAt: 0, tabId: 1, imageOmitted: true });
    timeline.length = 0;
    await controller.executeAction({ type: 'screenshot' }, { initiator: 'user' });
    expect(timeline.find((t) => t.phase === 'completed')!.result!.result).toMatchObject({ dataUrl: 'data:image/png;base64,AAAA' });
  });
});

describe('BrowserController point clicks (clickAt)', () => {
  const point = {
    type: 'clickAt' as const,
    x: 40,
    y: 30,
    description: 'the red square',
    expect: { documentId: 'd1', scrollX: 0, scrollY: 0, viewportWidth: 1000, viewportHeight: 800 },
  };
  const px = (v: number) => ({ width: 2, height: 2, data: new Uint8ClampedArray(16).fill(v) });

  function withPoints(samples: number[], preview: () => Promise<string> = async () => 'data:image/png;base64,PREVIEW') {
    const calls: string[] = [];
    const c = new BrowserController({
      tabs,
      navigation: new FakeNavigation(tabs),
      content,
      screenshots: fakeScreenshots,
      approvals,
      audit,
      getSettings: async () => settings,
      emit: (e) => timeline.push(e),
      points: {
        preview: async () => {
          calls.push('preview');
          return preview();
        },
        sample: async () => {
          calls.push('sample');
          return px(samples.shift() ?? 0);
        },
      },
    });
    return { c, calls };
  }

  beforeEach(() => {
    content.handlers.hitTest = () => element({ role: 'generic', tag: 'canvas', name: '' });
    // Re-checked after approval (revalidation): still the same canvas.
    content.handlers.resolve = () => element({ role: 'generic', tag: 'canvas', name: '' });
    content.handlers.pageInfo = () => ({ url: 'https://example.com/', title: '', readyState: 'complete', documentId: 'd1' });
    content.handlers.perform = () => ({ verification: { status: 'no_observable_change', evidence: ['click dispatched but the page did not visibly react'] }, target: element({ tag: 'canvas' }) });
  });

  it('hit-tests, asks with a preview, then verifies from the pixels', async () => {
    settings.executionMode = 'autonomous';
    const { c, calls } = withPoints([0, 255]);
    const seen: { preview?: string; summary: string }[] = [];
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        seen.push({ ...(e.approval.preview && { preview: e.approval.preview }), summary: e.approval.summary });
        calls.push('approved');
        queueMicrotask(() => approvals.resolve(e.approval.id, true));
      }
    });
    const r = await c.executeAction(point, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified', evidence: ['pixels around the point changed (100% differ)'] } });
    expect(content.calls.map((x) => x.type)).toEqual(['hitTest', 'pageInfo', 'pageInfo', 'resolve', 'perform']);
    expect(calls).toEqual(['preview', 'approved', 'sample', 'sample']);
    expect(seen).toEqual([{ preview: 'data:image/png;base64,PREVIEW', summary: 'Click at (40, 30): the red square [hits generic "canvas"] on example.com' }]);
    expect(audit.entries[0]).toMatchObject({ actionType: 'clickAt', risk: 'sensitive', outcome: 'success', verification: 'verified' });
  });

  it('says so when no preview could be taken, and never clicks when rejected', async () => {
    const { c, calls } = withPoints([], async () => {
      throw new Error('capture refused');
    });
    let reasons: string[] = [];
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        reasons = e.approval.reasons;
        expect(e.approval.preview).toBeUndefined();
        queueMicrotask(() => approvals.resolve(e.approval.id, false));
      }
    });
    const r = await c.executeAction(point, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(reasons.join(' ')).toMatch(/No preview of the point could be taken/);
    expect(content.calls.map((x) => x.type)).toEqual(['hitTest', 'pageInfo']);
    expect(calls).toEqual(['preview']);
  });

  it('stops before approval when the page changed since the screenshot', async () => {
    content.handlers.hitTest = () => {
      throw new AgentError('STALE_REF', 'The page changed since the screenshot (the page was scrolled).', false);
    };
    const { c, calls } = withPoints([]);
    const r = await c.executeAction(point, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'STALE_REF' } });
    expect(calls).toEqual([]);
    expect(approvals.list()).toEqual([]);
  });

  it('rejects malformed points before touching the page', async () => {
    const { c } = withPoints([]);
    for (const bad of [{ ...point, x: 1000 }, { ...point, y: Number.NaN }, { ...point, description: '' }, { ...point, expect: undefined }]) {
      const r = await c.executeAction(bad as never, { initiator: 'agent' });
      expect(r).toMatchObject({ success: false, error: { code: 'INVALID_ACTION' } });
    }
    expect(content.calls).toEqual([]);
  });

  it('is blocked on a sensitive field the point lands on', async () => {
    content.handlers.hitTest = () => element({ tag: 'input', role: 'textbox', sensitiveField: 'password' });
    const { c, calls } = withPoints([]);
    const r = await c.executeAction(point, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect(calls).toEqual([]);
  });
});

describe('BrowserController inside embedded frames', () => {
  const top = (frames: FrameInfo[] = []): PageSnapshot => ({
    url: 'https://example.com/',
    title: 'Shop',
    documentId: 'top',
    viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 800, scrollWidth: 1000 },
    elements: [],
    truncated: 0,
    frames,
    headings: [],
    sensitive: [],
  });
  const payFrame = { src: 'https://pay.test/form', box: { x: 100, y: 100, width: 300, height: 200 }, sameOrigin: false, token: 't5' };
  let frameDoc: string;
  let frameUrl: string;
  let framesSeen: unknown[];

  beforeEach(() => {
    frameDoc = 'pay1';
    frameUrl = 'https://pay.test/form';
    framesSeen = [];
    content.handlers.frameTokens = (_b, f) => (f === 5 ? ['t5'] : []);
    content.handlers.pageInfo = (_b, f) => ({ url: f ? frameUrl : 'https://example.com/', title: '', readyState: 'complete', documentId: f ? frameDoc : 'top' });
    content.handlers.snapshot = (_b, f) =>
      f === 5 ? { ...top(), url: frameUrl, documentId: frameDoc, viewport: { width: 300, height: 200, scrollX: 0, scrollY: 0, scrollHeight: 200, scrollWidth: 300 }, elements: [element({ ref: 'e2', name: 'Pay now', box: { x: 10, y: 10, width: 80, height: 20 } })] } : top([payFrame]);
    content.handlers.resolve = (_b, f) => element({ ref: f ? 'e2' : 'e1', name: f ? 'Add note' : 'Top' });
    content.handlers.perform = (_b, f) => ({ verification: { status: 'verified', evidence: ['target state changed'] }, target: element({ ref: f ? 'e2' : 'e1', name: 'Add note' }) });
    controller = new BrowserController({
      tabs,
      navigation: new FakeNavigation(tabs),
      content,
      screenshots: fakeScreenshots,
      approvals,
      audit,
      getSettings: async () => settings,
      emit: (e) => timeline.push(e),
      onFrames: (_t, f) => framesSeen.push(...f),
      framePort: { injectAllFrames: async () => [5], hasAccess: async () => true },
    });
  });

  const snapshot = () => controller.executeAction({ type: 'snapshot' }, { initiator: 'agent' });

  it('snapshots merge readable frames, with qualified refs, and report the frames', async () => {
    const r = await snapshot();
    const s = r.result as { elements: { ref: string; box: { x: number } }[]; frames: { access: string }[] };
    expect(s.elements.map((e) => [e.ref, e.box.x])).toEqual([['f5:e2', 110]]);
    expect(framesSeen).toMatchObject([{ frameId: 5, access: 'read', ref: 'f5' }]);
  });

  it('routes a qualified ref to its frame with the local ref, after checking the frame document', async () => {
    await snapshot();
    content.calls = [];
    const r = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, target: { ref: 'f5:e2' } });
    expect(content.calls.map((c) => [c.type, c.frameId])).toEqual([
      ['pageInfo', 5],
      ['resolve', 5],
      ['perform', 5],
    ]);
    expect((content.calls[1]!.body as { target: unknown }).target).toEqual({ ref: 'e2' });
    expect((content.calls[2]!.body as { action: { target: unknown } }).action.target).toEqual({ ref: 'e2', noRebind: true });
    expect(audit.entries.at(-1)).toMatchObject({ origin: 'https://pay.test', outcome: 'success' });
  });

  it('refuses refs into a frame that navigated, or that was never read', async () => {
    const unknown = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(unknown).toMatchObject({ success: false, error: { code: 'STALE_REF', message: expect.stringMatching(/not in a recent reading/) } });
    await snapshot();
    frameDoc = 'pay2';
    content.calls = [];
    const stale = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(stale).toMatchObject({ success: false, error: { code: 'STALE_REF', message: expect.stringMatching(/changed since it was read/) } });
    expect(content.calls.map((c) => c.type)).toEqual(['pageInfo']);
  });

  it('applies the domain rules to the frame, and names both sites in approvals', async () => {
    await snapshot();
    settings.domainPolicy = { mode: 'open', allow: [], block: ['pay.test'] };
    content.calls = [];
    const blocked = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(blocked).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED', message: expect.stringMatching(/^Embedded frame: /) } });
    expect(content.calls.map((c) => c.type)).toEqual(['pageInfo']);

    settings.domainPolicy = { mode: 'open', allow: [], block: [] };
    content.handlers.resolve = () => element({ ref: 'e2', name: 'Pay now' });
    let summary = '';
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        summary = e.approval.summary;
        queueMicrotask(() => approvals.resolve(e.approval.id, false));
      }
    });
    await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(summary).toBe('Click button "Pay now" on pay.test (in a frame of example.com)');
  });

  it('re-checks an approved action inside the frame, not the top page', async () => {
    await snapshot();
    content.handlers.resolve = () => element({ ref: 'e2', name: 'Pay now' });
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, true));
    });
    content.calls = [];
    const ok = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(ok).toMatchObject({ success: true, target: { ref: 'f5:e2' } });
    expect(content.calls.map((c) => [c.type, c.frameId])).toEqual([
      ['pageInfo', 5],
      ['resolve', 5],
      ['pageInfo', 5],
      ['pageInfo', 5],
      ['resolve', 5],
      ['perform', 5],
    ]);

    // The frame reloads while the user decides: not performed.
    approvals.onChange((e) => {
      if (e.type === 'requested') frameDoc = 'pay2';
    });
    content.calls = [];
    const stale = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(stale).toMatchObject({ success: false, error: { code: 'APPROVAL_STALE' } });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
  });

  it('counts a frame that unloads during a click as navigated, and checks it', async () => {
    await snapshot();
    content.handlers.perform = () => {
      frameDoc = 'pay2';
      frameUrl = 'https://pay.test/done';
      throw new Error('The message port closed before a response was received.');
    };
    const r = await controller.executeAction({ type: 'click', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified', evidence: ['the embedded frame navigated to https://pay.test/done'] } });
  });

  it('reads text of an element inside a frame', async () => {
    await snapshot();
    content.handlers.extractText = (b, f) => ({ text: `frame ${f} ${JSON.stringify((b as { target: unknown }).target)}`, truncated: false });
    const r = await controller.executeAction({ type: 'extractText', target: { ref: 'f5:e2' } }, { initiator: 'agent' });
    expect(r.result).toEqual({ text: 'frame 5 {"ref":"e2"}', truncated: false });
  });
});

describe('BrowserController: approval expiry and stale target revalidation (#24)', () => {
  /** Approves every request after running `during` (what happens while the user looks at the prompt). */
  const approveAfter = (during: () => void) =>
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        queueMicrotask(() => {
          during();
          approvals.resolve(e.approval.id, true);
        });
      }
    });
  const deleteBtn = (p = {}) => element({ name: 'Delete account', ...p });
  let doc: string;
  beforeEach(() => {
    doc = 'doc-1';
    content.handlers.resolve = () => deleteBtn();
    content.handlers.pageInfo = () => ({ url: tabs.tabs.get(1)!.url, title: '', readyState: 'complete', documentId: doc });
  });
  const click = () => controller.executeAction({ type: 'click', target: { name: 'Delete account' } }, { initiator: 'agent' });

  it('performs an approved action when page, document and element are unchanged (in-page anchor ignored)', async () => {
    approveAfter(() => (tabs.tabs.get(1)!.url = 'https://example.com/#section'));
    const r = await click();
    expect(r.success).toBe(true);
    expect(content.calls.map((c) => c.type)).toEqual(['resolve', 'pageInfo', 'pageInfo', 'resolve', 'perform']);
    expect((content.calls[3]!.body as { target: unknown }).target).toEqual({ ref: 'e1', noRebind: true });
  });

  it('does not perform when the tab navigated while waiting', async () => {
    approveAfter(() => (tabs.tabs.get(1)!.url = 'https://example.com/other'));
    const r = await click();
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_STALE', message: expect.stringMatching(/page changed/) } });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
    expect(audit.entries.at(-1)).toMatchObject({ outcome: 'blocked', errorCode: 'APPROVAL_STALE' });
    expect(timeline.map((t) => t.phase)).toEqual(['started', 'awaiting_approval', 'blocked']);
  });

  it('does not perform when the document was reloaded (same URL, refs restart)', async () => {
    approveAfter(() => (doc = 'doc-2'));
    const r = await click();
    expect(r.error).toMatchObject({ code: 'APPROVAL_STALE', message: expect.stringMatching(/reloaded or replaced/) });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
  });

  it('does not perform when the ref now names a different element', async () => {
    approveAfter(() => (content.handlers.resolve = () => deleteBtn({ name: 'Keep account' })));
    const r = await click();
    expect(r.error).toMatchObject({ code: 'APPROVAL_STALE', message: expect.stringMatching(/name: "Delete account" → "Keep account"/) });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
  });

  it('does not perform when the element is gone, hidden, disabled, or the tab was closed', async () => {
    const cases: [() => void, RegExp][] = [
      [() => (content.handlers.resolve = () => { throw new AgentError('STALE_REF', 'Element e1 is no longer attached to the page.'); }), /no longer on the page.*no longer attached/],
      [() => (content.handlers.resolve = () => deleteBtn({ visible: false })), /no longer visible/],
      [() => (content.handlers.resolve = () => deleteBtn({ disabled: true })), /now disabled/],
      [() => tabs.tabs.delete(1), /tab was closed/],
    ];
    for (const [during, msg] of cases) {
      content.handlers.resolve = () => deleteBtn();
      tabs.tabs.set(1, { id: 1, windowId: 1, url: 'https://example.com/', title: 'Example', active: true, status: 'complete', agentControlled: false });
      content.calls = [];
      const off = approveAfter(during);
      const r = await click();
      off();
      expect(r.error, String(msg)).toMatchObject({ code: 'APPROVAL_STALE', message: expect.stringMatching(msg) });
      expect(content.calls.map((c) => c.type)).not.toContain('perform');
    }
  });

  it('an approval given after the deadline is a timeout, even if the timer has not fired', async () => {
    let clock = 1_000;
    approvals = new ApprovalManager(() => clock);
    controller = new BrowserController({ tabs, navigation: new FakeNavigation(tabs), content, screenshots: fakeScreenshots, approvals, audit, getSettings: async () => settings, emit: (e) => timeline.push(e) });
    let accepted: boolean | undefined;
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        queueMicrotask(() => {
          clock = e.approval.expiresAt; // the worker was suspended past the deadline
          accepted = approvals.resolve(e.approval.id, true);
        });
      }
    });
    const r = await click();
    expect(accepted).toBe(false);
    expect(r.error).toMatchObject({ code: 'APPROVAL_REJECTED', message: expect.stringMatching(/timed out/) });
    expect(content.calls.map((c) => c.type)).not.toContain('perform');
    expect(approvals.list()).toHaveLength(0);
  });

  it('navigation approvals only need the tab to still exist', async () => {
    settings.executionMode = 'assisted';
    approveAfter(() => (tabs.tabs.get(1)!.url = 'https://example.com/moved'));
    const r = await controller.executeAction({ type: 'navigate', url: 'https://example.org/' }, { initiator: 'agent' });
    expect(r.success).toBe(true);
  });
});

describe('waitFor across a navigation: the page is replaced before it answers', () => {
  const closed = () => new Error('A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received');
  const wait = { type: 'waitFor', tabId: 1, condition: { kind: 'text', text: 'Contact us' }, timeoutMs: 1_000 } as const;
  const setUrl = (url: string, status: 'loading' | 'complete' = 'complete') => Object.assign(tabs.tabs.get(1)!, { url, status });
  const waits = () => content.calls.filter((c) => c.type === 'waitFor');

  it('asks the new page again with the time that is left', async () => {
    content.handlers.waitFor = async () => {
      if (waits().length > 1) return { satisfied: true, elapsedMs: 5 };
      await new Promise((r) => setTimeout(r, 60));
      setUrl('https://example.com/contact', 'loading');
      throw closed();
    };
    const r = await controller.executeAction(wait, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified' } });
    expect(waits()).toHaveLength(2);
    expect((waits()[1]!.body as { timeoutMs: number }).timeoutMs).toBeLessThanOrEqual(945);
    // The whole wait is reported, not only the part on the new page.
    expect((r.result as { elapsedMs: number }).elapsedMs).toBeGreaterThanOrEqual(55);
  });

  it('checks the policy for the new address first: a blocked site is not read', async () => {
    settings.domainPolicy.block = ['blocked.example'];
    content.handlers.waitFor = () => {
      setUrl('https://blocked.example/');
      throw closed();
    };
    const r = await controller.executeAction(wait, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect(waits()).toHaveLength(1);
    expect(audit.entries[0]).toMatchObject({ outcome: 'blocked', origin: 'https://blocked.example' });
  });

  it('stops at the deadline, at a closed tab, at a page that cannot be read, and never retries an ordinary failure', async () => {
    content.handlers.waitFor = () => {
      throw closed();
    };
    const t0 = Date.now();
    expect((await controller.executeAction({ ...wait, timeoutMs: 250 }, { initiator: 'agent' })).error?.code).toBe('TIMEOUT');
    expect(Date.now() - t0).toBeLessThan(1_000);

    // An error page: complete, and the content script cannot run there.
    content.calls.length = 0;
    content.handlers.waitFor = () => {
      throw new AgentError('CONTENT_SCRIPT_UNAVAILABLE', 'Frame with ID 0 is showing error page', true);
    };
    expect((await controller.executeAction({ ...wait, timeoutMs: 60_000 }, { initiator: 'agent' })).error?.code).toBe('CONTENT_SCRIPT_UNAVAILABLE');
    expect(waits().length).toBeLessThanOrEqual(3);

    content.calls.length = 0;
    content.handlers.waitFor = () => {
      throw new AgentError('TIMEOUT', 'waitFor text timed out', true);
    };
    expect((await controller.executeAction(wait, { initiator: 'agent' })).error?.code).toBe('TIMEOUT');
    expect(waits()).toHaveLength(1);

    content.calls.length = 0;
    content.handlers.waitFor = () => {
      tabs.tabs.delete(1);
      throw closed();
    };
    expect((await controller.executeAction(wait, { initiator: 'agent' })).error?.code).toBe('TAB_NOT_FOUND');
    expect(waits()).toHaveLength(1);
  });
});
