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
  return collapse([...new Set(ids.split(/\s+/))].map((id) => {
    const reference = root.getElementById(id);
    // A directly referenced hidden node can name a control. Hidden descendants
    // of a visible reference do not contribute.
    return reference ? renderedName(reference, el, hiddenInTree(reference)) : '';
  }).join(' '));
}

function associatedLabels(el: Element): HTMLLabelElement[] {
  const labels = (el as HTMLInputElement).labels;
  if (labels) return Array.from(labels);
  // Retain the label locator fallback for custom controls. Native associations
  // come from the browser, including multiple explicit labels in document order.
  const id = el.getAttribute('id');
  const explicit = id ? Array.from(rootOf(el).querySelectorAll<HTMLLabelElement>(`label[for="${cssEscape(id)}"]`)) : [];
  const wrapped = el.closest('label');
  return wrapped && !explicit.includes(wrapped) ? [...explicit, wrapped] : explicit;
}

/** Labels associated with a form control (explicit `for` and wrapping). */
export function labelText(el: Element): string {
  return nativeLabelName(el) ?? '';
}

function nativeLabelName(el: Element): string | undefined {
  const labels = associatedLabels(el).filter((label) => !hiddenInTree(label));
  return labels.length ? collapse(labels.map((label) => renderedName(label, el)).join(' ')) : undefined;
}

function hiddenFromName(el: Element, style: CSSStyleDeclaration | undefined, includeAria = true): boolean {
  return el.hasAttribute('hidden') || (includeAria && el.getAttribute('aria-hidden') === 'true') || style?.display === 'none' ||
    style?.visibility === 'hidden' || style?.visibility === 'collapse' || style?.contentVisibility === 'hidden';
}

export function composedParent(el: Element): Element | null {
  const root = el.getRootNode();
  return el.assignedSlot ?? el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}

function hiddenInTree(el: Element, includeAria = true): boolean {
  for (let node: Element | null = el; node; node = composedParent(node)) {
    if (hiddenFromName(node, node.ownerDocument.defaultView?.getComputedStyle(node), includeAria)) return true;
  }
  return false;
}

/** Chromium includes rendered CSS strings in a name. Ignore images and other nontext tokens. */
function generatedName(el: Element, pseudo: '::before' | '::after'): string {
  const view = el.ownerDocument.defaultView;
  if (!view?.CSS?.supports('content', '"name"')) return '';
  const content = view.getComputedStyle(el, pseudo).content;
  return /^"((?:[^"\\]|\\.)*)"$/.exec(content)?.[1]?.replace(/\\(["\\])/g, '$1') ?? '';
}

/** Rendered name text, separate from generic DOM text matching. */
function renderedName(root: Element, namedControl: Element, includeHidden = false): string {
  const view = root.ownerDocument.defaultView;
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      parts.push(n.nodeValue ?? '');
      return;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) return;
    const el = n as Element;
    if (el !== root && el === namedControl) return;
    const tag = el.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    const style = view?.getComputedStyle(el);
    if (!includeHidden && hiddenFromName(el, style)) return;
    if (tag === 'br' || tag === 'wbr') { parts.push(' '); return; }
    const label = collapse(el.getAttribute('aria-label'));
    const alt = tag === 'img' ? collapse(el.getAttribute('alt')) : '';
    if (label || alt) { parts.push(' ', label || alt, ' '); return; }
    // Do not turn another form field's live contents into a control name.
    if (el !== root && (tag === 'input' || tag === 'select' || tag === 'textarea')) return;
    const display = style?.display;
    const separates = el !== root && (display && display !== 'none' ? display !== 'inline' : isBlock(tag));
    if (separates) parts.push(' ');
    parts.push(generatedName(el, '::before'));
    const assigned = tag === 'slot' ? (el as HTMLSlotElement).assignedNodes({ flatten: true }) : [];
    for (const child of assigned.length ? assigned : Array.from(el.shadowRoot?.childNodes ?? el.childNodes)) walk(child);
    parts.push(generatedName(el, '::after'));
    if (separates) parts.push(' ');
  };
  walk(root);
  return collapse(parts.join(''));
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
    const kids = e.shadowRoot ? e.shadowRoot.childNodes : e.childNodes;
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
  if (tag === 'input' || tag === 'button' || tag === 'select' || tag === 'textarea' || tag === 'meter' || tag === 'progress' || tag === 'output') {
    const nativeLabel = nativeLabelName(el);
    if (nativeLabel !== undefined) return nativeLabel;
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) {
      const v = collapse((el as HTMLInputElement).value);
      if (v) return v;
      return type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : '';
    }
    if (tag === 'input' && type === 'image') {
      return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title')) || 'Submit';
    }
    if (tag !== 'button') return collapse(el.getAttribute('title')) || collapse(el.getAttribute('placeholder')) || '';
  }
  if (tag === 'img' || tag === 'area') {
    return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title'));
  }
  const role = getRole(el);
  if (NAME_FROM_CONTENT.has(role) || tag === 'summary') {
    // Hidden snapshot entries keep their diagnostic text. They remain marked
    // hidden and cannot be mistaken for a visible control by actionability.
    const t = renderedName(el, el, hiddenInTree(el, false));
    if (t) return t;
  }
  return collapse(el.getAttribute('title'));
}

/** Minimal CSS.escape fallback (jsdom lacks CSS.escape in some versions). */
export function cssEscape(v: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
  return v.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}
