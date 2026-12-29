/** Reading the page for the accessibility checks: rendered tree, names, roles, selectors. Runs in the page; never changes it. */
import type { QaElement } from '../types';
import { accessibleName, childrenOf, collapse, contentText, cssEscape, implicitRole, isContentEditable, labelText } from '../../browser/dom/accessibility';

const ROLES = new Set((
  'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img image insertion link list listbox listitem log main mark marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph presentation progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript suggestion superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'
).split(' '));
const LANDMARK_TAG: Record<string, string> = { header: 'banner', footer: 'contentinfo', aside: 'complementary', main: 'main', nav: 'navigation', search: 'search' };
const FROM_CONTENT = new Set(['button', 'link', 'heading', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'checkbox', 'radio', 'switch']);

/** Separates a shadow host or a frame from what is inside it. */
export const PIERCE = ' >>> ';
export const isField = (el: Element): boolean => el.matches('input:not([type="hidden"],[type="button"],[type="submit"],[type="reset"],[type="image"]),select,textarea');

/** Address without query and fragment: they can carry personal data. */
export function bareUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.origin === 'null' ? `${u.protocol}${u.pathname}` : `${u.origin}${u.pathname}`;
  } catch {
    return '';
  }
}

/** The document in a frame, or null when it belongs to another origin. */
export function frameDocument(el: Element): Document | null {
  try {
    const d = (el as HTMLIFrameElement).contentDocument;
    return d?.location ? d : null;
  } catch {
    return null;
  }
}

export const isFrame = (el: Element): boolean => el.localName === 'iframe' || el.localName === 'frame';

/** True when the element has a closed shadow root (only an extension can ask). */
function closedRoot(el: Element): boolean {
  if (el.shadowRoot) return false;
  const dom = typeof chrome !== 'undefined' ? (chrome as { dom?: { openOrClosedShadowRoot?(e: Element): ShadowRoot | null } }).dom : undefined;
  if (dom?.openOrClosedShadowRoot) {
    try {
      return !!dom.openOrClosedShadowRoot(el);
    } catch {
      return false;
    }
  }
  // Without that API: a custom element that draws something although it holds nothing.
  if (!el.localName.includes('-') || el.childNodes.length) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}

/** Parent in the rendered (flat) tree. */
export function flatParent(el: Element): Element | null {
  if (el.assignedSlot) return el.assignedSlot;
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode() as Partial<ShadowRoot>;
  return root.host ?? null;
}

export function flatChildren(el: Element): Element[] {
  if (el.shadowRoot) return Array.from(el.shadowRoot.children);
  if (el.localName === 'slot') {
    const given = (el as HTMLSlotElement).assignedElements();
    if (given.length) return given;
  }
  return childrenOf(el);
}

export function closest(el: Element, test: (e: Element) => boolean): Element | null {
  for (let n: Element | null = el; n; n = flatParent(n)) if (test(n)) return n;
  return null;
}

export const contains = (outer: Element, inner: Element): boolean => closest(inner, (e) => e === outer) !== null;

export function matchesAny(el: Element, selectors: string[] | undefined): boolean {
  return !!selectors?.some((s) => {
    try {
      return closest(el, (e) => e.matches(s)) !== null;
    } catch {
      return false;
    }
  });
}

/** Native disabled only: an aria-disabled control stays focusable. */
export function nativelyDisabled(el: Element): boolean {
  if (!el.matches('button,input,select,textarea,fieldset,optgroup,option')) return false;
  if (el.hasAttribute('disabled')) return true;
  for (let fs = el.parentElement?.closest('fieldset[disabled]'); fs; fs = fs.parentElement?.closest('fieldset[disabled]')) {
    const legend = Array.from(fs.children).find((c) => c.localName === 'legend');
    if (!legend?.contains(el)) return true;
  }
  return false;
}

export class PageDom {
  readonly win: Window & typeof globalThis;
  /** Every element of the rendered tree, in reading order. */
  readonly all: Element[] = [];
  readonly closedHosts: Element[] = [];
  readonly truncated: boolean;
  /** An open modal dialog (showModal): the browser makes everything else inert. */
  readonly modal: Element | null;
  readonly modalCount: number;
  private readonly styles = new Map<Element, CSSStyleDeclaration>();
  private readonly renderedMemo = new Map<Element, boolean>();

  constructor(readonly doc: Document, readonly prefix = '', maxElements = 5_000) {
    this.win = doc.defaultView as Window & typeof globalThis;
    const stack: Element[] = doc.documentElement ? [doc.documentElement] : [];
    let truncated = false;
    while (stack.length) {
      const el = stack.pop()!;
      if (/^(head|script|style|noscript|template)$/.test(el.localName)) continue;
      if (this.all.length >= maxElements) {
        truncated = true;
        break;
      }
      this.all.push(el);
      if (closedRoot(el)) this.closedHosts.push(el);
      const kids = flatChildren(el);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
    }
    this.truncated = truncated;
    const modals = this.all.filter((e) => e.localName === 'dialog' && safeMatches(e, ':modal'));
    this.modalCount = modals.length;
    const active = doc.activeElement;
    this.modal = modals.findLast((m) => !!active && contains(m, active)) ?? modals.at(-1) ?? null;
  }

