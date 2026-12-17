/** Keyboard event helpers. */

const NAMED_KEYS: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  space: { key: ' ', code: 'Space', keyCode: 32 },
};

export function keyInfo(key: string): { key: string; code: string; keyCode: number } {
  const named = NAMED_KEYS[key.toLowerCase()];
  if (named) return named;
  if (key.length === 1) {
    const upper = key.toUpperCase();
    const code = /[A-Z]/.test(upper) ? `Key${upper}` : /[0-9]/.test(key) ? `Digit${key}` : '';
    return { key, code, keyCode: upper.charCodeAt(0) };
  }
  return { key, code: key, keyCode: 0 };
}

/** Dispatches keydown (+keypress for printable keys); returns false if keydown was default-prevented. */
export function keyDown(el: Element, key: string): boolean {
  const info = keyInfo(key);
  const init = { ...info, bubbles: true, cancelable: true, composed: true, which: info.keyCode } as KeyboardEventInit;
  const ok = el.dispatchEvent(new KeyboardEvent('keydown', init));
  if (ok && (info.key.length === 1 || info.key === 'Enter')) el.dispatchEvent(new KeyboardEvent('keypress', init));
  return ok;
}

export function keyUp(el: Element, key: string): void {
  const info = keyInfo(key);
  el.dispatchEvent(new KeyboardEvent('keyup', { ...info, bubbles: true, cancelable: true, composed: true, which: info.keyCode } as KeyboardEventInit));
}
