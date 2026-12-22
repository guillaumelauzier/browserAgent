/**
 * #239 engine gap 2c (auto-submit on change): a select whose page script submits its form on change. The content
 * side reports the submit (result.formSubmitted and the evidence); the engine must not present the step as a plain
 * verified selection. Nothing in a compiled instruction authorises a submit, so the task stops for the owner and is
 * not completed, and the step is not run again by the engine. Synthetic fixture page in jsdom; not live.
 */
import { beforeEach, expect, it } from 'vitest';
import { checkedOf, loadFormPage, makeFormEnv, submits } from '../agent/formFixture';

beforeEach(() => loadFormPage());

it('a select that submits the form on change: the owner is asked, the task is not completed, no later step runs', async () => {
  const e = makeFormEnv();
  const { task } = await e.run('Select Newest from the Sort order dropdown. Check the News checkbox.');
  expect(submits()).toBe(1);
  expect(task.status).toBe('awaiting_user');
  expect(JSON.stringify(task.pending)).toContain('submitted a form');
  expect(checkedOf('news')).toBe(false);
  expect(e.performed.filter((p) => p.startsWith('select:'))).toHaveLength(1);
  expect(e.model.calls).toBe(0);
});

it('a select that submits nothing is unchanged: completed with zero model calls', async () => {
  const e = makeFormEnv();
  const { task } = await e.run('Select Pro from the Plan dropdown. Check the News checkbox.');
  expect(task.status).toBe('completed');
  expect(submits()).toBe(0);
});
