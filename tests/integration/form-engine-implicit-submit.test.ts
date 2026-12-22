/**
 * #239 engine gap 2 (implicit submits): under "Do not submit", a deterministic `check` on an in-form toggle that is a
 * submit button (a <button> without a type) must be refused before dispatch, as a click on it is. Today the
 * primitive's preflight passes no elements to the constraint check, and the check ignores `check` actions, so the
 * approved toggle submits the form. Synthetic fixture page in jsdom; not live.
 */
import { beforeEach, expect, it } from 'vitest';
import { ariaChecked, loadFormPage, makeFormEnv, submits } from '../agent/formFixture';

beforeEach(() => loadFormPage());

it('"Do not submit": a check on an in-form submit-type toggle is refused, nothing is submitted, the task is not completed', async () => {
  const e = makeFormEnv({ approve: true });
  const { task } = await e.run('Turn on the Weekly digest switch. Check the News checkbox. Do not submit the form.');
  expect(submits()).toBe(0);
  expect(ariaChecked('digest')).toBe('false');
  expect(task.status).not.toBe('completed');
  expect(task.log.some((l) => l.kind === 'result' && /REFUSED \(POLICY_BLOCKED\): The owner said not to submit anything/.test(l.text))).toBe(true);
});

it('without "Do not submit" the same toggle is still only a sensitive approval (unchanged)', async () => {
  const e = makeFormEnv({ approve: true });
  await e.run('Turn on the Weekly digest switch. Check the News checkbox.');
  expect(e.asked.some((a) => a.reasons.includes('Control submits a form.'))).toBe(true);
  expect(submits()).toBe(1);
});
