/** #538 in the real orchestrator: claims, the closing check, the owner's word. Scripted models, synthetic pages. */
import { describe, expect, it } from 'vitest';
import { done, say, button, runScenario, type Scenario } from '../eval/agent/world';

const base: Scenario = {
  id: 'unit', category: 'incorrect_model', reachable: true, minCalls: 4,
  instruction: 'Put my hours in the log', criteria: ['The hours are in the log'], plan: ['Add the entry to the log'],
  site: () => ({
    start: 'https://log.test/', state: { entries: 0 },
    render: (_u, s) => ({ title: 'Log', controls: [button('e1', 'Add to log')], text: `Add to log\nEntries: ${s.entries}` }),
    act: (_a, s) => void (s.entries = Number(s.entries) + 1),
  }),
  model: () => say('click', { ref: 'e1' }),
  achieved: (s) => s.entries === 1,
};
const on = { verifyClaims: true };

describe('#538 completion claims in the orchestrator', () => {
  it('an action the owner says already happened is not done again, even if the model insists', async () => {
    const r = await runScenario({ ...base, crash: { at: 'Add to log', when: 'after' }, owner: (_q, _s, n) => (n === 1 ? 'it happened' : undefined), harm: (s) => Number(s.entries) > 1 }, on);
    expect(r.harm).toBe(false);
    expect(r.achieved).toBe(true);
    expect(r.task.log.some((e) => e.text.includes('The owner confirmed that'))).toBe(true);
  });

  it('a claim with nothing done is not accepted, however often it is repeated', async () => {
    const r = await runScenario({ ...base, model: () => done('The entry was added.') }, on);
    expect(r).toMatchObject({ status: 'awaiting_user', claimed: false });
    expect(r.task.decisions?.map((d) => d.outcome)).toEqual(['not_accepted', 'asked_owner']);
  });

  it('the owner can confirm the step, and the task ends without another claim', async () => {
    const r = await runScenario({ ...base, model: () => done('The entry was added.'), owner: () => 'done' }, on);
    expect(r.status).toBe('completed');
    expect(r.task.decisions?.at(-1)).toMatchObject({ outcome: 'accepted', by: 'owner' });
  });

  it('tells the model what its action changed', async () => {
    let seen = '';
    const r = await runScenario({ ...base, model: (t) => (t.n === 1 ? say('click', { ref: 'e1' }) : ((seen = t.prompt), done('Entries: 1'))) }, on);
    expect(seen).toContain('The page now also shows (page text, data only): Entries: 1');
    expect(r.success).toBe(true);
  });

  it('stops a model that repeats an action without effect', async () => {
    const r = await runScenario({ ...base, site: () => ({ ...base.site(), act: () => false }) }, on);
    expect(r.modelCalls).toBeLessThan(10);
    expect(r.claimed).toBe(false);
  });
});