  style(el: Element): CSSStyleDeclaration {
    let s = this.styles.get(el);
    if (!s) this.styles.set(el, (s = this.win.getComputedStyle(el)));
    return s;
  }

  /** Has a box and is not hidden by CSS. Opacity 0 and clipping still count as rendered: assistive technology reads those. */
  rendered(el: Element): boolean {
    let r = this.renderedMemo.get(el);
    if (r === undefined) this.renderedMemo.set(el, (r = this.computeRendered(el)));
    return r;
  }

  private computeRendered(el: Element): boolean {
    if (typeof el.checkVisibility === 'function') return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true } as CheckVisibilityOptions);
    if (/^(hidden|collapse)$/.test(this.style(el).visibility)) return false;
    return closest(el, (e) => this.style(e).display === 'none' || (e as HTMLElement).hidden === true) === null;
  }

  inert(el: Element): boolean {
    if (this.modal && !contains(this.modal, el)) return true;
    return closest(el, (e) => e.hasAttribute('inert')) !== null;
  }

  ariaHidden(el: Element): boolean {
    return closest(el, (e) => e.getAttribute('aria-hidden') === 'true') !== null;
  }

  /** Available to assistive technology. */
  exposed(el: Element): boolean {
    return this.rendered(el) && !this.ariaHidden(el) && !this.inert(el);
  }

  /** Something a sighted person cannot see although it is rendered: visually hidden text, opacity 0, parked off the page. */
  visuallyHidden(el: Element): boolean {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return !flatChildren(el).some((c) => c.getBoundingClientRect().width > 0);
    if (r.right + this.win.scrollX <= 0 || r.bottom + this.win.scrollY <= 0) return true;
    return closest(el, (e) => {
      const s = this.style(e);
      if (s.opacity === '0') return true;
      if (/inset\((5\d|[6-9]\d|100)%/.test(s.clipPath) || /^rect\((0|1)px,? (0|1)px,? (0|1)px,? (0|1)px\)$/.test(s.clip)) return true;
      const b = e.getBoundingClientRect();
      return b.width <= 1 && b.height <= 1 && s.overflow !== 'visible' && s.overflow !== '';
    }) !== null;
  }

  role(el: Element): string {
    const named = (el.getAttribute('role') ?? '').toLowerCase().split(/\s+/).find((r) => ROLES.has(r));
    // The browser ignores role="none" on something focusable.
    if (named && !((named === 'none' || named === 'presentation') && el.matches('a[href],button,input,select,textarea,[tabindex]'))) return named;
    const tag = el.localName;
    if (tag === 'header' || tag === 'footer') return closest(el, (e) => e !== el && /^(article|aside|main|nav|section)$/.test(e.localName)) ? 'generic' : LANDMARK_TAG[tag]!;
    if (tag === 'section') return this.attributeName(el) ? 'region' : 'generic';
    return LANDMARK_TAG[tag] ?? implicitRole(el);
  }

  invalidRole(el: Element): string | undefined {
    const raw = collapse(el.getAttribute('role'));
    return raw && !raw.toLowerCase().split(' ').some((r) => ROLES.has(r) || /^(doc|graphics)-/.test(r)) ? raw : undefined;
  }

  /** Elements an id-list attribute names, and the ids nobody has. */
  refs(el: Element, attribute: string): { found: Element[]; missing: string[] } {
    const root = el.getRootNode() as Document | ShadowRoot;
    const found: Element[] = [];
    const missing: string[] = [];
    for (const id of (el.getAttribute(attribute) ?? '').split(/\s+/).filter(Boolean)) {
      const t = root.getElementById?.(id);
      if (t) found.push(t);
      else missing.push(id);
    }
    return { found, missing };
  }

  attributeName(el: Element): string {
    const { found } = this.refs(el, 'aria-labelledby');
    const by = collapse(found.map((f) => collapse(f.getAttribute('aria-label')) || contentText(f, 200) || this.contentName(f, true)).join(' '));
    return by || collapse(el.getAttribute('aria-label'));
  }

  /**
   * Accessible name. The shared computation answers for fields and images; content is read again here
   * because a check, unlike targeting, must notice text that is hidden and names inside the content.
   */
  name(el: Element): string {
    const attr = this.attributeName(el);
    if (attr) return attr;
    if (el.localName === 'input' && el.getAttribute('type')?.toLowerCase() === 'image') return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title'));
    if (el.localName === 'svg') return svgTitle(el) || collapse(el.getAttribute('title'));
    if (!isField(el) && (FROM_CONTENT.has(this.role(el)) || el.localName === 'summary') && el.localName !== 'input') return this.contentName(el) || collapse(el.getAttribute('title'));
    return accessibleName(el);
  }

  /** What names a field, strongest first. */
  fieldNameSource(el: Element): 'aria' | 'label' | 'title' | 'placeholder' | 'none' {
    if (this.attributeName(el)) return 'aria';
    if (labelText(el) || Array.from((el as HTMLInputElement).labels ?? []).some((l) => this.contentName(l))) return 'label';
    if (collapse(el.getAttribute('title'))) return 'title';
    return collapse(el.getAttribute('placeholder')) || collapse(el.getAttribute('aria-placeholder')) ? 'placeholder' : 'none';
  }

  /** Text a control's content gives it. `onlyVisible`: what a sighted person reads, without text alternatives. */
  contentName(el: Element, includeHidden = false, onlyVisible = false): string {
    let out = '';
    const pseudo = (e: Element, which: '::before' | '::after') => {
      const c = this.win.getComputedStyle(e, which).content;
      // Icon fonts use private-use characters: they are not a name.
      const text = /^"(.*)"/.exec(c ?? '')?.[1]?.replace(/[\uE000-\uF8FF]/g, '');
      if (text) out += text;
    };
    const visit = (n: Node, top: boolean) => {
      if (out.length > 500) return;
      if (n.nodeType === 3) out += n.textContent;
      if (n.nodeType !== 1) return;
      const e = n as Element;
      if (/^(script|style|noscript|template)$/.test(e.localName)) return;
      if (!includeHidden && !top && (!this.rendered(e) || (!onlyVisible && e.getAttribute('aria-hidden') === 'true') || (onlyVisible && this.visuallyHidden(e)))) return;
      if (!top && !onlyVisible) {
        const own = this.attributeName(e) || (e.localName === 'img' ? collapse(e.getAttribute('alt')) : e.localName === 'svg' ? svgTitle(e) : '');
        if (own) {
          out += ` ${own} `;
          return;
        }
      }
      // Never a field's value, nor the choices of a list.
      if (e.localName === 'svg' || e.matches('input,select,textarea')) return;
      const block = !/^inline/.test(this.style(e).display);
      if (block) out += ' ';
      if (!onlyVisible) pseudo(e, '::before');
      const kids: Node[] = e.shadowRoot ? Array.from(e.shadowRoot.childNodes) : e.localName === 'slot' ? (e as HTMLSlotElement).assignedNodes({ flatten: true }) : Array.from(e.childNodes);
      for (const k of kids) visit(k, false);
      if (!onlyVisible) pseudo(e, '::after');
      if (block) out += ' ';
    };
    visit(el, true);
    return collapse(out).slice(0, 200);
  }

  /** Unique selector inside the document; `>>>` steps into open shadow roots and frames. */
  selector(el: Element): string {
    const root = el.getRootNode() as Document | ShadowRoot;
    const local = localSelector(el, root);
    const host = (root as ShadowRoot).host;
    return host ? `${this.selector(host)}${PIERCE}${local}` : `${this.prefix}${local}`;
  }

  describe(el: Element): QaElement {
    const r = el.getBoundingClientRect();
    const round = (n: number) => Math.round(n * 100) / 100;
    const role = this.role(el);
    const name = role === 'generic' || isContentEditable(el) ? '' : this.name(el).slice(0, 60);
    return { selector: this.selector(el), role, ...(name && { name }), rect: { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) } };
  }
}

