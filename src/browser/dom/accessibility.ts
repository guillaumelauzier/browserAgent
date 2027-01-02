/**
 * Pragmatic subset of WAI-ARIA role mapping and accessible-name computation.
 * Not a full accname-1.2 implementation: it covers the cases that matter for
 * targeting (labels, aria-label(ledby), text content, alt, title, placeholder).
 * Content-script only.
 */

export const collapse = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

const INPUT_ROLE: Record<string, string> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
  email: 'textbox',
  tel: 'textbox',
  text: 'textbox',
  url: 'textbox',
  password: 'textbox',
  date: 'textbox',
  'datetime-local': 'textbox',
  month: 'textbox',
  time: 'textbox',
  week: 'textbox',
  color: 'button',
  file: 'button',
};

export function implicitRole(el: Element): string {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case 'a':
    case 'area':
      return el.hasAttribute('href') ? 'link' : 'generic';
    case 'button':
      return 'button';
    case 'summary':
      return 'button';
    case 'input': {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'hidden') return 'none';
      if ((type === 'text' || type === 'search' || type === 'email' || type === 'tel' || type === 'url') && el.hasAttribute('list')) return 'combobox';
      return INPUT_ROLE[type] ?? 'textbox';
    }
    case 'select': {
      const s = el as HTMLSelectElement;
      return s.multiple || s.size > 1 ? 'listbox' : 'combobox';
    }
    case 'textarea':
      return 'textbox';
    case 'option':
      return 'option';
    case 'img':
      return el.getAttribute('alt') === '' ? 'presentation' : 'img';
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6':
      return 'heading';
    case 'nav':
      return 'navigation';
    case 'main':
      return 'main';
    case 'form':
      return 'form';
    case 'table':
      return 'table';
    case 'ul':
    case 'ol':
      return 'list';
    case 'li':
      return 'listitem';
    case 'dialog':
      return 'dialog';
    case 'label':
      return 'label';
    default:
      if (isContentEditable(el)) return 'textbox';
      return 'generic';
  }
}

export function getRole(el: Element): string {
  const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
  if (explicit) return explicit.toLowerCase();
  return implicitRole(el);
}

export function isContentEditable(el: Element): boolean {
  const attr = el.getAttribute('contenteditable');
  if (attr === null) return (el as HTMLElement).isContentEditable === true && el.parentElement?.closest('[contenteditable]') === null;
  return attr === '' || attr.toLowerCase() === 'true' || attr.toLowerCase() === 'plaintext-only';
}

let nativeChildren: ((this: Element) => HTMLCollection) | undefined;

/**
 * The element children. Never read `el.children` of an element that can be a form: a field named "children" takes its
 * place there, and everything in the form would be missed.
 */
export function childrenOf(el: Element): Element[] {
  // Looked up on first use: the background imports this file too, and has no DOM.
  nativeChildren ??= Object.getOwnPropertyDescriptor(Element.prototype, 'children')!.get as (this: Element) => HTMLCollection;
  return Array.from(nativeChildren.call(el));
}

function rootOf(el: Element): Document | ShadowRoot {
  const r = el.getRootNode();
  return r instanceof ShadowRoot || r instanceof Document ? r : el.ownerDocument;
}

function textOfIds(el: Element, ids: string): string {
  const root = rootOf(el);
  return collapse(
    ids
      .split(/\s+/)
      .map((id) => (root as Document).getElementById?.(id) ?? el.ownerDocument.getElementById(id))
      .filter((n): n is HTMLElement => !!n)
      .map((n) => n.textContent)
      .join(' '),
  );
}

/** Labels associated with a form control (explicit `for` and wrapping). */
export function labelText(el: Element): string {
  const parts: string[] = [];
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length) {
    for (const l of Array.from(labels)) parts.push(textWithoutControls(l));
  } else {
    const id = el.getAttribute('id');
    if (id) {
      const root = rootOf(el);
      const l = root.querySelector?.(`label[for="${cssEscape(id)}"]`);
      if (l) parts.push(textWithoutControls(l));
    }
    const wrap = el.closest('label');
    if (wrap) parts.push(textWithoutControls(wrap));
  }
  return collapse(parts.join(' '));
}

