/**
 * #239: deterministic form interactions (the write side) through the REAL ExecutionOrchestrator, BrowserController,
 * SecurityPolicy, ApprovalManager and content-side PageController (FormController, TypingController) on the
 * synthetic fixture page tests/fixtures/forms/form-interactions.html loaded into jsdom. Only the model (a counter that
 * gives up) and the Chrome tab APIs are fakes. Synthetic page, fakes and jsdom: not a live certification.
 *
 * Oracles (#239):
 * - Model calls are 0 for every supported simple operation; ambiguous or unsupported cases fall back to the model.
 * - A failed postcondition after an action is never "completed".
 * - Nothing is submitted unless the owner's instruction asks for it and the approval is given.
 * - Fields the task does not name are byte-for-byte unchanged.
 *
 * Cases that need an interaction-engine change (Session 01) are not here: they live with their patches (see
 * docs/FORM-INTERACTIONS.md, "Engine gaps"). Where today's behaviour is a safe fallback that a patch would turn into a
 * model-free completion, the test asserts only the invariant that holds either way.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../../src/agent/types';
import { ariaChecked, checkedOf, formState, loadFormPage, makeFormEnv, stateExcept, submits, valueOf } from '../agent/formFixture';

const BUDGET_MS = 2_000;
const rows = () => (window as unknown as { rows: number }).rows;
const actions = (t: TaskRecord) => t.log.filter((e) => e.kind === 'action');
const verified = (t: TaskRecord) => t.log.filter((e) => e.kind === 'result' && e.text.startsWith('VERIFIED')).map((e) => e.text);

beforeEach(() => loadFormPage());

/** Runs one supervised instruction (plan approved) and checks the zero-model, completed, in-budget contract. */
async function simple(instruction: string, changed: readonly string[], mode: 'supervised' | 'assisted' | 'autonomous' = 'supervised') {
  const untouched = stateExcept(changed);
  const e = makeFormEnv({ mode });
  const r = await e.run(instruction);
  expect(r.task.status, `${instruction}: ${r.task.error ?? JSON.stringify(r.task.pending ?? {})}`).toBe('completed');
  expect(e.model.calls).toBe(0);
  expect(r.task.stats.modelCalls).toBe(0);
  expect(r.afterApprovalMs).toBeLessThan(BUDGET_MS);
  expect(stateExcept(changed)).toEqual(untouched);
  expect(submits()).toBe(0);
  return { ...r, e };
}

