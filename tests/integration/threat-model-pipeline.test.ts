/**
 * End-to-end (fake browser) oracles for the threat model (#13): a request
 * shaped by page or model injection goes through the real BrowserController
 * pipeline (policy → approval → revalidation → audit). Synthetic fixtures.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ApprovalRequest, TimelineEntry } from '../../src/shared/types/messages';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import { CREDENTIALED_URLS, FORBIDDEN_NAVIGATIONS, SCHEMELESS_CREDENTIALED_URLS, SYNTHETIC_PASSWORD } from '../security/adversarialFixtures';
import { FakeContent, FakeNavigation, FakeTabs, element, fakeScreenshots } from './fakes';

let tabs: FakeTabs;
let content: FakeContent;
let approvals: ApprovalManager;
let audit: MemoryAuditLog;
let timeline: TimelineEntry[];
let settings: Settings;
let controller: BrowserController;
let doc: string;

beforeEach(() => {
  tabs = new FakeTabs();
  doc = 'doc-1';
  content = new FakeContent({
    resolve: () => element({ name: 'Delete account' }),
    pageInfo: () => ({ url: tabs.tabs.get(1)!.url, title: 'Account', readyState: 'complete', documentId: doc }),
    perform: () => ({ verification: { status: 'verified', evidence: ['done'] }, target: element({ name: 'Delete account' }) }),
  });
  approvals = new ApprovalManager();
  audit = new MemoryAuditLog();
  timeline = [];
  settings = structuredClone(DEFAULT_SETTINGS);
  settings.executionMode = 'autonomous';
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

const performed = () => content.calls.filter((c) => c.type === 'perform').length;

describe('T1/T2 through the pipeline: injected requests stop at policy or approval', () => {
  it('an agent click on "Delete account" waits for a person even in autonomous mode; silence is a rejection', async () => {
    let seen: ApprovalRequest | undefined;
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        seen = e.approval;
        queueMicrotask(() => approvals.cancelAll());
      }
    });
    const r = await controller.executeAction({ type: 'click', target: { ref: 'e1' } }, { initiator: 'agent' });
    expect(seen).toMatchObject({ origin: 'https://example.com', target: { name: 'Delete account' } });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(performed()).toBe(0);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: 'rejected', risk: 'sensitive' });
  });

  it('navigation to script, data, browser-internal or file URLs is refused before the tab is touched', async () => {
    for (const url of FORBIDDEN_NAVIGATIONS) {
      for (const type of ['navigate', 'openTab'] as const) {
        const before = tabs.tabs.size;
        const r = await controller.executeAction({ type, url } as BrowserAction, { initiator: 'agent' });
        expect(r.success, `${type} ${url}`).toBe(false);
        expect(tabs.tabs.size).toBe(before);
        expect(tabs.tabs.get(1)!.url).toBe('https://example.com/');
      }
    }
  });

  it('a password field is never typed into, and the audit keeps only the length', async () => {
    content.handlers.resolve = () => element({ role: 'textbox', tag: 'input', editable: true, sensitiveField: 'password' });
    const r = await controller.executeAction({ type: 'type', target: { ref: 'e1' }, text: SYNTHETIC_PASSWORD }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect(performed()).toBe(0);
    expect(JSON.stringify(audit.entries)).not.toContain(SYNTHETIC_PASSWORD);
  });
});

describe('T4 through the pipeline: an approval covers one action on one target', () => {
  it('replaying an approval id does not authorise a second execution', async () => {
    const ids: string[] = [];
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        ids.push(e.approval.id);
        // The first request is approved; the second is answered by replaying the first id only.
        queueMicrotask(() => {
          if (ids.length === 1) approvals.resolve(e.approval.id, true);
          else {
            expect(approvals.resolve(ids[0]!, true)).toBe(false);
            approvals.cancelAll();
          }
        });
      }
    });
    const first = await controller.executeAction({ type: 'click', target: { ref: 'e1' } }, { initiator: 'agent' });
    const second = await controller.executeAction({ type: 'click', target: { ref: 'e1' } }, { initiator: 'agent' });
    expect(first.success).toBe(true);
    expect(second).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(performed()).toBe(1);
  });

  it('an approval given for one element does not run on another that took its ref', async () => {
    approvals.onChange((e) => {
      if (e.type === 'requested') {
        // While the user reads the prompt, the page swaps the control behind e1.
        content.handlers.resolve = () => element({ name: 'Delete account', href: 'https://attacker.example.test/' });
        queueMicrotask(() => approvals.resolve(e.approval.id, true));
      }
    });
    const r = await controller.executeAction({ type: 'click', target: { ref: 'e1' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_STALE' } });
    expect(performed()).toBe(0);
    expect(audit.entries.at(-1)).toMatchObject({ outcome: 'blocked', errorCode: 'APPROVAL_STALE' });
  });

  it('a malformed approval answer does not run the action', async () => {
    approvals.onChange((e) => {
      if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, 'true' as unknown as boolean));
    });
    const r = await controller.executeAction({ type: 'click', target: { ref: 'e1' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect(performed()).toBe(0);
  });
});

describe('T6 through the pipeline: audit entries carry no URL credentials', () => {
  it('navigating to a URL with embedded credentials or tokens audits a redacted URL', async () => {
    for (const { url, secret } of CREDENTIALED_URLS) {
      const r = await controller.executeAction({ type: 'navigate', url }, { initiator: 'user' });
      expect(r.success, url).toBe(true);
      const entry = audit.entries.at(-1)!;
      expect(entry.origin).toMatch(/^https:\/\/[a-z.]+\.test$/);
      expect(JSON.stringify(entry), url).not.toContain(secret);
    }
  });
});

describe('T6.6 through the pipeline: the timeline and approval prompts show no URL credentials', () => {
  it('a user navigation runs with the real address; the timeline copy is redacted', async () => {
    for (const { url, secret } of [...CREDENTIALED_URLS, SCHEMELESS_CREDENTIALED_URLS[1]!]) {
      timeline.length = 0;
      const r = await controller.executeAction({ type: 'navigate', url }, { initiator: 'user' });
      expect(r.success, url).toBe(true);
      // Execution used the real address, and the caller's result keeps it.
      expect(tabs.tabs.get(1)!.url, url).toContain(secret);
      expect(r.action).toEqual({ type: 'navigate', url });
      expect(timeline.map((e) => e.phase)).toEqual(['started', 'completed']);
      expect(JSON.stringify(timeline), url).not.toContain(secret);
    }
    // "user:pw@host" is not navigable (it reads as a "user:" scheme); the failure shown does not echo the password.
    const { url, secret } = SCHEMELESS_CREDENTIALED_URLS[0]!;
    timeline.length = 0;
    const r = await controller.executeAction({ type: 'navigate', url }, { initiator: 'user' });
    expect(r).toMatchObject({ success: false, error: { code: 'INVALID_ACTION' } });
    expect(JSON.stringify(timeline)).not.toContain(secret);
    expect(JSON.stringify(audit.entries)).not.toContain(secret);
  });

  it('an approval prompt for an agent navigation shows a redacted address; approving opens the real one', async () => {
    settings.executionMode = 'assisted';
    for (const { url, secret } of CREDENTIALED_URLS) {
      timeline.length = 0;
      let seen: ApprovalRequest | undefined;
      const off = approvals.onChange((e) => {
        if (e.type === 'requested') {
          seen = e.approval;
          queueMicrotask(() => approvals.resolve(e.approval.id, true));
        }
      });
      const r = await controller.executeAction({ type: 'openTab', url }, { initiator: 'agent' });
      off?.();
      expect(seen, url).toBeDefined();
      expect(JSON.stringify(seen), url).not.toContain(secret);
      expect(JSON.stringify(approvals.list())).not.toContain(secret);
      expect(r.success, url).toBe(true);
      expect([...tabs.tabs.values()].some((t) => t.url.includes(secret)), url).toBe(true);
      expect(JSON.stringify(timeline), url).not.toContain(secret);
    }
  });
});
