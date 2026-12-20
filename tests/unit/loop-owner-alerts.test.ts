import { describe, expect, it } from 'vitest';
import { ALERT_WINDOW_MS, OwnerAlertPrefsStore, OwnerAlerts, alertKindsOf, alertName, alertText, isOwnerAlertId } from '../../src/research/loop/ownerAlerts';
import type { LoopProject } from '../../src/research/loop/types';

// Synthetic fixtures only.
const T0 = 1_000_000;
function loop(id: string, over: Partial<LoopProject> = {}): LoopProject {
  return {
    id,
    config: { projectName: 'Synthetic study', coordinatorUrl: 'https://chatgpt.com/c/fixture-alert', agents: { perplexity: { role: 'r', enabled: true }, gemini: { role: 'r', enabled: true } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 1 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
    status: 'running',
    phase: 'researching',
    sessionChecks: {},
    tabs: {},
    corrections: 0,
    autoContinue: false,
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
}

function memoryArea() {
  const m: Record<string, unknown> = {};
  return { get: async (k: string) => (k in m ? { [k]: structuredClone(m[k]) } : {}), set: async (o: Record<string, unknown>) => void Object.assign(m, structuredClone(o)) };
}

function setup(named: string[] = []) {
  let now = T0;
  const shown: { id: string; title: string; message: string }[] = [];
  const alerts = new OwnerAlerts({ now: () => now, prefs: async () => ({ notifyWithName: named }), notifications: { create: async (id, o) => void shown.push({ id, ...o }) } });
  return { alerts, shown, advance: (ms: number) => (now += ms) };
}

describe('owner alerts', () => {
  it('classifies the states the owner is alerted about', () => {
    expect(alertKindsOf(loop('a'))).toEqual([]);
    expect(alertKindsOf(loop('a', { status: 'awaiting_user', blockedReason: 'x' }))).toEqual(['needs_owner']);
    expect(alertKindsOf(loop('a', { status: 'paused', blockedReason: 'x' }))).toEqual(['needs_owner']);
    expect(alertKindsOf(loop('a', { status: 'paused' }))).toEqual([]);
    expect(alertKindsOf(loop('a', { status: 'awaiting_user', proposed: { warnings: [] } }))).toEqual(['approval_waiting']);
    expect(alertKindsOf(loop('a', { coordinatorProposal: { at: T0, evidence: 'e' } }))).toEqual(['rollover_approval']);
    expect(alertKindsOf(loop('a', { status: 'completed' }))).toEqual(['research_complete']);
  });

  it('alerts once when a state is entered, with generic text and no name by default', async () => {
    const { alerts, shown } = setup();
    expect(await alerts.observe(loop('a'))).toEqual([]);
    expect(await alerts.observe(loop('a', { status: 'awaiting_user', blockedReason: 'Sign in at https://gemini.google.com/app/fixture-x' }))).toEqual(['needs_owner']);
    expect(await alerts.observe(loop('a', { status: 'awaiting_user', blockedReason: 'still' }))).toEqual([]);
    expect(shown).toEqual([{ id: 'bia-loop-alert-1', title: 'A research loop needs you', message: 'Open the Loop page in the side panel to see what it waits for.' }]);
    const text = JSON.stringify(shown);
    expect(text).not.toMatch(/https?:|fixture|Synthetic study|chatgpt/);
    expect(isOwnerAlertId(shown[0]!.id)).toBe(true);
  });

  it('rate-limits to one alert per loop and kind every five minutes', async () => {
    const { alerts, shown, advance } = setup();
    const waiting = loop('a', { status: 'awaiting_user', blockedReason: 'x' });
    await alerts.observe(waiting);
    await alerts.observe(loop('a'));
    advance(60_000);
    expect(await alerts.observe(waiting)).toEqual([]);
    // Another loop is not held back.
    expect(await alerts.observe(loop('b', { status: 'awaiting_user', blockedReason: 'x' }))).toEqual(['needs_owner']);
    await alerts.observe(loop('a'));
    advance(ALERT_WINDOW_MS);
    expect(await alerts.observe(waiting)).toEqual(['needs_owner']);
    expect(shown).toHaveLength(3);
  });

  it('does not repeat states present when the worker started', async () => {
    const { alerts, shown } = setup();
    alerts.prime([loop('a', { status: 'completed' })]);
    expect(await alerts.observe(loop('a', { status: 'completed' }))).toEqual([]);
    expect(shown).toEqual([]);
  });

  it('names the project only with the per-project opt-in, sanitized', async () => {
    const { alerts, shown } = setup(['a']);
    await alerts.observe(loop('a', { status: 'completed', config: { ...loop('a').config, projectName: 'Synthetic https://x.test/abc study' } }));
    await alerts.observe(loop('b', { status: 'completed' }));
    expect(shown.map((s) => s.message)).toEqual(['Project "Synthetic study". A research loop finished. Review the deliverables in the side panel.', 'A research loop finished. Review the deliverables in the side panel.']);
    expect(alertName('fixtureConversationId0123456789 Plain')).toBe('Plain');
    expect(alertName('a@b.test')).toBeUndefined();
    expect(alertText('approval_waiting')).toEqual({ title: 'An approval is waiting', message: 'A research loop waits for your approval in the side panel.' });
  });

  it('announces an emergency stop that stopped something', async () => {
    const { alerts, shown } = setup();
    expect(await alerts.emergencyStop({ stopped: [] })).toBe(false);
    expect(await alerts.emergencyStop({ stopped: ['a', 'b'] })).toBe(true);
    expect(shown.map((s) => s.title)).toEqual(['Emergency stop done']);
  });

  it('works without the notifications API (records only)', async () => {
    const alerts = new OwnerAlerts({ now: () => T0, prefs: async () => ({ notifyWithName: [] }) });
    expect(await alerts.observe(loop('a', { status: 'completed' }))).toEqual(['research_complete']);
    expect(alerts.sent.map((s) => s.kind)).toEqual(['research_complete']);
  });

  it('stores the opt-in locally and validates project IDs', async () => {
    const store = new OwnerAlertPrefsStore(memoryArea());
    expect(await store.get()).toEqual({ notifyWithName: [] });
    expect(await store.setNotifyWithName('loop-a', true)).toEqual({ notifyWithName: ['loop-a'] });
    expect(await store.setNotifyWithName('loop-a', true)).toEqual({ notifyWithName: ['loop-a'] });
    expect(await store.setNotifyWithName('loop-a', false)).toEqual({ notifyWithName: [] });
    await expect(store.setNotifyWithName('bad id/with slash', true)).rejects.toThrow();
  });
});