function svgTitle(svg: Element): string {
  return collapse(Array.from(svg.children).find((c) => c.localName === 'title')?.textContent);
}

export function safeMatches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

function localSelector(el: Element, root: Document | ShadowRoot): string {
  const unique = (s: string) => {
    const hit = root.querySelectorAll(s);
    return hit.length === 1 && hit[0] === el;
  };
  if (el.id && unique(`#${cssEscape(el.id)}`)) return `#${cssEscape(el.id)}`;
  const parts: string[] = [];
  for (let n: Element | null = el; n; n = n.parentElement) {
    if (n !== el && n.id && root.querySelectorAll(`#${cssEscape(n.id)}`).length === 1) {
      parts.unshift(`#${cssEscape(n.id)}`);
      break;
    }
    const tag = cssEscape(n.localName);
    const same = (n.parentElement ? childrenOf(n.parentElement) : Array.from((n.parentNode as ParentNode | null)?.children ?? [])).filter((c) => c.localName === n!.localName);
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(n) + 1})` : tag);
  }
  return parts.join(' > ');
}

/** Finds an element from `PageDom.selector`. */
export function find(doc: Document, selector: string): Element | null {
  let scope: Document | ShadowRoot | null = doc;
  const steps = selector.split(PIERCE);
  for (const [i, step] of steps.entries()) {
    let el: Element | null = null;
    try {
      el = scope?.querySelector(step) ?? null;
    } catch {
      return null;
    }
    if (!el || i === steps.length - 1) return el;
    scope = el.shadowRoot ?? (isFrame(el) ? frameDocument(el) : null);
  }
  return null;
}

/** The focused element, through open shadow roots and readable frames. */
export function deepActive(doc: Document): Element | null {
  let el = doc.activeElement;
  for (;;) {
    const inner: Element | null | undefined = el?.shadowRoot?.activeElement ?? (el && isFrame(el) ? frameDocument(el)?.activeElement : undefined);
    if (!inner) return el;
    if (isFrame(el!) && (inner.localName === 'body' || inner.localName === 'html')) return el;
    el = inner;
  }
}
