/**
 * #239 engine gap 3 (re-render): a control replaced by the page after the action (a keyed re-render) or re-rendered
 * between resolve and dispatch is found again by role and name, instead of handing the step to the model. The
 * read-back is by ref only today (check and select), and a STALE_REF at dispatch goes to the model. Only idempotent
 * state-setting actions (type with clear, select, check) are re-resolved and dispatched again; the first dispatch
 * was refused before it ran (STALE_REF), so nothing is done twice. Synthetic fixture page in jsdom; not live.
 */
import { beforeEach, expect, it } from 'vitest';
import { checkedOf, loadFormPage, makeFormEnv, submits, valueOf } from '../agent/formFixture';

beforeEach(() => loadFormPage());

it('a checkbox replaced after the change is read back from its replacement: completed, zero model calls, one click', async () => {
  const e = makeFormEnv();
  const { task } = await e.run('Check the Accept terms checkbox. Check the News checkbox.');
  expect(task.status, task.error ?? JSON.stringify(task.pending ?? {})).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(checkedOf('terms')).toBe(true);
  expect(e.performed.filter((p) => p.startsWith('check:'))).toEqual(['check:ok', 'check:ok']);
});

it('a field re-rendered between resolve and dispatch is resolved again and typed once: completed, zero model calls', async () => {
  let fired = false;
  const e = makeFormEnv({
    hooks: {
      before: (b) => {
        if (b.type === 'perform' && !fired) {
          fired = true;
          (window as unknown as { rerenderCompany(): void }).rerenderCompany();
        }
      },
    },
  });
  const { task } = await e.run('Type "Synthetic Co" into the Company field. Check the News checkbox.');
  expect(task.status, task.error ?? JSON.stringify(task.pending ?? {})).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(valueOf('company')).toBe('Synthetic Co');
  expect(e.performed.filter((p) => p === 'type:ok')).toHaveLength(1);
  expect(submits()).toBe(0);
});
