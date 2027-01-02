/**
 * Reads what a visitor can see from the DOM (#353). Read only, no hashing and
 * no redaction, so it can run in a page without a secure context. The result
 * is raw and may hold private data: ./contentMap.ts turns it into a map.
 *
 * Not read: what a visitor typed or ticked, frames, closed shadow roots, and
 * text that is hidden or marked `aria-hidden`.
 */
import { accessibleName, childrenOf, collapse, getRole, isContentEditable, labelText } from '../../browser/dom/accessibility';
import { isDisabled } from '../../browser/dom/DOMInspector';
import type { FieldFacts, Landmark } from './contract';

export type RawKind = 'heading' | 'text' | 'link' | 'button' | 'field' | 'logo' | 'testimonial';

export interface RawItem {
  kind: RawKind;
  text: string;
  landmark: Landmark;
  level?: number;
  href?: string;
  leadsSomewhere?: boolean;
  /** Styled as a button. */
  prominent?: boolean;
  /** Links inside the text; a claim with one names its source. */
  links?: number;
  attribution?: string;
  field?: FieldFacts;
}

export interface RawPage {
  items: RawItem[];
  declaredLanguage: string;
  viewport: { width: number; height: number };
  truncated: boolean;
}

export const MAX_ITEMS = 600;
const MAX_TEXT = 2_000;

const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'video', 'audio', 'datalist', 'option', 'head']);
const INLINE = new Set('a abbr b bdi bdo br cite code data del dfn em i ins kbd mark q s samp small span strong sub sup time u var wbr'.split(' '));
const CONTROLS = new Set(['input', 'select', 'textarea', 'button']);
const LANDMARKS: Record<string, Landmark> = { nav: 'nav', navigation: 'nav', main: 'main', aside: 'aside', complementary: 'aside', footer: 'footer', contentinfo: 'footer', header: 'header', banner: 'header', form: 'form', dialog: 'dialog', alertdialog: 'dialog' };
const BUTTON_CLASS = /(?:^|[-_ ])(?:btn|button|cta)(?:$|[-_ ])/i;
const LOGO_SECTION = /\b(?:customers|clients|used by|trusted by|partners|as seen in|featured in)\b/i;

/** Children as they are shown: shadow content instead of light children, slotted nodes in their slot. */
function shownChildren(el: Element): Node[] {
  if (el.shadowRoot) return [...el.shadowRoot.childNodes];
  if (el instanceof HTMLSlotElement) {
    const assigned = el.assignedNodes();
    if (assigned.length) return assigned;
  }
  return [...el.childNodes];
}

function rendered(el: Element): boolean {
  if (el.getAttribute('aria-hidden') === 'true' || (el as HTMLElement).hidden) return false;
  const style = getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  if (style.display === 'contents') return true;
  // Text for screen readers only is usually clipped to one pixel.
  const box = el.getBoundingClientRect();
  return !(box.width <= 1 && box.height <= 1 && style.position === 'absolute');
}

const isControl = (el: Element) => CONTROLS.has(el.tagName.toLowerCase()) || ['button', 'link', 'checkbox', 'radio', 'textbox', 'combobox', 'switch'].includes(el.getAttribute('role') ?? '') || isContentEditable(el);
const isInline = (el: Element): boolean => INLINE.has(el.tagName.toLowerCase()) && !el.shadowRoot && childrenOf(el).every((c) => isInline(c) || c.tagName.toLowerCase() === 'svg');

/** Visible text without the content of controls. */
function visibleText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof Element)) return '';
  const tag = node.tagName.toLowerCase();
  if (tag === 'br') return ' ';
  if (SKIP.has(tag) || !rendered(node)) return '';
  if (tag === 'img') return ` ${node.getAttribute('alt') ?? ''} `;
  if (tag === 'input' || tag === 'select' || tag === 'textarea' || isContentEditable(node)) return '';
  const text = shownChildren(node).map(visibleText).join('');
  return getComputedStyle(node).display.startsWith('inline') ? text : ` ${text} `;
}

