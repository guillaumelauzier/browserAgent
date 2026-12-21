/**
 * #157 background alerts: focus follows the setting, the system notification
 * appears only when enabled and permitted and names the host only, and the
 * check alarm runs only while a task waits.
 */
import { describe, expect, it } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import { VERIFICATION_ALARM, VerificationService } from '../../src/background/verification';
import { DEFAULT_SETTINGS, mergeSettings, type SettingsPatch } from '../../src/shared/types/settings';

const waiting = (id = 't1'): TaskRecord =>
  ({ id, status: 'awaiting_user', pending: { kind: 'verification', tabId: 7, origin: 'https://shop.example.test', challenge: 'hcaptcha', detectedAt: 0, checks: 0 } }) as unknown as TaskRecord;

function harness(patch: SettingsPatch = {}, o: { permitted?: boolean; tab?: { url: string; pendingUrl?: string } } = {}) {
  const calls: string[] = [];
  const notes: { id: string; opts: { title: string; message: string; silent?: boolean } }[] = [];
  let ids: string[] = ['t1'];
  const checked: string[] = [];
  const svc = new VerificationService({
    tabs: { get: async () => ({ windowId: 3, ...o.tab }), update: async (id) => void calls.push(`tab:${id}`) },
    windows: { update: async (id) => void calls.push(`window:${id}`) },
    notifications: async () =>
      o.permitted === false
        ? undefined
        : {
            create: async (id, opts) => void notes.push({ id, opts }),
            clear: async (id) => void calls.push(`clear:${id}`),
          },
    alarms: { create: (n) => void calls.push(`alarm:${n}`), clear: async (n) => void calls.push(`unalarm:${n}`) },
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, patch),
    orchestrator: {
      verificationTaskIds: async () => ids,
      checkVerification: async (id) => (checked.push(id), waiting(id)),
      get: async (id) => waiting(id),
    },
  });
  return { svc, calls, notes, checked, setIds: (x: string[]) => (ids = x) };
}

describe('#157 verification alerts', () => {
  it('focuses the tab and window by default; no system notification unless enabled', async () => {
    const h = harness();
    await h.svc.onVerification(waiting(), 'required');
    expect(h.calls).toEqual(['tab:7', 'window:3', `alarm:${VERIFICATION_ALARM}`]);
    expect(h.notes).toEqual([]);
    expect(h.svc.pendingCount()).toBe(1);
  });

  it('focus off: the tab is left alone', async () => {
    const h = harness({ humanVerification: { focusTab: false } });
    await h.svc.onVerification(waiting(), 'required');
    expect(h.calls.filter((c) => c.startsWith('tab:') || c.startsWith('window:'))).toEqual([]);
  });

  it('checks the focus preference and the exact research tab address immediately before foregrounding it', async () => {
    const url = 'https://provider.example.test/synthetic-challenge';
    const moved = 'https://unrelated.example.test/';
    const valid = harness({}, { tab: { url } });
    await valid.svc.focusResearchTab(19, url);
    expect(valid.calls).toEqual(['tab:19', 'window:3']);

    for (const h of [
      harness({ humanVerification: { focusTab: false } }, { tab: { url } }),
      harness({}, { tab: { url: moved } }),
      harness({}, { tab: { url, pendingUrl: moved } }),
    ]) {
      await h.svc.focusResearchTab(19, url);
      expect(h.calls).toEqual([]);
    }
  });

  it('system notification: host only, sound per setting, nothing without the permission', async () => {
    const h = harness({ humanVerification: { systemNotification: true, sound: false } });
    await h.svc.onVerification(waiting(), 'required');
    expect(h.notes).toHaveLength(1);
    expect(h.notes[0]!.opts.title).toBe('Human verification required');
    expect(h.notes[0]!.opts.message).toMatch(/^shop\.example\.test is asking/);
    expect(h.notes[0]!.opts.message).not.toMatch(/https:|checkout|\//);
    expect(h.notes[0]!.opts.silent).toBe(true);
    expect(VerificationService.taskIdOfNotification(h.notes[0]!.id)).toBe('t1');

    const loud = harness({ humanVerification: { systemNotification: true, sound: true } });
    await loud.svc.onVerification(waiting(), 'required');
    expect(loud.notes[0]!.opts.silent).toBe(false);

    const denied = harness({ humanVerification: { systemNotification: true } }, { permitted: false });
    await denied.svc.onVerification(waiting(), 'required');
    expect(denied.notes).toEqual([]);
  });

  it('checks waiting tasks, only those on a loaded tab, and stops the alarm when none wait', async () => {
    const h = harness();
    await h.svc.checkAll(99);
    expect(h.checked).toEqual([]);
    await h.svc.checkAll(7);
    expect(h.checked).toEqual(['t1']);
    h.setIds([]);
    await h.svc.onVerification(waiting(), 'cleared');
    expect(h.calls).toContain('clear:bia-verify-t1');
    expect(h.calls).toContain(`unalarm:${VERIFICATION_ALARM}`);
    expect(h.svc.pendingCount()).toBe(0);
  });
});
