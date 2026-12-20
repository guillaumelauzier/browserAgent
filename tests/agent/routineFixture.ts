/**
 * A stateful synthetic page for the owner's routine-action baseline (#174, #239): text fields that can be replaced,
 * cleared and appended to, two checkboxes, a Country dropdown, a list of rows each with a Delete button, an Add
 * item button, a Save button and a submit button. Shared by the integration tests (fake executor) and the benchmark
 * (behind the real BrowserController). Synthetic data only; no real site, no real model.
 */
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement, SelectOption } from '../../src/shared/types/results';
import { el, ok } from './helpers';

export const ROUTINE_URL = 'https://routine.example.test/form';

export interface RoutineOptions {
  rows?: number;
  name?: string;
  notes?: string;
  terms?: boolean;
  /** The page ignores typing (the value never changes). */
  ignoresTyping?: boolean;
}

const COUNTRIES: [string, string][] = [
  ['France', 'fr'],
  ['Canada', 'ca'],
  ['Japan', 'jp'],
];

export function routinePage(o: RoutineOptions = {}) {
  const state = {
    name: o.name ?? 'Alice',
    notes: o.notes ?? 'Call back',
    email: '',
    terms: o.terms ?? false,
    newsletter: true,
    country: 'fr',
    rows: Array.from({ length: o.rows ?? 3 }, (_, i) => i + 1),
    nextRow: (o.rows ?? 3) + 1,
    saves: 0,
    submitted: 0,
  };
  const actions: BrowserAction[] = [];
  const options = (): SelectOption[] => COUNTRIES.map(([text, value]) => ({ text, value, selected: value === state.country, disabled: false }));
  const elements = (): ResolvedElement[] => [
    el({ ref: 'n1', role: 'textbox', name: 'Name', tag: 'input', type: 'text', editable: true, value: state.name, inForm: true }),
    el({ ref: 'n2', role: 'textbox', name: 'Notes', tag: 'textarea', editable: true, value: state.notes, inForm: true }),
    el({ ref: 'n3', role: 'textbox', name: 'Email', tag: 'input', type: 'email', editable: true, value: state.email, inForm: true }),
    el({ ref: 'n4', role: 'checkbox', name: 'Terms', tag: 'input', type: 'checkbox', checked: state.terms, inForm: true }),
    el({ ref: 'n5', role: 'checkbox', name: 'Newsletter', tag: 'input', type: 'checkbox', checked: state.newsletter, inForm: true }),
    el({ ref: 'n6', role: 'combobox', name: 'Country', tag: 'select', value: state.country, selectedText: COUNTRIES.find(([, v]) => v === state.country)?.[0] ?? '', options: options(), optionCount: COUNTRIES.length, inForm: true }),
    ...state.rows.map((r) => el({ ref: `row${r}`, role: 'button', name: 'Delete', tag: 'button', type: 'button' })),
    el({ ref: 'n7', role: 'button', name: 'Add item', tag: 'button', type: 'button' }),
    el({ ref: 'n8', role: 'button', name: 'Save', tag: 'button', type: 'button' }),
    el({ ref: 'n9', role: 'button', name: 'Submit', tag: 'button', type: 'submit', inForm: true }),
  ];
  const snapshot = (): PageSnapshot => ({ url: ROUTINE_URL, title: 'Synthetic routine form', documentId: 'd1', viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: elements(), truncated: 0, frames: [], headings: [] });
  const field = (ref: string): 'name' | 'notes' | 'email' | undefined => (ref === 'n1' ? 'name' : ref === 'n2' ? 'notes' : ref === 'n3' ? 'email' : undefined);
  /** Applies one action to the page; false when the target is not on the page. */
  const apply = (a: BrowserAction): boolean => {
    const ref = 'target' in a && a.target && 'ref' in a.target ? a.target.ref : undefined;
    switch (a.type) {
      case 'type': {
        const f = ref && field(ref);
        if (!f) return false;
        if (!o.ignoresTyping) state[f] = a.clear === false ? state[f] + a.text : a.text;
        if (a.pressEnter) state.submitted++;
        return true;
      }
      case 'select': {
        const hit = COUNTRIES.find(([t, v]) => t.toLowerCase() === a.value.toLowerCase() || v === a.value);
        if (!hit || ref !== 'n6') return false;
        state.country = hit[1];
        return true;
      }
      case 'check':
        if (ref === 'n4') state.terms = a.checked;
        else if (ref === 'n5') state.newsletter = a.checked;
        else return false;
        return true;
      case 'click': {
        if (ref?.startsWith('row')) {
          const r = Number(ref.slice(3));
          if (!state.rows.includes(r)) return false;
          state.rows = state.rows.filter((x) => x !== r);
        } else if (ref === 'n7') state.rows.push(state.nextRow++);
        else if (ref === 'n8') state.saves++;
        else if (ref === 'n9') state.submitted++;
        else if (ref === 'n4') state.terms = !state.terms;
        else if (ref === 'n5') state.newsletter = !state.newsletter;
        else return false;
        return true;
      }
      default:
        return true;
    }
  };
  /** The fake executor of the integration tests (no BrowserController). */
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    actions.push(a);
    return ok(a, apply(a) ? 'verified' : 'failed');
  };
  return { state, actions, elements, snapshot, apply, execute };
}

export type RoutinePage = ReturnType<typeof routinePage>;
