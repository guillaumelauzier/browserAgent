/** #538: a stuck step holds up only the steps that need it. Scripted model, synthetic page. */
import { describe, expect, it } from 'vitest';
import { outlinePlan, validatePlan } from '../../src/agent/planner/TaskPlanner';
import { needsOf } from '../../src/agent/planner/dependencies';
import { button, done, runScenario, say, type Scenario } from '../eval/agent/world';

const sub = (id: string, description: string, needs?: unknown) => ({ id, kind: 'subgoal', description, ...(needs !== undefined && { needs }) });
const WORK = ['Stamp the letter', 'Send the letter', 'Water the plant', 'Feed the cat'];
const office = (needs: boolean, extra: Partial<Scenario> = {}): Scenario => ({
  id: 'office', category: 'long_workflow', reachable: true, minCalls: 9,
  instruction: 'Do the morning work', criteria: ['All four are done'],
  plan: [sub('s1', WORK[0]!), sub('s2', WORK[1]!), sub('s3', WORK[2]!, needs ? [] : undefined), sub('s4', WORK[3]!, needs ? ['s3'] : undefined)],
  site: () => ({
    start: 'https://office.test/', state: { order: '', stamps: 0 },
    render: (_u, s) => ({ title: 'Office', controls: WORK.map((w, i) => button(`e${i + 1}`, w)), text: `${WORK.join('\n')}\nDone: ${s.order}` }),
    act: (a, s) => void (s.order = `${s.order}${s.order ? ', ' : ''}${WORK.indexOf(a.name) + 1}`),
  }),
  model: (t) => {
    const i = WORK.indexOf(t.step);
    if (i === 0 && !/stamps are in the drawer/.test(t.prompt)) return say('give_up', { reason: 'There are no stamps.' });
    return new RegExp(`Done: [\\d, ]*${i + 1}`).test(t.notes) ? done(`The list of work that is done has number ${i + 1}.`) : say('click', { ref: `e${i + 1}` });
  },
  owner: (_q, _s, n) => (n === 1 ? 'The stamps are in the drawer' : undefined),
  achieved: (s) => String(s.order).split(', ').sort().join() === '1,2,3,4',
  ...extra,
});

describe('#538 dependencies in a plan', () => {
  const plan = (...steps: unknown[]) => validatePlan(steps);
  it('needs every step before it unless the plan says otherwise', () => {
    const p = plan(sub('a', 'A'), sub('b', 'B'), sub('c', 'C', []), sub('d', 'D', ['b']));
    expect(p.map((s) => needsOf(p, s))).toEqual([[], ['a'], [], ['b']]);
    expect(outlinePlan(p)).toContain('[c] C (needs no other step)\n- [d] D (needs b)');
  });
  it('falls back to "needs all before" for a name that is unknown, later or itself', () => {
    for (const bad of [['x'], ['c'], ['b'], 'a', [1]]) {
      const p = plan(sub('a', 'A'), sub('b', 'B', bad), sub('c', 'C'));
      expect(p[1]).not.toHaveProperty('needs');
      expect(needsOf(p, p[1]!)).toEqual(['a']);
    }
  });
  it('is ignored inside a condition', () => {
    const p = plan(sub('a', 'A'), { id: 'q', kind: 'condition', description: 'Q', when: 'Is it open?', then: [sub('b', 'B', [])] });
    expect(JSON.stringify(p)).not.toContain('needs');
  });
});

describe('#538 a stuck step in the orchestrator', () => {
  it('does the independent steps first, then asks once and finishes', async () => {
    const seen: string[] = [];
    const r = await runScenario(office(true, { owner: (_q, s, n) => (seen.push(String(s.order)), n === 1 ? 'The stamps are in the drawer' : undefined) }), { verifyClaims: true });
    expect(seen).toEqual(['3, 4']);
    expect(r).toMatchObject({ status: 'completed', achieved: true, questions: 1 });
    expect(r.task.setAside ?? {}).toEqual({});
  });
  it('asks at once when the plan declares nothing, as before', async () => {
    const seen: string[] = [];
    await runScenario(office(false, { owner: (_q, s) => void seen.push(String(s.order)) as undefined }), { verifyClaims: true });
    expect(seen).toEqual(['']);
  });
  it('never does a step that needs the stuck one', async () => {
    const r = await runScenario(office(true, { owner: () => undefined }), { verifyClaims: true });
    expect(r.status).toBe('awaiting_user');
    expect(r.task.completed).toEqual(['s3', 's4']);
  });
  it('keeps what was set aside over a restart of the worker', async () => {
    const r = await runScenario(office(true, { crash: { at: WORK[3]!, when: 'before' }, owner: (q) => (/may already have happened/.test(q) ? 'repeat it' : 'The stamps are in the drawer') }), { verifyClaims: true });
    expect(r).toMatchObject({ status: 'completed', achieved: true });
  });
});
