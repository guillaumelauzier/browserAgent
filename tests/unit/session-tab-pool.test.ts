/**
 * Registry → session-tab planner adapter (#66 with #28, #31). Pure; synthetic
 * fixture URLs only.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_TAB_PREFERENCES, ROLLOVER_HOLD_TEXT, planOpenSessions } from '../../src/research/loop/SessionTabPlan';
import { poolSessionTabProject } from '../../src/research/loop/sessionTabPool';
import type { LoopProject } from '../../src/research/loop/types';
import { updateResearcher, type RegistryProject } from '../../src/research/orchestration/registry';
import { T0, chatgptUrl, fixtureProject, geminiUrl } from '../orchestrationFixtures';

const loop = (status: LoopProject['status'] = 'draft') => ({ id: 'loop-fixture', status, config: { projectName: 'Synthetic loop' } }) as Pick<LoopProject, 'id' | 'config' | 'status'>;

/** Generation 3 active, 1 and 2 archived. */
function rolledOver(): RegistryProject {
  const p = fixtureProject({ tag: 'syn', perplexity: 2, gemini: 2 });
  return {
    ...p,
    coordinator: {
      active: { generation: 3, conversationUrl: chatgptUrl('syn-coord-3'), state: 'active', activatedAt: T0 },
      archived: [1, 2].map((g) => ({ generation: g, conversationUrl: chatgptUrl(`syn-coord-${g}`), state: 'archived' as const, activatedAt: T0, archivedAt: T0, archiveReason: 'rollover' as const })),
    },
  };
}

describe('poolSessionTabProject', () => {
  it('maps the active coordinator generation and every researcher; never an archived generation', () => {
    const rp = rolledOver();
    const t = poolSessionTabProject(loop(), rp);
    expect(t).toMatchObject({ id: 'loop-fixture', name: 'Synthetic loop', enabled: true, archived: false });
    expect(t.sessions).toHaveLength(5);
    expect(t.sessions[0]).toEqual({ projectId: 'loop-fixture', sessionId: 'coordinator', platform: 'chatgpt', url: chatgptUrl('syn-coord-3'), enabled: true, role: 'coordinator', label: 'Coordinator (generation 3)', generation: 3 });
    expect(t.sessions.some((s) => /syn-coord-[12]$/.test(s.url))).toBe(false);
    expect(t.sessions.slice(1).map((s) => [s.sessionId, s.platform, s.role, s.label])).toEqual(rp.researchers.map((r) => [r.id, r.provider, 'researcher', r.label]));
    expect(t.sessions[1]!.roleText).toBe('Perplexity role 0');
  });

  it('keeps disabled researchers (as disabled), drops researchers without a conversation, binds Gemini accounts', () => {
    let rp = fixtureProject({ tag: 'syn', perplexity: 1, gemini: 1 });
    const [px, gm] = rp.researchers;
    rp = updateResearcher(rp, px!.id, { enabled: false, required: false }, T0);
    rp = updateResearcher(rp, gm!.id, { conversationUrl: geminiUrl('syn-gm-acct', 2), account: { index: 2 } }, T0);
    rp = { ...rp, researchers: [...rp.researchers, { ...rp.researchers[0]!, id: 'perplexity-nolink', enabled: false, required: false, conversationUrl: undefined } as never] };
    const t = poolSessionTabProject(loop(), rp);
    expect(t.sessions.map((s) => s.sessionId)).toEqual(['coordinator', px!.id, gm!.id]);
    expect(t.sessions[1]!.enabled).toBe(false);
    expect(t.sessions[2]!.account).toBe('u2');
  });

  it('holds the coordinator during a rollover; finished loops, archived or missing pools are archived', () => {
    const rp = rolledOver();
    expect(poolSessionTabProject(loop(), rp, { rolloverInProgress: true }).sessions[0]!.hold).toBe('rollover_in_progress');
    expect(poolSessionTabProject(loop(), rp, { rolloverInProgress: true }).sessions[1]!.hold).toBeUndefined();
    expect(poolSessionTabProject(loop('completed'), rp).archived).toBe(true);
    expect(poolSessionTabProject(loop(), { ...rp, archived: true }).archived).toBe(true);
    expect(poolSessionTabProject(loop(), undefined)).toEqual({ id: 'loop-fixture', name: 'Synthetic loop', enabled: true, archived: true, sessions: [] });
  });
});

describe('planner: held coordinator', () => {
  const base = { existingTabs: [], preferences: DEFAULT_SESSION_TAB_PREFERENCES, trigger: 'user' as const };

  it('refuses a single held session with the rollover reason, even when forced', () => {
    const p = poolSessionTabProject(loop(), rolledOver(), { rolloverInProgress: true });
    const plan = planOpenSessions({ ...base, projects: [p], scope: { kind: 'session', projectId: p.id, sessionId: 'coordinator' }, forceNewTab: true, includeDisabled: true });
    expect(plan).toMatchObject({ ok: false, reason: ROLLOVER_HOLD_TEXT, actions: [] });
    expect(plan.preview[0]).toMatchObject({ action: 'skip', reason: 'rollover_in_progress', generation: 3 });
  });

  it('a project or restore plan skips the held coordinator, opens the researchers and adds a notice', () => {
    const p = poolSessionTabProject(loop(), rolledOver(), { rolloverInProgress: true });
    const existing = [{ id: 7, url: chatgptUrl('syn-coord-3') }];
    const plan = planOpenSessions({ ...base, existingTabs: existing, projects: [p], scope: { kind: 'project', projectId: p.id } });
    expect(plan.ok).toBe(true);
    expect(plan.notice).toBe(ROLLOVER_HOLD_TEXT);
    // Not even reused/focused: the rollover owns the coordinator until it finishes.
    expect(plan.actions.some((a) => a.sessionId === 'coordinator')).toBe(false);
    expect(plan.actions).toHaveLength(4);
    const restore = planOpenSessions({ ...base, trigger: 'restore', projects: [p], scope: { kind: 'all' }, associations: [{ projectId: p.id, sessionId: 'coordinator', ref: plan.preview[0]!.ref, owned: true, state: 'missing', updatedAt: 1 }], preferences: { ...DEFAULT_SESSION_TAB_PREFERENCES, restoreMissingTabs: true } });
    expect(restore.actions).toEqual([]);
  });

  it('without a hold the plan is unchanged (no notice)', () => {
    const p = poolSessionTabProject(loop(), rolledOver());
    const plan = planOpenSessions({ ...base, projects: [p], scope: { kind: 'project', projectId: p.id } });
    expect(plan.notice).toBeUndefined();
    expect(plan.actions).toHaveLength(5);
  });
});