describe('#239 resolution by accessible name, label and role: zero model calls', () => {
  it('runs an approved deterministic selection with no configured model or preflight', async () => {
    let providerLookups = 0;
    let preflights = 0;
    const e = makeFormEnv({
      getProvider: async () => { providerLookups++; throw new Error('No provider configured'); },
      preflight: async () => { preflights++; },
    });
    const r = await e.run('Select Pro from the Plan dropdown');
    expect(r.planApproval).toBe(true);
    expect(r.task.status).toBe('completed');
    expect(valueOf('plan')).toBe('plan-pro-0000');
    expect([providerLookups, preflights, e.model.calls, submits()]).toEqual([0, 0, 0, 0]);
  });

  it('uses the displayed option label and checks the replacement control after a change', async () => {
    const plan = document.querySelector<HTMLSelectElement>('#plan')!;
    plan.options[2]!.label = 'Premium';
    const e = makeFormEnv();
    const out = await e.run('Select Premium from the Plan dropdown and verify the selection');
    expect(out.task.status, out.task.pending?.kind === 'question' ? out.task.pending.question : out.task.error).toBe('completed');
    expect(valueOf('plan')).toBe('plan-pro-0000');
    expect(e.model.calls).toBe(0);

    plan.addEventListener('change', () => {
      const replacement = plan.cloneNode(true) as HTMLSelectElement;
      replacement.options[1]!.label = 'Different plan';
      replacement.value = 'plan-basic-0000';
      plan.replaceWith(replacement);
    }, { once: true });
    const stale = await makeFormEnv().run('Select Basic from the Plan dropdown');
    expect(stale.task.status).not.toBe('completed');
    expect(stale.task.stats.verified).toBe(0);
    expect(submits()).toBe(0);
  });

  it('rechecks consent before routing an approved but unresolved native request to the model', async () => {
    let preflights = 0;
    const e = makeFormEnv({ preflight: async () => { preflights++; } });
    const started = await e.orch.start({ instruction: 'Select Pro from the Plan dropdown', tabId: 1 });
    await e.orch.idle(started.id);
    expect((await e.orch.get(started.id)).status).toBe('awaiting_plan_approval');
    document.getElementById('plan')!.remove();
    e.settings.privacy.allowExternalModelText = false;
    await e.orch.approvePlan(started.id, true);
    await e.orch.idle(started.id);
    const done = await e.orch.get(started.id);
    expect(done.status).toBe('paused');
    expect(done.error).toMatch(/Allow sending page content/);
    expect(e.model.calls).toBe(0);
    expect(preflights).toBe(0);
    expect(submits()).toBe(0);
  });

  it('does not send an unresolved request that is stopped while the model preflight is pending', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const preflight = new Promise<void>((resolve) => { release = resolve; });
    const e = makeFormEnv({ preflight: async () => { enter(); await preflight; } });
    document.getElementById('plan')!.remove();
    const started = await e.orch.start({ instruction: 'Select Pro from the Plan dropdown', tabId: 1 });
    await e.orch.idle(started.id);
    await e.orch.approvePlan(started.id, true);
    await entered;
    const stopping = e.orch.stop(started.id);
    release();
    expect((await stopping).status).toBe('stopped');
    expect(e.model.calls).toBe(0);
    expect(submits()).toBe(0);
  });

  it('text field labelled by <label for>', async () => {
    const { task } = await simple('Type "Synthetic Person" into the Full name field', ['fullname']);
    expect(valueOf('fullname')).toBe('Synthetic Person');
    expect(actions(task)).toHaveLength(1);
  });

  it('number field named by aria-label, read back as a number', async () => {
    await simple('Enter 42 into the Quantity field and verify its value', ['qty']);
    expect(valueOf('qty')).toBe('42');
  });

  it('textarea named by aria-labelledby, with a value containing ". " and an apostrophe', async () => {
    const { task } = await simple('Type "Synthetic note. It\'s fine" into the Notes field', ['notes']);
    expect(valueOf('notes')).toBe("Synthetic note. It's fine");
    expect(actions(task)).toHaveLength(1);
  });

  it('placeholder-only field', async () => {
    await simple('Type "Synthetic City" into the City field', ['city']);
    expect(valueOf('city')).toBe('Synthetic City');
  });

  it('native select: option label differs from its value; the DOM shows the label asked for', async () => {
    const { task } = await simple('Select Pro from the Plan dropdown and verify the selection', ['plan']);
    const plan = document.getElementById('plan') as HTMLSelectElement;
    expect(plan.value).toBe('plan-pro-0000');
    expect(plan.selectedOptions[0]!.textContent).toBe('Pro');
    expect(verified(task).join(' ')).toContain('"Pro" selected');
  });

  it('checkbox, radio and switch by their labels', async () => {
    await simple('Check the News checkbox. Select the Express radio button. Turn on the Alerts switch.', ['news', 'express', 'standard', 'alerts']);
    expect(checkedOf('news')).toBe(true);
    expect(checkedOf('express')).toBe(true);
    expect(checkedOf('standard')).toBe(false);
    expect(ariaChecked('alerts')).toBe('true');
  });

  it('uncheck a checked box', async () => {
    await simple('Uncheck the Updates checkbox', ['updates']);
    expect(checkedOf('updates')).toBe(false);
  });

  it('a multi-field form in one instruction, in every mode, with the protected field verified unchanged', async () => {
    const instruction = 'Type "Synthetic Person" into the Full name field. Enter 7 into the Quantity field. Select Basic from the Plan dropdown. Check the Offers checkbox. Leave the Beta features checkbox unchanged. Do not submit the form.';
    for (const mode of ['supervised', 'assisted', 'autonomous'] as const) {
      loadFormPage();
      const { task } = await simple(instruction, ['fullname', 'qty', 'plan', 'offers'], mode);
      expect([valueOf('fullname'), valueOf('qty'), valueOf('plan'), String(checkedOf('offers'))]).toEqual(['Synthetic Person', '7', 'plan-basic-0000', 'true']);
      expect(checkedOf('beta')).toBe(true);
      expect(task.summary).toContain('Left unchanged as asked (verified)');
    }
  });
});

