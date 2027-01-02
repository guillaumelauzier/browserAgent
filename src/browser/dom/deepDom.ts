import { childrenOf } from './accessibility';
import { composedContains } from './reachability';

/**
 * Reading across open shadow roots (#540). `querySelector` and `innerText` stop at a web component's edge. A closed
 * root stays closed: its content is not read, and a control in it is reported as missing.
 */

/** `root` and every open shadow root inside it, outermost first. */
export function openRoots(root: Document | ShadowRoot | Element): (Document | ShadowRoot | Element)[] {
  const out: (Document | ShadowRoot | Element)[] = [root];
  // Not walkElements: a wait looks ten times a second, and the browser's own list is many times faster.
  for (const r of out) {
    if (r instanceof Element && r.shadowRoot) out.push(r.shadowRoot);
    for (const el of r.querySelectorAll('*')) if (el.shadowRoot) out.push(el.shadowRoot);
  }
  return out;
}

/** `querySelectorAll` in `root` and the open shadow roots inside it; each part in document order. */
export function queryAllDeep<E extends Element = Element>(root: Document | ShadowRoot | Element, selector: string): E[] {
  return openRoots(root).flatMap((r) => [...r.querySelectorAll<E>(selector)]);
}

const NOT_CONTENT = new Set(['script', 'style', 'noscript', 'template', 'link', 'slot']);

function shown(el: Element): boolean {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkVisibilityCSS: true } as CheckVisibilityOptions);
  return !el.closest('[hidden]') && getComputedStyle(el).display !== 'none';
}

/**
 * The rendered text of an element, with what open shadow roots inside it show. A component's text follows the text
 * around it, component by component: `innerText` gives no place to put it in between.
 */
export function renderedTextOf(root: HTMLElement): string {
  const parts = [root.innerText ?? root.textContent ?? ''];
  for (const r of openRoots(root)) {
    if (!(r instanceof ShadowRoot) || !shown(r.host)) continue;
    const own = [...r.childNodes].map((n) => {
      if (n.nodeType === Node.TEXT_NODE) return n.textContent ?? '';
      // Not drawn: innerText would give its source text.
      return n instanceof HTMLElement && !NOT_CONTENT.has(n.localName) && shown(n) ? n.innerText ?? n.textContent ?? '' : '';
    });
    const text = own.filter((t) => t.trim()).join('\n');
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

/** Ancestors looked at for what sets one of several equal controls apart. */
const CLIMB = 8;
const NEAR_MAX = 80;
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"], legend';

function parentOf(el: Element): Element | null {
  const root = el.getRootNode();
  return el.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
}

/**
 * What sets one of several equal controls apart (#540): the row or card that holds this one and none of the others, by
 * its heading, its label or the start of its text. Undefined when nothing around it does.
 */
export function nearTexts(equal: readonly Element[], nameOf: (el: Element) => string, textOf: (el: Element, max: number) => string): (string | undefined)[] {
  const holds = new Map<Element, number>();
  for (const el of equal) for (let n = parentOf(el), i = 0; n && i < CLIMB; n = parentOf(n), i++) holds.set(n, (holds.get(n) ?? 0) + 1);
  return equal.map((el) => {
    let own: Element | undefined;
    for (let n = parentOf(el), i = 0; n && i < CLIMB && holds.get(n) === 1; n = parentOf(n), i++) own = n;
    if (!own) return undefined;
    const heading = [...own.querySelectorAll(HEADING)].find((h) => !composedContains(el, h));
    const text = (heading && textOf(heading, NEAR_MAX)) || own.getAttribute('aria-label')?.trim() || around(own, el, textOf) || undefined;
    return text && text !== nameOf(el) ? text.slice(0, NEAR_MAX) : undefined;
  });
}

/** The text of a block without the control itself. */
function around(block: Element, control: Element, textOf: (el: Element, max: number) => string): string {
  const parts: string[] = [];
  let length = 0;
  const add = (el: Element) => {
    for (const c of childrenOf(el)) {
      if (length >= NEAR_MAX) return;
      if (c === control) continue;
      if (c.contains(control)) add(c);
      else {
        const t = textOf(c, NEAR_MAX);
        if (t) length += parts.push(t) && t.length;
      }
    }
  };
  add(block);
  return parts.join(' ').slice(0, NEAR_MAX).trim();
}
