/**
 * #239: fields, dropdowns and toggles named by position ("the second Email field") or section ("the Email field in the
 * Billing section"), and quoted values with an apostrophe or ". ", through the REAL orchestrator, BrowserController and
 * content side on the synthetic form page in jsdom. Synthetic only: not a live certification.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { compileInstruction, constraintsOf, describePrimitive, resolveField, sentences } from '../../src/agent/deterministic/primitives';
import { RefRegistry, DOMInspector } from '../../src/browser/dom/DOMInspector';
import { checkedOf, loadFormPage, makeFormEnv, stateExcept, submits, valueOf } from '../agent/formFixture';
import { el } from '../agent/helpers';

beforeEach(() => {
  Object.defineProperty(window, 'scrollY', { value: 0, configurable: true });
  loadFormPage();
});

const steps = (s: string) => compileInstruction(s)?.steps;
/** Puts an element above the viewport of a page that is scrolled down. */
const scrollOff = (node: Element) => {
  Object.defineProperty(window, 'scrollY', { value: 600, configurable: true });
  Object.assign(node, { __rect: { x: 10, y: -500, left: 10, top: -500, width: 100, height: 20, right: 110, bottom: -480 } });
};

async function done(instruction: string, changed: readonly string[]) {
  const untouched = stateExcept(changed);
  const e = makeFormEnv();
  const { task } = await e.run(instruction);
  expect(task.status, `${instruction}: ${task.error ?? JSON.stringify(task.pending ?? {})}`).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(stateExcept(changed)).toEqual(untouched);
  expect(submits()).toBe(0);
  return { e, task };
}

describe('#239 positions and sections on the page: zero model calls, the other duplicate untouched', () => {
  it.each([
    ['Type "a@example.test" into the second Email field', 'shipping-email'],
    ['Type "a@example.test" into the first Email field and verify its value', 'billing-email'],
    ['Type "a@example.test" into the last Email field', 'shipping-email'],
    ['Type "a@example.test" into the Email field #2', 'shipping-email'],
    ['Type "a@example.test" into the Email field in the Shipping section', 'shipping-email'],
    ['Fill the Email field in the "Billing" section with "a@example.test"', 'billing-email'],
    ['Set the Email field in the Billing group to "a@example.test"', 'billing-email'],
  ])('%s', async (instruction, id) => {
    await done(instruction, [id]);
    expect(valueOf(id)).toBe('a@example.test');
  });

  it('both duplicates in one instruction, each verified by its own description', async () => {
    const { task } = await done('Type "b@example.test" into the Email field in the Billing section. Type "s@example.test" into the second Email field. Verify that the first Email field contains "b@example.test".', ['billing-email', 'shipping-email']);
    expect([valueOf('billing-email'), valueOf('shipping-email')]).toEqual(['b@example.test', 's@example.test']);
    expect(task.summary).toContain('the "Email" field in the "Billing" section');
  });

  it('a toggle by section, also by position inside it', async () => {
    await done('Check the News checkbox in the Interests section', ['news']);
    expect(checkedOf('news')).toBe(true);
    await done('Check the second checkbox in the Interests section', ['offers']);
    expect(checkedOf('offers')).toBe(true);
  });

  it('a dropdown by position', async () => {
    document.querySelector('label[for="region"]')!.textContent = 'Plan';
    await done('Select "Region A" from the second Plan dropdown', ['region']);
    expect(valueOf('region')).toBe('region-a-0000');
  });

  it('positions are document positions when an earlier match is scrolled out of view', async () => {
    scrollOff(document.getElementById('billing-email')!);
    await done('Type "a@example.test" into the second Email field', ['shipping-email']);
    expect(valueOf('shipping-email')).toBe('a@example.test');
  });

  it('click and toggle positions too: the 2nd "Remove row" and the first checkbox on a scrolled page', async () => {
    const add = document.getElementById('addrow')!;
    for (let i = 0; i < 3; i++) add.click();
    const buttons = [...document.querySelectorAll('#row-list button')];
    const clicked: number[] = [];
    buttons.forEach((b, i) => b.addEventListener('click', () => void clicked.push(i + 1)));
    scrollOff(buttons[0]!);
    const e = makeFormEnv();
    await e.run('Click the 2nd "Remove row" button');
    expect(clicked).toEqual([2]);
    scrollOff(document.getElementById('news')!);
    await done('Check the first checkbox', ['news']);
    expect(checkedOf('news')).toBe(true);
  });

  it.each(['Click the "Remove row" button', 'Click the "Remove row" button once. Check the News checkbox.'])('an answer to "which one?" is a document position too: %s', async (instruction) => {
    const add = document.getElementById('addrow')!;
    for (let i = 0; i < 3; i++) add.click();
    const rows = [...document.querySelectorAll('#row-list li')];
    rows.forEach((li) => li.querySelector('button')!.addEventListener('click', () => li.remove()));
    scrollOff(rows[0]!.querySelector('button')!);
    const e = makeFormEnv();
    const { task } = await e.run(instruction);
    expect(task.status).toBe('awaiting_user');
    expect(rows.map((r) => r.isConnected)).toEqual([true, true, true]);
    await e.orch.answer(task.id, 'the second one');
    await e.orch.idle(task.id);
    expect(rows.map((r) => r.isConnected)).toEqual([true, false, true]);
    const end = await e.orch.get(task.id);
    expect(end.status).toBe('completed');
    // No model call plans or picks the control (after a question, the native route may still word its summary with one).
    expect(end.metrics?.recent.filter((r) => r.phase !== 'answer') ?? []).toEqual([]);
  });

  it('a protected field by position or section is kept, and refused to the task', async () => {
    const { task } = await done('Type "a@example.test" into the first Email field. Leave the Email field in the Shipping section unchanged.', ['billing-email']);
    expect(task.interaction?.protected).toHaveLength(1);
    expect(task.summary).toContain('is unchanged');
  });

  it('a section that is not on the page, or a position past the matches, types nothing in code', async () => {
    for (const s of ['Type "a@example.test" into the Email field in the Invoices section', 'Type "a@example.test" into the 3rd Email field']) {
      const before = stateExcept([]);
      const e = makeFormEnv();
      const { task } = await e.run(s);
      expect(task.status).not.toBe('completed');
      expect(stateExcept([])).toEqual(before);
      expect(e.performed.filter((a) => a.startsWith('type'))).toEqual([]);
    }
  });
});