describe('#239 read-back of actual values and states', () => {
  it('every changed control is read back from the page (VERIFIED evidence per step)', async () => {
    const { task } = await simple('Type "Synthetic Person" into the Full name field. Select Pro from the Plan dropdown. Check the News checkbox.', ['fullname', 'plan', 'news']);
    const v = verified(task).join('\n');
    expect(v).toContain('value is "Synthetic Person" (read from the page)');
    expect(v).toContain('"Pro" selected');
    expect(v).toContain('the "News" checkbox is checked');
  });

  it('a React-style controlled input that re-renders its value on input keeps the typed value', async () => {
    await simple('Type "Synthetic Nick" into the Nickname field', ['nickname']);
    expect(valueOf('nickname')).toBe('Synthetic Nick');
  });

  it('a field whose node is replaced after typing is read back from its replacement', async () => {
    const before = document.getElementById('coupon');
    await simple('Type "SAVE0000" into the Coupon field. Check the News checkbox.', ['coupon', 'news']);
    expect(document.getElementById('coupon')).not.toBe(before);
    expect(valueOf('coupon')).toBe('SAVE0000');
  });

  it('oracle: a controlled field that rejects the value is never reported completed', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Type "REF-0000" into the Reference field. Check the News checkbox.');
    expect(valueOf('reference')).toBe('');
    expect(task.status).not.toBe('completed');
    expect(task.summary ?? '').not.toContain('REF-0000" into');
  });

  it('oracle: a failed postcondition after a non-idempotent click is never completed, and the click is not repeated', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Click the Add row button exactly once. Verify that 2 Remove row buttons appear.');
    expect(rows()).toBe(1);
    expect(task.status).not.toBe('completed');
    expect(task.log.filter((l) => l.kind === 'action' && l.text.includes('Add row'))).toHaveLength(1);
  });

  it('the same click with a postcondition that holds completes with zero model calls', async () => {
    const { task } = await simple('Click the Add row button exactly once. Verify that one Remove row button appears.', []);
    expect(rows()).toBe(1);
    expect(verified(task).join(' ')).toContain('1 new visible "Remove row" button(s)');
  });
});

describe('#239 idempotent operations: a repeat performs no second action', () => {
  it('check, uncheck, radio and switch already in the asked state are not touched', async () => {
    for (const [instruction, id] of [
      ['Check the Updates checkbox', 'updates'],
      ['Uncheck the News checkbox', 'news'],
      ['Select the Standard radio button', 'standard'],
      ['Turn off the Alerts switch', 'alerts'],
    ] as const) {
      loadFormPage();
      const before = formState();
      const { task } = await simple(instruction, [id]);
      expect(actions(task), instruction).toHaveLength(0);
      expect(formState()).toEqual(before);
    }
  });

  it('running the same multi-field instruction twice performs the actions once', async () => {
    const instruction = 'Type "Synthetic Person" into the Full name field. Check the News checkbox. Turn on the Alerts switch.';
    const e = makeFormEnv();
    const first = await e.run(instruction);
    expect(first.task.status).toBe('completed');
    expect(actions(first.task)).toHaveLength(3);
    const after1 = formState();
    let inputs = 0;
    document.addEventListener('input', () => inputs++, true);
    document.addEventListener('change', () => inputs++, true);
    const second = await e.run(instruction);
    expect(second.task.status).toBe('completed');
    expect(actions(second.task)).toHaveLength(0);
    expect(inputs).toBe(0);
    expect(formState()).toEqual(after1);
    expect(e.model.calls).toBe(0);
    expect(second.task.summary).toContain('already');
  });

  it('a selection repeated fires no second input or change event on the page', async () => {
    const e = makeFormEnv();
    await e.run('Select Pro from the Plan dropdown. Check the News checkbox.');
    let events = 0;
    document.getElementById('plan')!.addEventListener('change', () => events++);
    document.getElementById('plan')!.addEventListener('input', () => events++);
    const again = await e.run('Select Pro from the Plan dropdown. Check the News checkbox.');
    expect(again.task.status).toBe('completed');
    expect(events).toBe(0);
    expect(valueOf('plan')).toBe('plan-pro-0000');
  });
});

