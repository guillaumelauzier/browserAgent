import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import type { TimelineEntry } from '../../src/shared/types/messages';
import { AgentError } from '../../src/shared/types/results';
import { FakeContent, FakeNavigation, FakeTabs, element, fakeScreenshots } from './fakes';

let tabs: FakeTabs;
let content: FakeContent;
let approvals: ApprovalManager;
let audit: MemoryAuditLog;
let timeline: TimelineEntry[];
let settings: Settings;
let controller: BrowserController;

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
  });
});

describe('BrowserController pipeline', () => {
  it('executes a routine click: resolve → perform pinned to ref → verified result', async () => {
    const r = await controller.executeAction({ type: 'click', target: { role: 'button', name: 'Next' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified' }, target: { ref: 'e1' } });
    expect(content.calls.map((c) => c.type)).toEqual(['resolve', 'perform']);
    expect((content.calls[1]!.body as { action: { target: unknown } }).action.target).toEqual({ ref: 'e1' });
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

  it('rejected approval never performs the action', async () => {
    content.handlers.resolve = () => element({ name: 'Send message' });
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, false));
    });
    const r = await controller.executeAction({ type: 'click', target: { name: 'Send message' } }, { initiator: 'user' });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(content.calls.map((c) => c.type)).toEqual(['resolve']);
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

  it("keeps the agent's raw screenshots out of the timeline, but returns them to the caller", async () => {
    const agent = await controller.executeAction({ type: 'screenshot' }, { initiator: 'agent' });
    expect(agent.result).toMatchObject({ dataUrl: 'data:image/png;base64,AAAA' });
    const done = timeline.find((t) => t.phase === 'completed')!;
    expect(done.result!.result).toEqual({ format: 'png', url: expect.any(String), capturedAt: 0, imageOmitted: true });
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
    expect(content.calls.map((x) => x.type)).toEqual(['hitTest', 'perform']);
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
    expect(content.calls.map((x) => x.type)).toEqual(['hitTest']);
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
