import { AgentError } from '../../shared/types/results';
import { collapse } from '../dom/accessibility';
import { isEditable } from '../dom/DOMInspector';
import { assertActionable } from './actionability';
import { keyDown, keyUp } from './keyboard';

export interface TypeOptions {
  clear: boolean;
  /** Dispatch per-character key events (slower, more realistic). Default: true for short text. */
  perCharacter?: boolean;
}

export interface TypeOutcome {
  element: Element;
  value: string;
  mode: 'replace' | 'append';
  /** The value the field should have, where the browser may write it differently from the text. */
  expected?: string;
}

const PER_CHAR_LIMIT = 80;

/** The browser empties these fields when the value is not complete, so a part of it ("2", "-", "1.") cannot be entered (#447). */
const WHOLE_VALUE = new Set(['date', 'time', 'month', 'week', 'datetime-local', 'number']);

type TextField = HTMLInputElement | HTMLTextAreaElement;

function isTextField(el: Element): el is TextField {
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea';
}

/** Value setter that bypasses framework instance overrides (React tracks `value` on the instance). */
function setNativeValue(el: TextField, value: string): void {
  const proto = el.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function takesWholeValue(el: Element): el is HTMLInputElement {
  return el.tagName.toLowerCase() === 'input' && WHOLE_VALUE.has((el as HTMLInputElement).type);
}

/** The value as this kind of field stores it. Throws when the field does not accept it. */
function acceptedValue(el: HTMLInputElement, text: string): string {
  const value = el.type === 'number' ? text.trim().replace(/^\+/, '') : text.trim();
  const probe = el.ownerDocument.createElement('input');
  probe.type = el.type;
  probe.value = value;
  if (value && !probe.value) throw new AgentError('INVALID_ACTION', `The text is not a complete value for a field of type "${el.type}". The field was not changed.`);
  return probe.value;
}

export function readValue(el: Element): string {
  if (isTextField(el)) return el.value;
  return collapse((el as HTMLElement).innerText ?? el.textContent);
}

/**
 * Types text in a way that works with plain inputs and framework-controlled
 * inputs (React, Vue, Angular): tries execCommand('insertText') which fires
 * native beforeinput/input events, and falls back to the native value setter
 * plus synthetic InputEvent.
 */
export class TypingController {
  /** Resolves the actual editable element: labels → control; wrappers with a single editable descendant. */
  resolveEditable(el: Element): Element {
    if (isEditable(el)) return el;
    const control = (el as HTMLLabelElement).control;
    if (control && isEditable(control)) return control;
    const inner = Array.from(el.querySelectorAll('input, textarea, [contenteditable]')).filter(isEditable);
    if (inner.length === 1) return inner[0]!;
    throw new AgentError('TARGET_NOT_INTERACTABLE', `Element <${el.tagName.toLowerCase()}> is not an editable field.`);
  }

  type(target: Element, text: string, opts: TypeOptions): TypeOutcome {
    const el = this.resolveEditable(target);
    assertActionable(el, { checkOcclusion: false });
    const doc = el.ownerDocument;
    const before = readValue(el);
    const whole = takesWholeValue(el) ? acceptedValue(el, opts.clear ? text : before + text) : undefined;
    (el as HTMLElement).focus({ preventScroll: true });
    if (whole !== undefined) return this.enterWhole(el as HTMLInputElement, text, whole, opts.perCharacter ?? true);

    if (opts.clear) this.clear(el);
    else this.moveCaretToEnd(el);

    const perChar = opts.perCharacter ?? text.length <= PER_CHAR_LIMIT;
    if (perChar) {
      for (const ch of text) {
        const proceed = keyDown(el, ch);
        if (proceed) this.insert(el, ch, doc);
        keyUp(el, ch);
      }
    } else {
      this.insert(el, text, doc);
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
    const mode = opts.clear || !before ? 'replace' : 'append';
    return { element: el, value: readValue(el), mode };
  }

  /** The page sees every key, and the value changes once. A page that blocks a key keeps its value: a part would be another value. */
  private enterWhole(el: HTMLInputElement, text: string, value: string, keys: boolean): TypeOutcome {
    const typed = keys ? [...text] : [];
    const last = typed.pop();
    let proceed = true;
    for (const ch of typed) {
      proceed = keyDown(el, ch) && proceed;
      keyUp(el, ch);
    }
    if (last !== undefined) proceed = keyDown(el, last) && proceed;
    if (proceed && (el.value !== value || el.validity.badInput)) {
      el.select();
      if (el.type !== 'number' || !this.execInsert(el.ownerDocument, value) || el.value !== value) {
        setNativeValue(el, value);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: value }));
      }
    }
    if (last !== undefined) keyUp(el, last);
    if (proceed) el.dispatchEvent(new Event('change', { bubbles: true }));
    return { element: el, value: el.value, mode: 'replace', expected: value };
  }

  private clear(el: Element): void {
    if (isTextField(el)) {
      el.select?.();
      if (!this.execInsert(el.ownerDocument, '') || el.value !== '') {
        setNativeValue(el, '');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      }
      return;
    }
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    sel?.removeAllRanges();
    sel?.addRange(range);
    if (!el.ownerDocument.execCommand?.('delete') || collapse(el.textContent)) {
      el.textContent = '';
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
    }
  }

  private moveCaretToEnd(el: Element): void {
    if (isTextField(el)) {
      try {
        const len = el.value.length;
        el.setSelectionRange(len, len);
      } catch {
        /* some input types (email, number) do not support selection */
      }
      return;
    }
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel?.removeAllRanges();
    sel?.addRange(range);
  }

  private execInsert(doc: Document, text: string): boolean {
    try {
      return typeof doc.execCommand === 'function' && doc.execCommand('insertText', false, text);
    } catch {
      return false;
    }
  }

  private insert(el: Element, text: string, doc: Document): void {
    if (isTextField(el)) {
      const expected = this.expectedAfterInsert(el, text);
      if (this.execInsert(doc, text) && el.value === expected) return;
      setNativeValue(el, expected);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return;
    }
    if (this.execInsert(doc, text)) return;
    el.appendChild(doc.createTextNode(text));
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }

  private expectedAfterInsert(el: TextField, text: string): string {
    let start: number | null = null;
    let end: number | null = null;
    try {
      start = el.selectionStart;
      end = el.selectionEnd;
    } catch {
      /* unsupported type */
    }
    if (start === null || end === null) return el.value + text;
    return el.value.slice(0, start) + text + el.value.slice(end);
  }
}