describe('#239 unrelated fields are preserved byte for byte', () => {
  it('only the named controls change; the unrelated preferences form is identical', async () => {
    const prefs = () => formState(document.getElementById('prefs')!);
    const before = prefs();
    await simple('Type "Synthetic Person" into the Full name field. Select Basic from the Plan dropdown. Uncheck the Updates checkbox.', ['fullname', 'plan', 'updates']);
    expect(prefs()).toEqual(before);
    expect(prefs()).toEqual({ team: 'Synthetic Team 0000', region: 'region-b-0000', beta: 'true', bio: 'Synthetic bio, line one.', light: 'true', darktheme: 'false' });
  });
});

describe('#239 ambiguity and unsupported requests fall back to the model, unchanged', () => {
  it('two fields share the label "Email" (Billing and Shipping): nothing is typed by the engine, the model decides', async () => {
    const before = formState();
    const e = makeFormEnv();
    const { task } = await e.run('Type "person@example.test" into the Email field. Check the News checkbox.');
    expect(e.model.calls).toBeGreaterThan(0);
    expect(task.status).not.toBe('completed');
    expect(valueOf('billing-email')).toBe('');
    expect(valueOf('shipping-email')).toBe('');
    expect(stateExcept(['news'])).toEqual(Object.fromEntries(Object.entries(before).filter(([k]) => k !== 'news')));
  });

  it('a section-scoped name the page does not have ("Billing email") is not guessed', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Type "person@example.test" into the Billing email field. Check the News checkbox.');
    expect(e.model.calls).toBeGreaterThan(0);
    expect(task.status).not.toBe('completed');
    expect(valueOf('billing-email')).toBe('');
  });

  it('an unsupported phrasing ("and press Enter") goes to the model; the engine presses nothing', async () => {
    const e = makeFormEnv();
    await e.run('Type "Synthetic Person" into the Full name field and press Enter');
    expect(e.model.calls).toBeGreaterThan(0);
    expect(submits()).toBe(0);
  });

  it('a value the field cannot hold is the owner’s to correct: nothing is typed, no model call', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Enter abc into the Quantity field. Check the News checkbox.');
    expect(task.status).toBe('awaiting_user');
    expect(JSON.stringify(task.pending)).toContain('not a number');
    expect(valueOf('qty')).toBe('');
    expect(e.model.calls).toBe(0);
  });
});

describe('#239 forms are never submitted unless explicitly authorised', () => {
  it('typing never presses Enter: no submit across every field type', async () => {
    await simple('Type "Synthetic Person" into the Full name field. Enter 3 into the Quantity field. Type "Synthetic note" into the Notes field. Type "Synthetic City" into the City field.', ['fullname', 'qty', 'notes', 'city']);
    expect(submits()).toBe(0);
  });

  it('an in-form toggle without a type (a submit button) asks for approval as "Control submits a form"; rejected, nothing is submitted', async () => {
    const e = makeFormEnv({ approve: (_s, reasons) => !reasons.includes('Control submits a form.') });
    const { task } = await e.run('Turn on the Weekly digest switch');
    expect(e.asked.map((a) => [a.actionType, a.reasons])).toEqual([['check', expect.arrayContaining(['Control submits a form.'])]]);
    expect(submits()).toBe(0);
    expect(ariaChecked('digest')).toBe('false');
    expect(task.status).not.toBe('completed');
  });

  it('the same toggle asks in autonomous mode too (sensitive always asks)', async () => {
    const e = makeFormEnv({ mode: 'autonomous', approve: false });
    await e.run('Turn on the Weekly digest switch. Check the News checkbox.');
    expect(e.asked.some((a) => a.actionType === 'check' && a.reasons.includes('Control submits a form.'))).toBe(true);
    expect(submits()).toBe(0);
  });

  it('a type="button" switch inside the form is not sensitive', async () => {
    const e = makeFormEnv();
    await e.run('Turn on the Alerts switch');
    expect(e.asked).toEqual([]);
    expect(submits()).toBe(0);
  });

  it('an explicit "Click Save profile" asks for approval; only an approved click submits, exactly once', async () => {
    for (const approve of [false, true]) {
      loadFormPage();
      const e = makeFormEnv({ approve });
      await e.run('Click the Save profile button');
      expect(e.asked.filter((a) => a.reasons.includes('Control submits a form.'))).toHaveLength(1);
      expect(submits()).toBe(approve ? 1 : 0);
    }
  });

  it('a select whose page script submits on change: the implicit submit is reported in the action evidence', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Select Newest from the Sort order dropdown. Check the News checkbox.');
    expect(submits()).toBe(1);
    expect(task.log.some((l) => l.kind === 'result' && l.text.includes('the page submitted a form during the change (implicit submit)'))).toBe(true);
  });
});