describe('#239 labels that look like positions', () => {
  it('"First name" and "Last name" are labels', () => {
    expect(steps('Type Bob into the First name field')).toMatchObject([{ field: { name: 'First name' } }]);
    expect(steps('Type Bob into the Last name field')![0]).not.toHaveProperty('field.ordinal');
  });

  it('a field with the whole label wins, also when disabled; one candidate is not a position', () => {
    const f = { name: 'update', ordinal: -1, whole: 'last update' };
    const field = (ref: string, name: string, extra = {}) => el({ ref, role: 'textbox', name, tag: 'input', editable: true, ...extra });
    const updates = [field('e1', 'Update'), field('e2', 'Update')];
    expect(resolveField(updates, f).map((e) => e.ref)).toEqual(['e2']);
    expect(resolveField([...updates, field('e3', 'Last update')], f).map((e) => e.ref)).toEqual(['e3']);
    expect(resolveField([...updates, field('e3', 'Last update', { disabled: true, editable: false })], f)).toEqual([]);
    expect(resolveField([field('e1', 'Update')], f)).toEqual([]);
  });

  it('a disabled or sensitive field counts as the owner sees it, and is never returned', () => {
    const field = (ref: string, extra = {}) => el({ ref, role: 'textbox', name: 'Code', tag: 'input', editable: true, ...extra });
    const page = [field('e1'), field('e2', { disabled: true, editable: false }), field('e3'), field('e4', { sensitiveField: 'otp' })];
    const at = (ordinal: number) => resolveField(page, { name: 'Code', ordinal }).map((e) => e.ref);
    expect([at(1), at(2), at(3), at(4)]).toEqual([['e1'], [], ['e3'], []]);
  });

  it('mistyped positions, unnamed fields and unnamed sections are not compiled', () => {
    for (const s of ['Type x into the 2th Email field', 'Type x into the 0th Email field', 'Type x into the second field', 'Type x into the Email field in the second section']) expect(steps(s), s).toBeUndefined();
  });

  it('typing into the field the owner protects under the same description is contradictory', () => {
    expect(compileInstruction('Type x into the second Email field. Leave the second Email field unchanged.')).toBeUndefined();
    expect(compileInstruction('Type x into the first Email field. Leave the second Email field unchanged.')).toBeDefined();
    expect(constraintsOf('Leave the Email field in the Shipping section unchanged').protect).toEqual([{ kind: 'field', field: { name: 'Email', inputType: 'email', section: 'Shipping' } }]);
  });

  it('the plan shows the position and section', () => {
    expect(steps('Type x into the second Email field in the Billing section')!.map(describePrimitive)).toEqual(['Enter "x" into the second "Email" field in the "Billing" section']);
  });
});

describe('#239 quoted values', () => {
  it('an apostrophe and ". " inside quotes, in a multi-sentence instruction', async () => {
    await done('Type "O\'Brien. Jr" into the Full name field. Type "It’s fine. Then go" into the Notes field and verify its value. Do not submit the form.', ['fullname', 'notes']);
    expect([valueOf('fullname'), valueOf('notes')]).toEqual(["O'Brien. Jr", 'It’s fine. Then go']);
  });

  it('an inch mark does not open a quotation that hides a prohibition', () => {
    expect(sentences('Set A to 5". Do not submit. Set B to 6".')).toContain('Do not submit');
  });
});

describe('#239 sections in snapshots', () => {
  it('only query snapshots carry them (model context is unchanged), nearest first, controls only', () => {
    document.body.innerHTML = '<section aria-label="Checkout"><fieldset><legend>Billing</legend><input aria-label="Email"><button type="button">Save</button></fieldset></section>';
    const inspector = new DOMInspector(new RefRegistry());
    const [input, button] = inspector.snapshot({ includeHidden: true }).elements;
    expect(input!.sections).toEqual(['Billing', 'Checkout']);
    expect(button!.sections).toBeUndefined();
    expect(inspector.snapshot({}).elements.some((e) => e.sections)).toBe(false);
  });
});