/** Text of a label, preserving rendered word boundaries and excluding nested controls. */
function textWithoutControls(label: Element): string {
  let out = '';
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) out += n.textContent ?? '';
    else if (n.nodeType === Node.ELEMENT_NODE) {
      const e = n as Element;
      const tag = e.tagName.toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'script' || tag === 'style') return;
      const display = e.ownerDocument.defaultView?.getComputedStyle(e).display;
      const separatesWords = display !== 'none' && (tag === 'br' || (display ? display !== 'inline' : isBlock(tag)));
      if (separatesWords) out += ' ';
      for (const c of Array.from(n.childNodes)) walk(c);
      if (separatesWords) out += ' ';
    }
  };
  for (const child of Array.from(label.childNodes)) walk(child);
  return collapse(out);
}

const NAME_FROM_CONTENT = new Set([
  'button', 'link', 'heading', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem',
  'cell', 'columnheader', 'rowheader', 'checkbox', 'radio', 'switch', 'tooltip', 'listitem', 'gridcell', 'row', 'label',
]);

/** Text content with <img alt> included and hidden/script content excluded. */
export function contentText(el: Element, maxLen = 500): string {
  let out = '';
  const walk = (n: Node) => {
    if (out.length > maxLen) return;
    if (n.nodeType === Node.TEXT_NODE) {
      out += n.textContent ?? '';
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const e = n as Element;
    const tag = e.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    if (e.getAttribute('aria-hidden') === 'true' || e.hasAttribute('hidden')) return;
    if (tag === 'img') {
      out += ` ${e.getAttribute('alt') ?? ''} `;
      return;
    }
    if (tag === 'input') {
      const t = (e.getAttribute('type') ?? '').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') out += ` ${(e as HTMLInputElement).value} `;
      return;
    }
    if (tag === 'br') out += ' ';
    // What a slot shows is what was put into it from outside; its own children are only the fallback.
    const slotted = tag === 'slot' && typeof (e as HTMLSlotElement).assignedNodes === 'function' ? (e as HTMLSlotElement).assignedNodes({ flatten: true }) : [];
    const kids = e.shadowRoot ? e.shadowRoot.childNodes : slotted.length ? slotted : e.childNodes;
    for (const c of Array.from(kids)) walk(c);
    if (isBlock(tag)) out += ' ';
  };
  walk(el);
  return collapse(out).slice(0, maxLen);
}

const isBlock = (tag: string) => /^(div|p|li|tr|td|th|h[1-6]|section|article|header|footer|nav|ul|ol|table|form|label)$/.test(tag);

export function accessibleName(el: Element): string {
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const t = textOfIds(el, labelledBy);
    if (t) return t;
  }
  const ariaLabel = collapse(el.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;

  const tag = el.tagName.toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'meter' || tag === 'progress') {
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
      const v = collapse((el as HTMLInputElement).value);
      if (v) return v;
      return type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '';
    }
    if (tag === 'input' && type === 'image') {
      return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title')) || 'Submit';
    }
    const l = labelText(el);
    if (l) return l;
    return collapse(el.getAttribute('title')) || collapse(el.getAttribute('placeholder')) || '';
  }
  if (tag === 'img' || tag === 'area') {
    return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title'));
  }
  const role = getRole(el);
  if (NAME_FROM_CONTENT.has(role) || tag === 'summary') {
    const t = contentText(el, 200);
    if (t) return t;
  }
  return collapse(el.getAttribute('title'));
}

/** Minimal CSS.escape fallback (jsdom lacks CSS.escape in some versions). */
export function cssEscape(v: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
  return v.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}
