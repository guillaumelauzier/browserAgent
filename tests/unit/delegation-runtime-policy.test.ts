/**
 * M10 rollout gate 4 (issue #11): the setting, the delegate_task tool and the
 * runtime audit of `checkInvariants`. Synthetic fixtures only.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/agent/multi/invariants', () => ({
  // A forced violation that quotes a token-shaped URL: it must reach the audit log redacted.
  checkInvariants: () => ['task_root0000: synthetic violation at https://synthetic.example/cb?access_token=Synthetic0000Token'],
}));

import { DelegationService, classifyHelperError, effectOf, scopeForTask } from '../../src/agent/multi/DelegationService';
import { IndexedDbDelegationLogStore, openDelegationDatabase } from '../../src/agent/multi/durableLog';
import { delegationLabel } from '../../src/agent/orchestrator/delegationRuntime';
import { DELEGATE_TOOL, parseDecision, toolsFor } from '../../src/agent/tools/browserTools';
import { redactUrlsInText } from '../../src/security/audit/AuditLog';
import type { AuditEntry } from '../../src/shared/types/messages';
import { AgentError } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { sanitize } from '../../src/storage/settings/SettingsStore';

describe('agent.delegation.enabled', () => {
  it('is off by default and unless literally true', () => {
    expect(DEFAULT_SETTINGS.agent.delegation).toBeUndefined();
    expect(sanitize(DEFAULT_SETTINGS).agent.delegation).toBeUndefined();
    for (const enabled of ['true', 1, null, false, {}] as unknown[]) {
      expect(sanitize(mergeSettings(DEFAULT_SETTINGS, { agent: { delegation: { enabled } as never } })).agent.delegation).toBeUndefined();
    }
    expect(sanitize(mergeSettings(DEFAULT_SETTINGS, { agent: { delegation: { enabled: true } } })).agent.delegation).toEqual({ enabled: true });
  });
});

describe('delegate_task tool', () => {
  it('is offered only to coordinators in act steps', () => {
    expect(toolsFor('act').map((t) => t.name)).not.toContain('delegate_task');
    expect(toolsFor('condition', { delegate: true }).map((t) => t.name)).not.toContain('delegate_task');
    expect(toolsFor('act', { delegate: true }).map((t) => t.name)).toContain('delegate_task');
  });

  it('accepts only reader/writer and a bounded instruction; the model cannot set budgets, labels or grants', () => {
    const call = (args: Record<string, unknown>) => parseDecision({ id: 't', name: 'delegate_task', arguments: JSON.stringify(args) }, [DELEGATE_TOOL]);
    expect(call({ role: 'reader', instruction: ' Read the synthetic value ' })).toEqual({ kind: 'delegate', role: 'reader', instruction: 'Read the synthetic value', required: false });
    expect(call({ role: 'writer', instruction: 'x', required: true, reason: 'r' })).toEqual({ kind: 'delegate', role: 'writer', instruction: 'x', required: true, reason: 'r' });
    expect(() => call({ role: 'coordinator', instruction: 'x' })).toThrow('reader');
    expect(() => call({ role: 'researcher', instruction: 'x' })).toThrow('reader');
    expect(() => call({ role: 'reader', instruction: 'x'.repeat(2001) })).toThrow('too long');
    expect(() => call({ role: 'reader', instruction: 'x', budget: 1000 })).not.toThrow(); // ignored: budgets are code-owned
    expect(call({ role: 'reader', instruction: 'x', budget: 1000 })).not.toHaveProperty('budget');
    expect(() => parseDecision({ id: 't', name: 'delegate_task', arguments: '{}' }, toolsFor('act'))).toThrow('not available');
  });

  it('labels are code-assigned: same step, role and instruction give the same label, within the label syntax', () => {
    const a = delegationLabel('s3[1]/s3a', 'writer', 'Click  Save');
    expect(a).toBe(delegationLabel('s3[1]/s3a', 'writer', 'click save'));
    expect(a).not.toBe(delegationLabel('s3[1]/s3a', 'reader', 'click save'));
    expect(a).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
  });
});

describe('runtime policy helpers', () => {
  it('classifies helper errors with the M8 taxonomy', () => {
    expect(classifyHelperError(new AgentError('BUDGET_EXCEEDED', 'used up', false))).toMatchObject({ class: 'budget', effect: 'none' });
    expect(classifyHelperError(new Error('synthetic'))).toMatchObject({ class: 'internal', effect: 'none' });
    expect(classifyHelperError(new AgentError('MODEL_ERROR', 'x', false, { reason: 'offline' }))).toMatchObject({ class: 'provider_offline' });
  });

  it('treats anything not known to be a read as a page change', () => {
    expect(effectOf({ type: 'extractText' })).toBe('read');
    expect(effectOf({ type: 'click', target: { ref: 'e1' } })).toBe('browser.write');
    expect(effectOf({ type: 'openTab', url: 'https://synthetic.example' })).toBe('browser.write');
  });

  it('cuts the coordinator scope from the task: its tabs and sites, never spend', () => {
    expect(scopeForTask({ id: 'task_x0000', tabId: 2, ownedTabs: [2, 1], mode: 'supervised', allowedDomains: ['synthetic.example'] })).toMatchObject({ tabs: [1, 2], domains: ['synthetic.example'], resources: [], executionMode: 'supervised', effects: ['read', 'browser.write', 'external.write'] });
  });
});

describe('checkInvariants at runtime', () => {
  it('writes violations to the audit log, redacted, without blocking the command', async () => {
    const audit: AuditEntry[] = [];
    const svc = new DelegationService({
      store: () => new IndexedDbDelegationLogStore(() => openDelegationDatabase('delegation-invariant-audit')),
      now: () => 5_000,
      audit: async (e) => void audit.push(e),
      redact: redactUrlsInText,
    });
    const res = await svc.ensureRoot({ id: 'task_root0000', tabId: 1, mode: 'supervised' }, { actions: 10, modelCalls: 10, activeMs: 10_000 });
    expect(res.ok).toBe(true);
    const v = audit.filter((e) => e.errorCode === 'DELEGATION_INVARIANT');
    expect(v.length).toBeGreaterThan(0);
    expect(v[0]).toMatchObject({ actionType: 'delegation', executionId: 'task_root0000', outcome: 'failure', initiator: 'agent' });
    const text = JSON.stringify(v);
    expect(text).toContain('synthetic violation');
    expect(text).not.toContain('Synthetic0000Token');
  });
});
