/**
 * PERF-08 (#174): the controller marks an action the owner approved (`approved: true`), so the agent sends its next
 * decision the full page view. A routine action, a rejected one and a blocked one carry no mark. Synthetic page only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types/settings';
import { FakeContent, FakeNavigation, FakeTabs, element, fakeScreenshots } from './fakes';

let content: FakeContent;
let approvals: ApprovalManager;
let settings: Settings;
let controller: BrowserController;

beforeEach(() => {
  const tabs = new FakeTabs();
  content = new FakeContent({
    resolve: () => element(),
    perform: () => ({ verification: { status: 'verified', evidence: ['target state changed'] }, target: element() }),
    snapshot: () => ({ url: '', title: '', documentId: 'd', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: [], truncated: 0, frames: [], headings: [] }),
    extractText: () => ({ text: 'Synthetic text', truncated: false }),
  });
  approvals = new ApprovalManager();
  settings = structuredClone(DEFAULT_SETTINGS);
  controller = new BrowserController({ tabs, navigation: new FakeNavigation(tabs), content, screenshots: fakeScreenshots, approvals, audit: new MemoryAuditLog(), getSettings: async () => settings, emit: () => undefined });
});

const answer = (ok: boolean) =>
  approvals.onChange((e) => {
    if (e.type === 'requested') queueMicrotask(() => approvals.resolve(e.approval.id, ok));
  });

describe('ActionResult.approved (PERF-08 fresh view after an approval)', () => {
  it('an approved action that ran is marked approved', async () => {
    content.handlers.resolve = () => element({ name: 'Delete synthetic draft' });
    answer(true);
    const r = await controller.executeAction({ type: 'click', target: { name: 'Delete synthetic draft' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: true, approved: true });
  });

  it('a routine action needs no approval and carries no mark', async () => {
    const r = await controller.executeAction({ type: 'click', target: { role: 'button', name: 'Next' } }, { initiator: 'agent' });
    expect(r.success).toBe(true);
    expect('approved' in r).toBe(false);
  });

  it('a rejected approval fails without the mark (the failure itself sends the full view)', async () => {
    content.handlers.resolve = () => element({ name: 'Send synthetic message' });
    answer(false);
    const r = await controller.executeAction({ type: 'click', target: { name: 'Send synthetic message' } }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'APPROVAL_REJECTED' } });
    expect('approved' in r).toBe(false);
  });

  it('a manual-only site is still refused before anything else (LinkedIn safeguard unchanged)', async () => {
    const r = await controller.executeAction({ type: 'navigate', url: 'https://www.linkedin.com/in/synthetic-example/' }, { initiator: 'agent' });
    expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });
    expect('approved' in r).toBe(false);
    expect(content.calls).toHaveLength(0);
  });
});