function leadsSomewhere(a: Element): boolean | undefined {
  if (a.hasAttribute('onclick') || a.getAttribute('role') === 'button') return undefined;
  const href = (a.getAttribute('href') ?? '').trim();
  if (!href || /^javascript:\s*(?:void\b.*|;)?$/i.test(href)) return false;
  const doc = a.ownerDocument;
  let destination: URL;
  try {
    destination = new URL(href, doc.baseURI);
  } catch {
    return undefined;
  }
  if (/^(?:mailto|tel|sms):$/.test(destination.protocol)) return true;
  if (!/^https?:$/.test(destination.protocol)) return undefined;
  const fragment = destination.hash.slice(1);
  destination.hash = '';
  if (destination.href !== doc.URL.split('#')[0]) return true;
  if (!fragment) return href === '#' ? false : true;
  let id = fragment;
  try { id = decodeURIComponent(fragment); } catch { /* The browser may match the literal fragment. */ }
  // The DOM alone cannot resolve client routes or browser text directives.
  if (/^[/!]/.test(id) || id.includes(':~:')) return undefined;
  return /^top$/i.test(id) || !!doc.getElementById(fragment) || !!doc.getElementById(id) ||
    [fragment, id].some((value) => [...doc.getElementsByName(value)].some((element) => element.tagName === 'A'));
}

const described = (el: Element) =>
  (el.getAttribute('aria-describedby') ?? '').split(/\s+/).some((id) => id && collapse(el.ownerDocument.getElementById(id)?.textContent));

function fieldFacts(el: Element, name: string, form: number): FieldFacts {
  const tag = el.tagName.toLowerCase();
  const type = tag === 'input' ? (el as HTMLInputElement).type : tag;
  const root = el.getRootNode();
  const linked = (root instanceof Document || root instanceof ShadowRoot) && (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).some((id) => {
    const label = id && root.getElementById(id);
    return label && (collapse(label.textContent) || accessibleName(label));
  });
  const labelled = !!(linked || collapse(el.getAttribute('aria-label')) || labelText(el) || collapse(el.getAttribute('title')));
  const next = el.nextElementSibling;
  return {
    type,
    required: (el as HTMLInputElement).required === true || el.getAttribute('aria-required') === 'true',
    labelled: labelled && !!name,
    explained: described(el) || /\(\s*\S+(?:\s+\S+){2,}\)/.test(name) || (next?.tagName === 'SMALL' && !!collapse(next.textContent)),
    preselected: (type === 'checkbox' || type === 'radio') && (el as HTMLInputElement).defaultChecked,
    form,
  };
}

