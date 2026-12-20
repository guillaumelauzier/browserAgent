import { AgentError } from '../../shared/types/results';
import { collapse, getRole } from '../dom/accessibility';
import { checkedState } from '../dom/DOMInspector';
import { assertActionable } from './actionability';
import type { ClickController } from './ClickController';

/** Native <select> and checkbox/radio/switch handling. */
export class FormController {
  constructor(private readonly clicker: ClickController) {}

  select(el: Element, value: string): { value: string; label: string; changed: boolean } {
    if (el.tagName.toLowerCase() !== 'select') {
      throw new AgentError(
        'TARGET_NOT_INTERACTABLE',
        `select only supports native <select> elements; this is role=${getRole(el)}. For custom dropdowns, click the control and then click the option.`,
      );
    }
    const sel = el as HTMLSelectElement;
    assertActionable(sel, { checkOcclusion: false });
    const wanted = collapse(value).toLowerCase();
    const options = Array.from(sel.options);
    const opt =
      options.find((o) => o.value === value) ??
      options.find((o) => collapse(o.label || o.text).toLowerCase() === wanted) ??
      options.find((o) => o.value.toLowerCase() === wanted);
    if (!opt) {
      throw new AgentError('TARGET_NOT_FOUND', `No option "${value}" in select. Options: ${options.slice(0, 20).map((o) => collapse(o.text)).join(', ')}`, false);
    }
    if (opt.disabled) throw new AgentError('TARGET_NOT_INTERACTABLE', `Option "${collapse(opt.text)}" is disabled.`);
    // Idempotent (Live Test 08): an option already selected is left as it is; no input or change event is fired.
    if (opt.selected && sel.value === opt.value) return { value: sel.value, label: collapse(opt.text), changed: false };
    sel.focus({ preventScroll: true });
    const proto = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (proto) proto.call(sel, opt.value);
    else sel.value = opt.value;
    opt.selected = true;
    sel.dispatchEvent(new Event('input', { bubbles: true }));
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { value: sel.value, label: collapse(sel.selectedOptions[0]?.text ?? ''), changed: true };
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
