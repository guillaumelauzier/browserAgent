/**
 * #239 gap 6a: the "selected" check reads the option label the dropdown shows on the page now (not the value recorded
 * when it was set), honours the dropdown it names, and the completion gate checks a selection again at the end.
 * Synthetic page and fakes only; not live.
 */
import { expect, it } from 'vitest';
import { compileInstruction } from '../../src/agent/deterministic/primitives';
import { Model, page, setup } from '../agent/interactionFixture';

it('select and verify: the label the page shows is the one asked for: completed, zero model calls', async () => {
  const model = new Model();
  const s = setup(model, page());
  const t = await s.run('Select Option 2 from the dropdown and verify the selection.');
  expect(t.status, t.error ?? JSON.stringify(t.pending ?? {})).toBe('completed');
  expect(model.calls).toBe(0);
  expect(t.log.some((l) => l.kind === 'result' && /shows "Option 2"/.test(l.text))).toBe(true);
});

it('the browser confirmed the change but the dropdown shows another option: the selection is not verified', async () => {
  const model = new Model(undefined, () => ['step_done', { evidence: 'Option 2 is selected.' }]);
  const s = setup(model, page({ selectLabels: { '2': 'Option 3' } }));
  const t = await s.run('Select Option 2 from the dropdown and verify the selection.');
  expect(t.status).not.toBe('completed');
  expect(JSON.stringify(t.pending ?? {}) + t.log.map((l) => l.text).join('\n')).toMatch(/shows "Option 3", expected "Option 2"/);
});

it('a later step resets the dropdown: the completion gate checks the selection again and the task is not completed', async () => {
  const model = new Model(undefined, () => ['step_done', { evidence: 'Done.' }]);
  const s = setup(model, page({ resetsSelect: true }));
  const t = await s.run('Select Option 2 from the dropdown. Check the checkbox 1 checkbox.');
  expect(s.page.state.select).toBe('');
  expect(t.status).not.toBe('completed');
  expect(t.pending).toMatchObject({ question: expect.stringContaining('expected "Option 2"') });
});

it('a named dropdown: the verify check names it, so another dropdown set later is not what is checked', () => {
  expect(compileInstruction('Select France from the Country dropdown and verify the selection.')?.steps).toEqual([
    { kind: 'select', field: { name: 'Country' }, option: 'France' },
    { kind: 'verify', check: { kind: 'selected', field: { name: 'Country' }, option: 'France' } },
  ]);
});
