/**
 * #239, the gaps left after positions and sections: sections named only by a heading, a position the page does not
 * have, a toggle by label and position, and the "already checked" refusal on a scrolled page. Real orchestrator,
 * BrowserController and content side in jsdom. Synthetic only: not a live certification.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { compileInstruction, positionGap, resolveToggle } from '../../src/agent/deterministic/primitives';
import { DOMInspector, RefRegistry } from '../../src/browser/dom/DOMInspector';
import { checkedOf, loadFormPage, makeFormEnv, stateExcept, valueOf } from '../agent/formFixture';
import { el } from '../agent/helpers';
import { Model, page as fakePage, setup } from '../agent/interactionFixture';
import type { PageSnapshot } from '../../src/shared/types/results';

beforeEach(() => loadFormPage());

const steps = (s: string) => compileInstruction(s)?.steps;
const page = (html: string) => {
  document.body.innerHTML = html;
};
const sections = () => Object.fromEntries(new DOMInspector(new RefRegistry()).snapshot({ includeHidden: true, maxElements: 2000 }).elements.map((e) => [e.name, e.sections ?? []]));
const field = (name: string) => `<p><input aria-label="${name}"></p>`;

async function start(instruction: string) {
  const e = makeFormEnv();
  const { task } = await e.run(instruction);
  const answer = async (text: string) => {
    await e.orch.answer(task.id, text);
    await e.orch.idle(task.id);
    return e.orch.get(task.id);
  };
  return { e, task, answer, writes: () => e.performed.filter((a) => /^(?:type|select|check|click)/.test(a)) };
}

describe('#239 sections named by a heading', () => {
  it('the closest heading before the control, then each higher-ranked one; a heading of the same rank ends the one before', () => {
    page(`<h1>Checkout</h1><h2>Billing</h2>${field('a')}<h3>Address</h3>${field('b')}<h2>Shipping</h2>${field('c')}`);
    expect(sections()).toEqual({ a: ['Billing', 'Checkout'], b: ['Address', 'Billing', 'Checkout'], c: ['Shipping', 'Checkout'] });
  });

  it('headings in their own block, ARIA headings, and headings above an enclosing block', () => {
    page(`<header><div><h2>Billing</h2></div></header><div><div>${field('a')}</div></div><div role="heading" aria-level="2">Shipping</div><form>${field('b')}</form>`);
    expect(sections()).toEqual({ a: ['Billing'], b: ['Shipping'] });
  });

  it('a heading inside an earlier card does not name what follows, and no heading of its rank before it does either', () => {
    page(`<h1>Checkout</h1><h2>Billing</h2>${field('a')}<div><h2>Shipping</h2><p>Where to send it</p></div>${field('b')}`);
    expect(sections()).toEqual({ a: ['Billing', 'Checkout'], b: ['Checkout'] });
    page(`<h2>Shipping</h2><div><h3>Card</h3>${field('a')}</div>${field('b')}`);
    expect(sections()).toEqual({ a: ['Card', 'Shipping'], b: ['Shipping'] });
  });

  it('a hidden heading names nothing; groups come before headings', () => {
    page(`<h2>Billing</h2><h2 style="display:none">Old</h2><fieldset><legend>Card</legend>${field('a')}</fieldset>`);
    expect(sections()).toEqual({ a: ['Card', 'Billing'] });
  });

  it('types, checks and selects in the section the heading names, with no model call', async () => {
    const group = (h: string, k: string) => `<h2>${h}</h2><input id="${k}-email" type="email" aria-label="Email"><label><input type="checkbox" id="${k}-gift"> Gift</label><select id="${k}-plan" aria-label="Plan"><option>Basic</option><option>Pro</option></select>`;
    page(`<form>${group('Billing', 'b')}${group('Shipping', 's')}</form>`);
    const { e, task } = await start('Type "a@example.test" into the Email field in the Shipping section. Check the Gift checkbox in the Billing section. Select Pro from the Plan dropdown in the Shipping section.');
    expect(task.status, task.error).toBe('completed');
    expect(e.model.calls).toBe(0);
    expect([valueOf('b-email'), valueOf('s-email'), checkedOf('b-gift'), checkedOf('s-gift'), valueOf('b-plan'), valueOf('s-plan')]).toEqual(['', 'a@example.test', true, false, 'Basic', 'Pro']);
  });
});

describe('#239 a position the page does not have: the owner is asked, never the model', () => {
  it.each([
    ['Type "a@example.test" into the 3rd Email field', 'second', 'shipping-email'],
    ['Type "a@example.test" into the 3rd Email field', 'the first one', 'billing-email'],
    ['Type "a@example.test" into the 3rd Email field in the Shipping section', '1', 'shipping-email'],
  ])('%s → "%s"', async (instruction, reply, id) => {
    const before = stateExcept([id]);
    const { e, task, answer, writes } = await start(instruction);
    expect(task).toMatchObject({ status: 'awaiting_user', pending: { kind: 'question', question: expect.stringMatching(/only [12] visible match.*does not exist\. This step changed nothing/) } });
    expect(writes()).toEqual([]);
    const end = await answer(reply);
    expect(end.status, end.error).toBe('completed');
    expect(valueOf(id)).toBe('a@example.test');
    expect(stateExcept([id])).toEqual(before);
    expect(e.model.calls).toBe(0);
    // The final check reads the control the owner chose.
    expect(end.postconditions?.every((c) => c.status === 'met')).toBe(true);
  });

  it('asks again for another position that is not there either', async () => {
    const { e, answer, writes } = await start('Type "a@example.test" into the 3rd Email field');
    const again = await answer('5');
    expect(again).toMatchObject({ status: 'awaiting_user', pending: { question: expect.stringContaining('the fifth "Email" field does not exist') } });
    expect(writes()).toEqual([]);
    expect((await answer('last')).status).toBe('completed');
    expect([valueOf('billing-email'), valueOf('shipping-email'), e.model.calls]).toEqual(['', 'a@example.test', 0]);
  });

  it('a toggle and a dropdown too', async () => {
    const t = await start('Check the 9th checkbox');
    expect(t.task.status).toBe('awaiting_user');
    expect(t.task.pending).toMatchObject({ question: expect.stringContaining('the ninth checkbox does not exist') });
    expect((await t.answer('1')).status).toBe('completed');
    expect(checkedOf('news')).toBe(true);
    const d = await start('Select "Pro" from the 4th Plan dropdown');
    expect(d.task.status).toBe('awaiting_user');
    expect((await d.answer('first')).status).toBe('completed');
    expect(valueOf('plan')).toBe('plan-pro-0000');
    expect(t.e.model.calls + d.e.model.calls).toBe(0);
  });

  it('a disabled control at that position is said to be disabled', async () => {
    document.querySelector<HTMLInputElement>('#shipping-email')!.disabled = true;
    const { task, writes } = await start('Type "a@example.test" into the second Email field');
    expect(task).toMatchObject({ status: 'awaiting_user', pending: { question: expect.stringContaining('cannot be changed by me: it is disabled') } });
    expect(writes()).toEqual([]);
  });

  it('an answer in words goes to the model with those words, and code types nothing', async () => {
    const { e, answer, writes } = await start('Type "a@example.test" into the 3rd Email field');
    await answer('the one for deliveries');
    expect(e.model.calls).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
  });

  it('"first" or "last" with a single candidate may be a label: not asked as a position', () => {
    const line = [el({ ref: 'e1', role: 'textbox', name: 'Line', tag: 'input', editable: true })];
    expect(positionGap(line, { kind: 'field', target: { name: 'Line', ordinal: 1, whole: 'first line' } })).toBeUndefined();
    expect(positionGap(line, { kind: 'field', target: { name: 'Line', ordinal: 2 } })).toEqual({ count: 1, why: 'past' });
    expect(positionGap(line, { kind: 'field', target: { name: 'Other', ordinal: 2 } })).toBeUndefined();
  });
});

describe('#239 a toggle by label and position', () => {
  const gifts = () => page('<form><label><input type="checkbox" id="g1"> Gift</label><label><input type="checkbox" id="n"> News</label><label><input type="checkbox" id="g2"> Gift</label></form>');

  it.each(['Check the second Gift checkbox', 'Check the Gift checkbox #2', 'Check the last "Gift" checkbox'])('%s', async (instruction) => {
    gifts();
    const { e, task } = await start(instruction);
    expect(task.status, task.error).toBe('completed');
    expect([checkedOf('g1'), checkedOf('n'), checkedOf('g2'), e.model.calls]).toEqual([false, false, true, 0]);
    expect(task.summary).toContain('"Gift" checkbox');
  });

  it('protects the one named', async () => {
    gifts();
    const { task } = await start('Check the first Gift checkbox. Leave the second Gift checkbox unchanged.');
    expect(task.status, task.error).toBe('completed');
    expect([checkedOf('g1'), checkedOf('g2')]).toEqual([true, false]);
  });

  it('a label that reads like a position comes first', () => {
    const box = (ref: string, name: string) => el({ ref, role: 'checkbox', name, tag: 'input', checked: false });
    const target = { name: 'class', role: 'checkbox' as const, ordinal: 1, whole: 'First class' };
    expect(steps('Check the First class checkbox')).toMatchObject([{ kind: 'check', target }]);
    expect(resolveToggle([box('e1', 'Class'), box('e2', 'Class'), box('e3', 'First class')], target).map((e) => e.ref)).toEqual(['e3']);
    expect(resolveToggle([box('e1', 'Class')], target)).toEqual([]);
    expect(steps('Check the First name checkbox')).toMatchObject([{ target: { name: 'First name' } }]);
  });
});

describe('#239 a toggle the owner asked for by position is not undone by the model', () => {
  it('reads the position in document order on a scrolled page', async () => {
    const p = fakePage();
    p.state.check1 = true;
    p.state.check2 = false;
    const execute = p.execute;
    // Checkbox 1 is scrolled out of view: the usual snapshot lists it last, the query snapshot keeps document order.
    p.execute = async (a) => {
      const r = await execute(a);
      if (a.type !== 'snapshot' || a.includeHidden) return r;
      const snap = r.result as PageSnapshot;
      return { ...r, result: { ...snap, elements: [...snap.elements.filter((e) => e.ref !== 'e4'), ...snap.elements.filter((e) => e.ref === 'e4')] } };
    };
    // The summary sentence is not compiled, so the model acts: it would click the checkbox that is already checked.
    const proposals: [string, Record<string, unknown>][] = [['click', { ref: 'e4' }], ['step_done', { evidence: 'The first checkbox is checked.' }]];
    const model = new Model([{ id: 's1', kind: 'subgoal', description: 'Set the checkbox as asked' }], (n) => proposals[Math.min(n - 1, 1)]!);
    const task = await setup(model, p).run('Check the first checkbox. Then summarize the page.');
    expect(task.log.filter((l) => l.text.startsWith('REFUSED')).map((l) => l.text)).toEqual([expect.stringContaining('The first checkbox is already checked')]);
    expect(p.state).toMatchObject({ check1: true, check2: false });
  });
});