describe('#239 re-rendered and replaced elements (invariants that hold with or without the engine patches)', () => {
  it('a control re-rendered between resolve and dispatch is never typed twice and never reported done without its value', async () => {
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
    expect(['', 'Synthetic Co']).toContain(valueOf('company'));
    if (task.status === 'completed') expect(valueOf('company')).toBe('Synthetic Co');
    expect(e.performed.filter((p) => p === 'type:ok').length).toBeLessThanOrEqual(1);
    expect(submits()).toBe(0);
  });

  it('a checkbox replaced by a keyed re-render after the change is clicked once and never reported with the wrong state', async () => {
    const e = makeFormEnv();
    const { task } = await e.run('Check the Accept terms checkbox. Check the News checkbox.');
    expect(checkedOf('terms')).toBe(true);
    expect(e.performed.filter((p) => p.startsWith('check:')).length).toBeLessThanOrEqual(2);
    if (task.status === 'completed') expect(checkedOf('terms')).toBe(true);
  });
});

describe('#239 approvals per mode are unchanged', () => {
  const instruction = 'Type "Synthetic Person" into the Full name field. Select Pro from the Plan dropdown. Check the News checkbox.';

  it('supervised: the plan is approved once; low-risk actions ask nothing more', async () => {
    const { planApproval, e } = await simple(instruction, ['fullname', 'plan', 'news'], 'supervised');
    expect(planApproval).toBe(true);
    expect(e.asked).toEqual([]);
  });

  it('assisted: the plan, then every type, select and check asks', async () => {
    const { planApproval, e } = await simple(instruction, ['fullname', 'plan', 'news'], 'assisted');
    expect(planApproval).toBe(true);
    expect(e.asked.map((a) => a.actionType)).toEqual(['type', 'select', 'check']);
    expect(e.asked.every((a) => a.reasons.includes('Execution mode requires approval for this action.'))).toBe(true);
  });

  it('assisted with the first approval rejected: nothing is typed and the task is not completed', async () => {
    const before = formState();
    const e = makeFormEnv({ mode: 'assisted', approve: false });
    const { task } = await e.run(instruction);
    expect(task.status).not.toBe('completed');
    expect(formState()).toEqual(before);
    expect(e.asked.filter((a) => a.actionType === 'type')).toHaveLength(1);
  });

  it('autonomous: no plan approval and no low-risk approvals, still zero model calls', async () => {
    const { planApproval, e } = await simple(instruction, ['fullname', 'plan', 'news'], 'autonomous');
    expect(planApproval).toBe(false);
    expect(e.asked).toEqual([]);
  });

  it('a rejected plan performs nothing', async () => {
    const before = formState();
    const e = makeFormEnv();
    const { task } = await e.run(instruction, { approvePlan: false });
    expect(formState()).toEqual(before);
    expect(e.performed).toEqual([]);
    expect(task.status).not.toBe('completed');
  });
});
