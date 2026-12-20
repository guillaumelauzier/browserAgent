/**
 * #239 gaps 6b (value sanitisation) and 8 (invalid-value question loop), on the synthetic form fixture in jsdom; not live.
 *
 * 6b: the browser sanitises what a field holds (an email field drops surrounding whitespace, a text field drops line
 * breaks), so the read-back can never equal the raw instruction value and the step went to the model.
 * 8: a value the field cannot hold is the owner's to correct; their reply was logged but the step ran again with the
 * old value and asked the same question for ever.
 */
import { beforeEach, expect, it } from 'vitest';
import { loadFormPage, makeFormEnv, stateExcept, submits, valueOf } from '../agent/formFixture';

beforeEach(() => loadFormPage());

it('an email with surrounding spaces is entered and verified as the browser holds it: completed, zero model calls', async () => {
  // Two steps, so the plan goes through the deterministic engine (a single "Type …" takes Session 02's native route).
  const untouched = stateExcept(['contact', 'news']);
  const e = makeFormEnv();
  const { task } = await e.run('Type " person@example.test " into the Contact email field. Check the News checkbox.');
  expect(task.status, task.error ?? JSON.stringify(task.pending ?? {})).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(valueOf('contact')).toBe('person@example.test');
  expect(stateExcept(['contact', 'news'])).toEqual(untouched);
  expect(submits()).toBe(0);
});

it('sanitising never hides a different value: an email that differs after trimming is not verified', async () => {
  const { valueMatches } = await import('../../src/agent/deterministic/primitives');
  const field = { ref: 'e1', role: 'textbox', name: 'Contact email', visible: true, disabled: false, editable: true, type: 'email', value: 'person@example.test' } as never;
  expect(valueMatches(field, ' person@example.test ')).toBe(true);
  expect(valueMatches(field, 'Person@example.test')).toBe(false);
  expect(valueMatches(field, 'other@example.test')).toBe(false);
  const text = { ref: 'e2', role: 'textbox', name: 'Name', visible: true, disabled: false, editable: true, type: 'text', value: 'ab' } as never;
  expect(valueMatches(text, 'a\nb')).toBe(true);
  expect(valueMatches(text, ' ab')).toBe(false);
});

it('an invalid value: the owner is asked once, and their reply is the value typed and verified (zero model calls)', async () => {
  const e = makeFormEnv();
  const first = await e.run('Enter "abc" into the Quantity field.');
  expect(first.task.status).toBe('awaiting_user');
  expect(first.task.pending?.kind === 'question' && first.task.pending.question).toMatch(/not a number/);
  expect(valueOf('qty')).toBe('');
  await e.orch.answer(first.task.id, '3');
  await e.orch.idle(first.task.id);
  const t = await e.orch.get(first.task.id);
  expect(t.status, t.error ?? JSON.stringify(t.pending ?? {})).toBe('completed');
  expect(valueOf('qty')).toBe('3');
  expect(e.model.calls).toBe(0);
  expect(submits()).toBe(0);
});

it('a reply that is still invalid is asked about again, and nothing is typed', async () => {
  const e = makeFormEnv();
  const first = await e.run('Enter "abc" into the Quantity field.');
  await e.orch.answer(first.task.id, 'three');
  await e.orch.idle(first.task.id);
  const t = await e.orch.get(first.task.id);
  expect(t.status).toBe('awaiting_user');
  expect(t.pending?.kind === 'question' && t.pending.question).toMatch(/"three" is not a number/);
  expect(valueOf('qty')).toBe('');
  expect(e.model.calls).toBe(0);
});

it('a single "Type" into an email field with surrounding spaces is entered and verified as stored: zero model calls', async () => {
  // One step: the native route (PERF-13) would type the raw text and fail its exact read-back; the form engine takes it.
  const untouched = stateExcept(['contact']);
  const e = makeFormEnv();
  const { task } = await e.run('Type " person@example.test " into the Contact email field.');
  expect(task.status, task.error ?? JSON.stringify(task.pending ?? {})).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(valueOf('contact')).toBe('person@example.test');
  expect(stateExcept(['contact'])).toEqual(untouched);
  expect(submits()).toBe(0);
});
