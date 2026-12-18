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
    expect((content.calls[3]!.body as { target: unknown }).target).toEqual({ ref: 'e1' });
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
