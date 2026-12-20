/**
 * #239 engine gap 5b (label normalisation): a field labelled "Work email *" or "Phone:" is the "Work email" or
 * "Phone" field. Today the primitive resolver compares names exactly, so these simple instructions go to the model.
 * Synthetic fixture page in jsdom; not live.
 */
import { beforeEach, expect, it } from 'vitest';
import { loadFormPage, makeFormEnv, stateExcept, submits, valueOf } from '../agent/formFixture';

beforeEach(() => loadFormPage());

it('"Work email *" (required marker) and "Phone:" (colon) resolve by their names without the marker: zero model calls', async () => {
  const untouched = stateExcept(['workemail', 'phone', 'news']);
  const e = makeFormEnv();
  const { task } = await e.run('Type "person@example.test" into the Work email field. Enter 0000 into the Phone field. Check the News checkbox.');
  expect(task.status, task.error ?? JSON.stringify(task.pending ?? {})).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(valueOf('workemail')).toBe('person@example.test');
  expect(valueOf('phone')).toBe('0000');
  expect(stateExcept(['workemail', 'phone', 'news'])).toEqual(untouched);
  expect(submits()).toBe(0);
});

it('the duplicate "Email" labels stay ambiguous (the marker rule does not merge "Work email" into "Email")', async () => {
  const e = makeFormEnv();
  const { task } = await e.run('Type "person@example.test" into the Email field. Check the News checkbox.');
  expect(task.status).not.toBe('completed');
  expect(e.model.calls).toBeGreaterThan(0);
  expect(valueOf('billing-email')).toBe('');
  expect(valueOf('shipping-email')).toBe('');
  expect(valueOf('workemail')).toBe('');
});
