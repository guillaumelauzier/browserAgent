import { assertActionable, type Point } from './actionability';

export interface ClickOptions {
  /** Skip the occlusion hit-test (use with care: the click may land on the wrong element). */
  force?: boolean;
  /**
   * Input strategy. 'dom' dispatches synthetic events from the content script.
   * 'cdp' (trusted input via chrome.debugger) is reserved for Milestone 4.
   */
  strategy?: 'dom';
  button?: 'left' | 'middle' | 'right';
}

/**
 * Dispatches a realistic pointer/mouse event sequence. Frameworks listen to
 * different events (pointerdown, mousedown, click), so all of them are sent in
 * browser order. Events are not `isTrusted`; see ARCHITECTURE.md §3.
 */
export class ClickController {
  click(el: Element, opts: ClickOptions = {}): Point {
    const point = assertActionable(el, { checkOcclusion: !opts.force });
    // Use the element's own realm constructors (correct for same-origin iframes too).
    const view = (el.ownerDocument.defaultView ?? window) as Window & typeof globalThis;
    const MouseEv = view.MouseEvent;
    const button = opts.button === 'right' ? 2 : opts.button === 'middle' ? 1 : 0;
    const common = { bubbles: true, cancelable: true, composed: true, clientX: point.x, clientY: point.y, button, buttons: button === 0 ? 1 : 0 };
    const PointerEv: typeof PointerEvent | typeof MouseEvent = typeof view.PointerEvent === 'function' ? view.PointerEvent : MouseEv;
    const pointer = { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true };

    el.dispatchEvent(new PointerEv('pointerover', pointer));
    el.dispatchEvent(new MouseEv('mouseover', common));
    el.dispatchEvent(new PointerEv('pointerdown', pointer));
    const proceed = el.dispatchEvent(new MouseEv('mousedown', common));
    if (proceed) focusFor(el);
    el.dispatchEvent(new PointerEv('pointerup', { ...pointer, buttons: 0 }));
    el.dispatchEvent(new MouseEv('mouseup', { ...common, buttons: 0 }));
    if (button === 0) {
      // HTMLElement.click() runs activation behaviour (links, checkboxes, form submit buttons, <summary>).
      if (el instanceof HTMLElement) el.click();
      else el.dispatchEvent(new MouseEv('click', { ...common, buttons: 0 }));
    } else if (button === 2) {
      el.dispatchEvent(new MouseEv('contextmenu', { ...common, buttons: 0 }));
    }
    return point;
  }
}

function focusFor(el: Element): void {
  const target = (el.closest('a[href], button, input, select, textarea, [tabindex], [contenteditable]') ?? el) as HTMLElement;
  if (typeof target.focus === 'function') target.focus({ preventScroll: true });
}
