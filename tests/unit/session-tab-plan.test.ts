import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_TAB_PREFERENCES as prefs, planSessionTabs, type ConfiguredSessionTab } from '../../src/research/loop/SessionTabPlan';

const roster = (count = 4): ConfiguredSessionTab[] => [
  { projectId: 'fixture-project', sessionId: 'coordinator', platform: 'chatgpt', url: 'https://chatgpt.com/c/fixture-coordinator', enabled: true },
  ...Array.from({ length: count }, (_, i): ConfiguredSessionTab => ({ projectId: 'fixture-project', sessionId: 'p-' + i, platform: 'perplexity', url: 'https://www.perplexity.ai/search/fixture-p-' + i, enabled: true })),
  ...Array.from({ length: count }, (_, i): ConfiguredSessionTab => ({ projectId: 'fixture-project', sessionId: 'g-' + i, platform: 'gemini', url: 'https://gemini.google.com/app/fixture-g-' + i, enabled: true })),
];

describe('session tab preflight', () => {
  it('plans nine background tabs without authorizing research', () => {
    const result = planSessionTabs(roster(), [], prefs, 9);
    expect(result.ok && result.actions.length).toBe(9);
    expect(result.ok && result.actions.every(a => a.kind === 'open' && !a.active)).toBe(true);
    expect(prefs.startAuthorizedResearch).toBe(false);
  });
  it('supports expanded pools', () => {
    const result = planSessionTabs(roster(10), [], prefs, 21);
    expect(result.ok && result.actions.length).toBe(21);
  });
  it('reuses exact existing conversations', () => {
    const sessions = roster();
    const result = planSessionTabs(sessions, [{ id: 7, url: sessions[0].url }], prefs, 8);
    expect(result.ok && result.actions[0]).toEqual({ kind: 'reuse', projectId: 'fixture-project', sessionId: 'coordinator', tabId: 7 });
  });
  it('rejects duplicate conversations across projects', () => {
    const sessions = roster();
    expect(planSessionTabs([...sessions, { ...sessions[0], projectId: 'other' }], [], prefs, 20).ok).toBe(false);
  });
  it('rejects invalid destinations and budgets', () => {
    expect(planSessionTabs([{ ...roster()[0], url: 'https://example.invalid/c/fixture' }], [], prefs, 9).ok).toBe(false);
    expect(planSessionTabs(roster(), [], prefs, 8).ok).toBe(false);
  });
  it('skips disabled and archived sessions', () => {
    const sessions = roster();
    sessions[1].enabled = false;
    sessions[2].archived = true;
    const result = planSessionTabs(sessions, [], prefs, 7);
    expect(result.ok && result.actions.length).toBe(7);
  });
  it('refuses ambiguous existing tabs', () => {
    const sessions = roster();
    expect(planSessionTabs(sessions, [{ id: 1, url: sessions[0].url }, { id: 2, url: sessions[0].url }], prefs, 9).ok).toBe(false);
  });
});