export function readPage(doc: Document): RawPage {
  const items: RawItem[] = [];
  const forms = [...doc.querySelectorAll('form')];
  let truncated = false;
  const add = (item: RawItem) => {
    if (items.length >= MAX_ITEMS) truncated = true;
    else items.push({ ...item, text: item.text.slice(0, MAX_TEXT) });
  };

  const control = (el: Element, landmark: Landmark) => {
    const tag = el.tagName.toLowerCase();
    const type = tag === 'input' ? (el as HTMLInputElement).type : '';
    const name = accessibleName(el);
    if (type === 'hidden') return;
    if (tag === 'button' || getRole(el) === 'button') {
      // Menus and toggles change the page; they are not a step in the visitor's task.
      if (name && !el.hasAttribute('aria-expanded') && !el.hasAttribute('aria-haspopup') && !isDisabled(el)) add({ kind: 'button', text: name, landmark });
      return;
    }
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return;
    const owner = (el as HTMLInputElement).form;
    add({ kind: 'field', text: name, landmark, field: fieldFacts(el, name, owner ? forms.indexOf(owner) + 1 : 0) });
  };

  const link = (el: Element, landmark: Landmark) => {
    const text = collapse(visibleText(el)) || accessibleName(el);
    if (!text) return;
    const where = leadsSomewhere(el);
    add({ kind: 'link', text, landmark, href: el.getAttribute('href') ?? '', prominent: BUTTON_CLASS.test(el.getAttribute('class') ?? ''), ...(where !== undefined ? { leadsSomewhere: where } : {}) });
  };

  const testimonial = (el: Element, landmark: Landmark, used: Set<Element>) => {
    const inner = el.querySelector('footer, cite, figcaption');
    const near = inner ?? el.closest('figure')?.querySelector('figcaption') ?? (/^\s*[—–-]\s*\S/.test(el.nextElementSibling?.textContent ?? '') ? el.nextElementSibling : null);
    if (near) used.add(near);
    const attribution = near ? collapse(visibleText(near)).replace(/^[—–-]\s*/, '') : '';
    const text = collapse(shownChildren(el).filter((n) => n !== near).map(visibleText).join(''));
    if (text) add({ kind: 'testimonial', text, landmark, ...(attribution ? { attribution } : {}) });
  };

  const used = new Set<Element>();
  const visit = (el: Element, landmark: Landmark, logos: boolean) => {
    const tag = el.tagName.toLowerCase();
    if (SKIP.has(tag) || used.has(el) || !rendered(el)) return;
    const role = el.getAttribute('role') ?? tag;
    // A header inside an article or section is not the page header.
    const own = (tag === 'header' || tag === 'footer') && el.parentElement?.closest('main, article, section, aside') ? undefined : LANDMARKS[role];
    const here = own ?? landmark;
    if (getRole(el) === 'heading') {
      const text = collapse(visibleText(el));
      if (text) add({ kind: 'heading', text, landmark: here, level: Number(el.getAttribute('aria-level')) || Number(/^h([1-6])$/.exec(tag)?.[1]) || 2 });
      return;
    }
    if (tag === 'a') {
      if (el.hasAttribute('href') || BUTTON_CLASS.test(el.getAttribute('class') ?? '')) return link(el, here);
    } else if (isControl(el)) return control(el, here);
    if (tag === 'blockquote') return testimonial(el, here, used);
    if (tag === 'img') {
      const alt = collapse(el.getAttribute('alt'));
      if (alt && logos) add({ kind: 'logo', text: alt, landmark: here });
      return;
    }
    const inLogos = tag === 'section' || tag === 'div' || tag === 'ul' ? logos || (tag === 'section' && LOGO_SECTION.test(`${el.getAttribute('aria-label') ?? ''} ${el.querySelector('h1,h2,h3,h4')?.textContent ?? ''}`)) : logos;

    // Neighbouring text and inline elements read as one sentence.
    let run: Node[] = [];
    const flush = () => {
      const nodes = run;
      run = [];
      const elements = nodes.filter((n): n is Element => n instanceof Element);
      const links = elements.flatMap((n) => [n, ...n.querySelectorAll('*')]).filter((n) => n.tagName === 'A' && rendered(n));
      const text = collapse(nodes.map(visibleText).join(''));
      const bare = (t: string) => t.replace(/\s+/g, '');
      const linksOnly = links.length > 0 && bare(text) === bare(links.map(visibleText).join(''));
      // The text of a label is reported with its field.
      if (text && !linksOnly && !(tag === 'label' && (el as HTMLLabelElement).control)) add({ kind: 'text', text, landmark: here, links: links.filter((l) => l.hasAttribute('href')).length });
      for (const l of links) if (l.hasAttribute('href') || BUTTON_CLASS.test(l.getAttribute('class') ?? '')) link(l, here);
    };
    for (const child of shownChildren(el)) {
      if (child.nodeType === Node.TEXT_NODE || (child instanceof Element && isInline(child) && !isControl(child))) run.push(child);
      else if (child instanceof Element) {
        flush();
        visit(child, here, inLogos);
      }
    }
    flush();
  };
  if (doc.body) visit(doc.body, 'main', false);
  const win = doc.defaultView;
  return { items, declaredLanguage: doc.documentElement.getAttribute('lang') ?? '', viewport: { width: win?.innerWidth ?? 0, height: win?.innerHeight ?? 0 }, truncated };
}
