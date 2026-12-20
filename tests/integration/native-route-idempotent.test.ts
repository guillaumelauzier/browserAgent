/**
 * #239 / #238 (for Session 02's native-route follow-up): two native-route
 * gaps found by the deterministic form-interaction work. Both tests FAIL on
 * main e665826 by design and pass once nativeRoute.ts:
 *   1. reads a type_named field's current value first and finishes with 0
 *      actions when it already holds the requested text (idempotent retries
 *      and resumes), and
 *   2. accepts `spinbutton` (an <input type=number>) as a type_named target.
 * Real orchestrator and BrowserController, scripted model that must not be
 * called. Synthetic pages only: mock results, not live certification.
 */
import { describe, expect, it } from 'vitest';
import { decideNativeRoute } from '../../src/agent/nativeRoute';
import type { ResolvedElement } from '../../src/shared/types/results';
import { element, runTask, syntheticSite, type SitePage, type Wire } from '../perf/inferenceHarness';

const ORIGIN = 'https://forms.example.test';

function site(fields: ResolvedElement[]) {
  const form: SitePage = { url: `${ORIGIN}/order`, title: 'Synthetic Order Form', elements: [...fields, element({ ref: 'e9', role: 'button', tag: 'button', type: 'submit', name: 'Submit', inForm: true })], text: 'Synthetic Order Form.', headings: ['Synthetic Order Form'], links: [] };
  return syntheticSite({ [form.url]: form }, form.url);
}

const never = (): Wire => {
  throw new Error('the model must not be called');
};

const NATIVE_ALONE = { fewerPlanningCalls: false } as const;

const performed = (r: { content: { calls: { type: string; body?: unknown }[] } }) => r.content.calls.filter((c) => c.type === 'perform').map((c) => (c.body as { action: { type: string; target?: { ref?: string }; text?: string } }).action);

describe('native route type_named is idempotent (Session 02 follow-up; fails on main by design)', () => {
  it('a field that already holds the requested text is not typed into again: 0 actions, 0 model calls, completed', async () => {
    const name = element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true, value: 'Synthetic Person' });
    const r = await runTask({ ...NATIVE_ALONE, instruction: 'Type "Synthetic Person" into the Name field', site: site([name]), decide: never });
    expect(r.task.status).toBe('completed');
    expect(r.calls).toHaveLength(0);
    expect(performed(r).filter((a) => a.type === 'type')).toEqual([]);
    // Completion and verification agree: the report is code-written and met, never "Reported by the model".
    expect(r.task.report?.objective).toMatchObject({ status: 'met' });
    expect(r.task.report?.objective.detail).not.toMatch(/model;/);
    expect(r.task.summary).toMatch(/already held exactly the requested text/);
  });

  it('a value that only differs in case or spacing is not treated as done (exact equality): typed once', async () => {
    const name = element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true, value: 'synthetic person ' });
    const r = await runTask({ ...NATIVE_ALONE, instruction: 'Type "Synthetic Person" into the Name field', site: site([name]), decide: never });
    expect(performed(r).filter((a) => a.type === 'type')).toHaveLength(1);
  });

  it('a sensitive field is never treated as done and never typed natively, even when the value matches', async () => {
    const pin = element({ ref: 'e3', role: 'textbox', tag: 'input', type: 'password', name: 'PIN', editable: true, inForm: true, sensitiveField: 'password', value: '1234' });
    expect(decideNativeRoute({ instruction: 'Type "1234" into the PIN field', snapshot: { elements: [pin], truncated: 0 } })).toMatchObject({ ok: false });
  });

  it('a field holding different text is typed into exactly once (guard: the skip is by value, not by name)', async () => {
    const name = element({ ref: 'e1', role: 'textbox', tag: 'input', type: 'text', name: 'Name', editable: true, inForm: true, value: 'Other Synthetic Person' });
    const r = await runTask({ ...NATIVE_ALONE, instruction: 'Type "Synthetic Person" into the Name field', site: site([name]), decide: never });
    expect(r.task.status).toBe('completed');
    expect(r.calls).toHaveLength(0);
    expect(performed(r)).toEqual([expect.objectContaining({ type: 'type', target: expect.objectContaining({ ref: 'e1' }), text: 'Synthetic Person' })]);
  });
});

describe('native route type_named accepts spinbutton (Session 02 follow-up; fails on main by design)', () => {
  const quantity = element({ ref: 'e2', role: 'spinbutton', tag: 'input', type: 'number', name: 'Quantity', editable: true, inForm: true });

  it('pure: decideNativeRoute resolves a number field by its label', () => {
    const d = decideNativeRoute({ instruction: 'Type "3" into the Quantity field', snapshot: { elements: [quantity], truncated: 0 } });
    expect(d).toMatchObject({ ok: true, action: { type: 'type', target: { ref: 'e2' }, text: '3' } });
  });

  it('end to end: types into the number field with 0 model calls', async () => {
    const r = await runTask({ ...NATIVE_ALONE, instruction: 'Type "3" into the Quantity field', site: site([quantity]), decide: never });
    expect(r.task.status).toBe('completed');
    expect(r.calls).toHaveLength(0);
    expect(performed(r)).toEqual([expect.objectContaining({ type: 'type', target: expect.objectContaining({ ref: 'e2' }), text: '3' })]);
  });
});
