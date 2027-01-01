import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { SettingsStore, type KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { redact } from '../../src/shared/logging/logger';

afterEach(() => vi.useRealTimers());

const req = { action: { type: 'click' as const, target: { name: 'Delete' } }, summary: 'Click Delete', reasons: ['x'] };

describe('ApprovalManager', () => {
  it('cancels only the approval associated with a stopped workflow action', async () => {
    const manager = new ApprovalManager();
    const controller = new AbortController();
    const input = { action: { type: 'closeTab' } as const, summary: 'Synthetic action', reasons: ['Owner approval'] };
    const workflow = manager.request(input, 1000, controller.signal);
    const other = manager.request(input, 1000);
    controller.abort();
    expect(await workflow.outcome).toEqual({ approved: false, reason: 'cancelled' });
    expect(manager.list().map((request) => request.id)).toEqual([other.id]);
    expect(manager.resolve(workflow.id, true)).toBe(false);
    expect(manager.resolve(other.id, true)).toBe(true);
    expect(await other.outcome).toEqual({ approved: true, reason: 'approved' });
    const preCancelled = manager.request(input, 1000, controller.signal);
    expect(await preCancelled.outcome).toEqual({ approved: false, reason: 'cancelled' });
    expect(manager.list()).toEqual([]);
  });

  it('resolves approve/reject and emits events', async () => {
    const m = new ApprovalManager();
    const events: string[] = [];
    m.onChange((e) => events.push(e.type));
    const a = m.request(req, 10_000);
    expect(m.list()).toHaveLength(1);
    expect(m.resolve(a.id, true)).toBe(true);
    await expect(a.outcome).resolves.toEqual({ approved: true, reason: 'approved' });
    expect(m.resolve(a.id, false)).toBe(false); // already settled
    const b = m.request(req, 10_000);
    m.resolve(b.id, false);
    await expect(b.outcome).resolves.toMatchObject({ approved: false, reason: 'rejected' });
    expect(events).toEqual(['requested', 'resolved', 'requested', 'resolved']);
  });

  it('treats silence as rejection', async () => {
    vi.useFakeTimers();
    const m = new ApprovalManager();
    const a = m.request(req, 1000);
    vi.advanceTimersByTime(1001);
    await expect(a.outcome).resolves.toEqual({ approved: false, reason: 'timeout' });
    expect(m.list()).toHaveLength(0);
  });

  it('refuses answers at or after the deadline even when the timer is late (#24)', async () => {
    let now = 0;
    const m = new ApprovalManager(() => now);
    const a = m.request(req, 1000);
    now = 999;
    const b = m.request(req, 1000); // expires at 1999
    now = 1000;
    expect(m.resolve(a.id, true)).toBe(false);
    await expect(a.outcome).resolves.toEqual({ approved: false, reason: 'timeout' });
    expect(m.resolve(b.id, true)).toBe(true);
    await expect(b.outcome).resolves.toEqual({ approved: true, reason: 'approved' });
  });

  it('lists only live requests and settles overdue ones as timeouts', async () => {
    let now = 0;
    const m = new ApprovalManager(() => now);
    const events: string[] = [];
    m.onChange((e) => events.push(e.type === 'resolved' ? `resolved:${e.approved}` : e.type));
    const a = m.request(req, 500);
    m.request(req, 5000);
    now = 600;
    expect(m.list()).toHaveLength(1);
    await expect(a.outcome).resolves.toMatchObject({ reason: 'timeout' });
    expect(events).toEqual(['requested', 'requested', 'resolved:false']);
    expect(m.expireDue()).toBe(0);
  });
});

function memoryArea(): KeyValueArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  return { data, get: async (k) => (k in data ? { [k]: data[k] } : {}), set: async (items) => void Object.assign(data, items) };
}

describe('SettingsStore', () => {
  it('returns defaults, merges nested patches and sanitises input', async () => {
    const area = memoryArea();
    const store = new SettingsStore(area);
    expect(await store.get()).toEqual(DEFAULT_SETTINGS);
    const s = await store.update({ domainPolicy: { block: [' Evil.com ', 'evil.com', ''] }, approvalTimeoutMs: 5 });
    expect(s.domainPolicy).toEqual({ mode: 'open', allow: [], block: ['evil.com'] });
    expect(s.approvalTimeoutMs).toBe(10_000);
    const fresh = new SettingsStore(area);
    expect((await fresh.get()).domainPolicy.block).toEqual(['evil.com']);
  });

  it('human verification (#157): focus and auto-resume on by default, notification and sound only on an explicit true', async () => {
    const store = new SettingsStore(memoryArea());
    expect((await store.get()).humanVerification).toEqual({ focusTab: true, systemNotification: false, sound: false, autoResume: true });
    const s = await store.update({ humanVerification: { systemNotification: 'yes' as unknown as boolean, focusTab: false } });
    expect(s.humanVerification).toEqual({ focusTab: false, systemNotification: false, sound: false, autoResume: true });
    expect((await store.update({ humanVerification: { systemNotification: true, sound: true } })).humanVerification).toMatchObject({ systemNotification: true, sound: true });
  });
});

describe('logger redaction', () => {
  it('redacts secret-looking keys recursively', () => {
    expect(redact({ apiKey: 'sk-1', nested: { Authorization: 'Bearer x', ok: 1 } })).toEqual({ apiKey: '[redacted]', nested: { Authorization: '[redacted]', ok: 1 } });
  });
});
