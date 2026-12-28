import { describe, expect, it } from 'vitest';
import { journeyNeeds } from '../../src/qa/journeys/JourneyService';
import { JourneyRunner } from '../../src/qa/journeys/JourneyRunner';
import { validateJourney } from '../../src/qa/journeys/schema';
import { MemoryJourneyStore } from '../../src/qa/journeys/store';
import type { JourneyDefinition, JourneyStep } from '../../src/qa/journeys/types';
import type { ErrorCode } from '../../src/shared/types/results';
import type { BrowserAction } from '../../src/shared/types/actions';

/** Quick clicks and results that have to stay (#352, #371). Real Chromium: tests/e2e/qa-journey-quick.spec.ts. */
const BASE = 'https://shelf.example.test';
const button = (name: string) => ({ role: 'button', name });
const text = (contains: string, absent?: true) => ({ kind: 'text' as const, contains, ...(absent && { absent }) });
const journey = (step: Partial<JourneyStep> = {}): JourneyDefinition => ({
  schemaVersion: 1, id: 'shelf', name: 'Shelf', version: 1, start: '{{baseUrl}}/', data: { first: 'Maps' }, budgetMs: 60_000,
  steps: [{ id: 'choose', action: { type: 'click', target: button('Poems') }, quickAfter: [button('{{first}}')], effect: 'view', budgetMs: 3_000, expect: [text('List of Poems')], ...step }],
  goal: { description: 'The chosen list.', checks: [text('Shelf')] },
});

/** A page whose lists arrive after a time of their own. */
function setup({ delays = { Maps: 600, Poems: 50 } as Record<string, number>, guarded = false, gap = 10, fail, scope = () => true }: { delays?: Record<string, number>; guarded?: boolean; gap?: number; fail?: { name: string; code: ErrorCode; times: number }; scope?: (n: number) => boolean } = {}) {
  let now = 1_000;
  let shown = 'Nothing';
  let current = '';
  let asked = 0;
  const log: string[] = [];
  let pending: { at: number; name: string }[] = [];
  const tick = (ms: number) => {
    now += ms;
    for (const p of pending.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)) if (!guarded || current === p.name) shown = p.name;
    pending = pending.filter((x) => x.at > now);
  };
  const runner = new JourneyRunner({
    scope: { check: async ({ action }) => (action !== 'interact' || scope(++asked) ? { ok: true } : { ok: false, code: 'NOT_AUTHORIZED', reason: 'no' }) },
    getTab: async () => ({ id: 7, windowId: 1, url: `${BASE}/`, title: 'Shelf', active: true, status: 'complete', agentControlled: true }),
    store: new MemoryJourneyStore(), now: () => now, sleep: async (ms) => tick(ms),
    executeAction: async (action: BrowserAction) => {
      const done = (over = {}) => ({ success: true, action, verification: { status: 'verified' as const, evidence: [] }, timestamp: now, durationMs: 0, ...over });
      if (action.type === 'inspectPage') return done({ result: { url: `${BASE}/`, title: 'Shelf', text: `Shelf\nList of ${shown}`, textTruncated: false } });
      if (action.type !== 'click') return done();
      const name = action.target.name!;
      if (fail?.name === name && fail.times-- > 0) return done({ success: false, error: { code: fail.code, message: 'simulated', retryable: false } });
      tick(gap);
      log.push(`${name}${action.noWait ? ' quick' : ''}`);
      current = name;
      pending.push({ at: now + (delays[name] ?? 0), name });
      return done(action.noWait ? { result: { at: now } } : {});
    },
  });
  return { log, run: (step?: Partial<JourneyStep>) => runner.run({ definition: journey(step), baseUrl: BASE, tabId: 7 }) };
}

describe('quick clicks', () => {
  it('fails when a late answer for the first choice replaces the result', async () => {
    const { run, log } = setup();
    const r = await run();
    expect(r).toMatchObject({ outcome: 'fail', failed: { stepId: 'choose', title: expect.stringMatching(/Maps.*, then at once .*Poems/), actual: expect.stringContaining('did not stay') } });
    expect(log).toEqual(['Maps quick', 'Poems quick']);
  });

  it('passes when the page keeps to the last choice, and when each click is waited for', async () => {
    expect((await setup({ guarded: true }).run()).outcome).toBe('pass');
    const slow = setup();
    expect((await slow.run({ quickAfter: undefined as never })).outcome).toBe('pass');
    expect(slow.log).toEqual(['Poems']);
  });

  it('a later answer than the holding time is missed; a longer one finds it', async () => {
    const delays = { Maps: 4_000, Poems: 50 };
    expect((await setup({ delays }).run()).outcome).toBe('pass');
    expect((await setup({ delays }).run({ holdMs: 5_000 })).outcome).toBe('fail');
  });

  it('a result that flickers but then stays is fine', async () => {
    expect((await setup({ delays: { Maps: 300, Poems: 600 } }).run({ expect: [text('List of Poems')] })).outcome).toBe('pass');
  });

  it('is uncertain, not passed, when the clicks were not quick; a wrong result still fails', async () => {
    const r = await setup({ guarded: true, gap: 250 }).run();
    expect(r).toMatchObject({ outcome: 'uncertain', failed: { actual: expect.stringContaining('250 ms apart') } });
    expect((await setup({ gap: 250 }).run()).outcome).toBe('fail');
  });

  it('tries again only as long as nothing was clicked', async () => {
    const first = setup({ guarded: true, fail: { name: 'Maps', code: 'TARGET_NOT_FOUND', times: 1 } });
    expect((await first.run()).outcome).toBe('pass');
    const second = setup({ guarded: true, fail: { name: 'Poems', code: 'TARGET_NOT_FOUND', times: 1 } });
    expect((await second.run()).outcome).toBe('fail');
    expect(second.log).toEqual(['Maps quick']);
  });

  it('asks the scope for every click, and a refusal of the policy or the owner ends the test', async () => {
    const no = setup({ scope: (n) => n < 2 });
    expect((await no.run()).outcome).toBe('untested');
    expect(no.log).toEqual(['Maps quick']);
    expect((await setup({ fail: { name: 'Maps', code: 'APPROVAL_REJECTED', times: 1 } }).run()).outcome).toBe('untested');
  });

  it('counts the clicks for the limits of the project', () => {
    expect(journeyNeeds(journey()).actionCount - journeyNeeds(journey({ quickAfter: undefined as never })).actionCount).toBe(1);
  });

  it('is only for harmless clicks', () => {
    const problems = (step: Record<string, unknown>) => {
      const r = validateJourney(JSON.parse(JSON.stringify(journey(step as never))));
      return r.ok ? '' : r.problems.map((p) => `${p.path}: ${p.message}`).join('\n');
    };
    expect(problems({})).toBe('');
    expect(problems({ effect: 'mutates' })).toContain('steps[0].quickAfter: Only for a click declared "view"');
    expect(problems({ action: { type: 'scroll' }, effect: 'view' })).toContain('quickAfter: Only for a click');
    for (const name of ['Save', 'Pay now', 'Delete note']) expect(problems({ quickAfter: [button(name)] })).toContain('quickAfter[0]: This control may change data');
    expect(problems({ quickAfter: [] })).toContain('quickAfter: Must be a list of 1 to 3');
    expect(problems({ quickAfter: [button('{{nope}}')] })).toContain('Unknown template variable "nope"');
    expect(problems({ holdMs: 20_000 })).toContain('steps[0].holdMs');
  });
});
