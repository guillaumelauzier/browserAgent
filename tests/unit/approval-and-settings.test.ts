import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { SettingsStore, type KeyValueArea } from '../../src/storage/settings/SettingsStore';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';
import { redact } from '../../src/shared/logging/logger';

afterEach(() => vi.useRealTimers());

const req = { action: { type: 'click' as const, target: { name: 'Delete' } }, summary: 'Click Delete', reasons: ['x'] };

describe('ApprovalManager', () => {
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
});

describe('logger redaction', () => {
  it('redacts secret-looking keys recursively', () => {
    expect(redact({ apiKey: 'sk-1', nested: { Authorization: 'Bearer x', ok: 1 } })).toEqual({ apiKey: '[redacted]', nested: { Authorization: '[redacted]', ok: 1 } });
  });
});
