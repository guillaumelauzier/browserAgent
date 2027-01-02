import { AgentError } from '../../shared/types/results';
import { collapse, getRole } from '../dom/accessibility';
import { checkedState } from '../dom/DOMInspector';
import { assertActionable } from './actionability';
import type { ClickController } from './ClickController';

const labelOf = (o: HTMLOptionElement) => collapse(o.label || o.text);

/** Native <select> and checkbox/radio/switch handling. */
export class FormController {
  constructor(private readonly clicker: ClickController) {}

  select(el: Element, value: string): { value: string; label: string; changed: boolean; verified: boolean } {
    if (el.tagName.toLowerCase() !== 'select') {
      throw new AgentError(
        'TARGET_NOT_INTERACTABLE',
        `select only supports native <select> elements; this is role=${getRole(el)}. For custom dropdowns, click the control and then click the option.`,
      );
    }
    const sel = el as HTMLSelectElement;
    // A styled list often keeps its native one off the page, and it still does the work.
    assertActionable(sel, { checkOcclusion: false, allowOffPage: true });
    const wanted = collapse(value).toLowerCase();
    const options = Array.from(sel.options);
    const exact = options.filter((o) => o.value === value);
    const labels = exact.length ? exact : options.filter((o) => labelOf(o).toLowerCase() === wanted);
    const matches = labels.length ? labels : options.filter((o) => o.value.toLowerCase() === wanted);
    if (!matches.length) {
      throw new AgentError('TARGET_NOT_FOUND', `No option "${value}" in select. Options: ${options.slice(0, 20).map(labelOf).join(', ')}`, false);
    }
    if (matches.length > 1) throw new AgentError('AMBIGUOUS_TARGET', 'Several options match the requested selection. Choose a unique option.');
    const opt = matches[0]!;
    if (opt.disabled || opt.closest('optgroup')?.disabled) throw new AgentError('TARGET_NOT_INTERACTABLE', `Option "${labelOf(opt)}" is disabled.`);
    const expectedValue = opt.value;
    const expectedLabel = labelOf(opt);
    const read = (changed: boolean) => ({ ...this.selected(sel, expectedValue, expectedLabel), changed });
    if (sel.selectedOptions[0] === opt) return read(false);
    sel.focus({ preventScroll: true });
    const proto = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (proto) proto.call(sel, opt.value);
    else sel.value = opt.value;
    opt.selected = true;
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return read(true);
  }

  /** What a list shows now, compared with the option that was chosen, including a label attribute that differs from its inner text. */
  selected(sel: HTMLSelectElement, value: string, label: string): { value: string; label: string; verified: boolean } {
    const current = sel.selectedOptions[0];
    const now = current ? labelOf(current) : '';
    return { value: sel.value, label: now, verified: !!current && current.value === value && now === label };
  }

  /** The state of a checkbox, radio or switch, or of the control a label stands for. */
  checked(el: Element): boolean | undefined {
    return checkedState((el as HTMLLabelElement).control ?? el);
  }

  /** Sets a checkbox/radio/switch to the desired state by clicking it if needed. */
  setChecked(el: Element, checked: boolean): { checked: boolean | undefined; clicked: boolean } {
    const control = ((el as HTMLLabelElement).control ?? el) as Element;
    const current = checkedState(control);
    if (current === undefined) {
      throw new AgentError('TARGET_NOT_INTERACTABLE', `Element role=${getRole(control)} has no checked state.`);
    }
    if (current === checked) return { checked: current, clicked: false };
    if (!checked && control instanceof HTMLInputElement && control.type === 'radio') {
      throw new AgentError('INVALID_ACTION', 'A radio button cannot be unchecked directly; check another option in the group.');
    }
    this.clicker.click(el);
    return { checked: checkedState(control), clicked: true };
  }
}
