/** The order Tab should follow, worked out from the page without pressing a key. */
import { contains, flatChildren, frameDocument, isFrame, nativelyDisabled, type PageDom } from './dom';

const FOCUSABLE = 'a[href],area[href],button,input:not([type="hidden"]),select,textarea,iframe,audio[controls],video[controls],[contenteditable],[tabindex]';

/** Tab stops here, except that a radio group is one stop (see `computeOrder`). */
export function tabbable(dom: PageDom, el: Element): boolean {
  const summary = el.localName === 'summary' && el.parentElement?.localName === 'details' && Array.from(el.parentElement.children).find((c) => c.localName === 'summary') === el;
  if (!summary && !el.matches(FOCUSABLE)) return false;
  if (el.getAttribute('contenteditable') === 'false' && !el.hasAttribute('tabindex')) return false;
  if (tabIndexOf(el) < 0 || nativelyDisabled(el) || !dom.rendered(el) || dom.inert(el)) return false;
  // The host only passes focus on to what is inside it.
  return !(el.shadowRoot as (ShadowRoot & { delegatesFocus?: boolean }) | null)?.delegatesFocus;
}

export function tabIndexOf(el: Element): number {
  const raw = el.getAttribute('tabindex');
  const n = raw === null ? NaN : parseInt(raw, 10);
  return Number.isNaN(n) ? 0 : n;
}

const isRadio = (el: Element): el is HTMLInputElement => el.localName === 'input' && (el as HTMLInputElement).type === 'radio' && !!(el as HTMLInputElement).name;

/**
 * Elements in Tab order. A document, a shadow tree, a slot and a frame are each a scope of their own: positive
 * tabindex values come first inside their scope only, and a host with tabindex="-1" keeps its whole tree out.
 */
export function computeOrder(dom: PageDom, inner: ReadonlyMap<Element, PageDom> = new Map()): { stops: { el: Element; dom: PageDom }[]; caveats: string[] } {
  type Entry = { index: number; stops: { el: Element; dom: PageDom }[] };
  const caveats = new Set<string>();

  const scope = (roots: Element[]): Entry['stops'] => {
    const entries: Entry[] = [];
    const visit = (el: Element) => {
      if (/^(script|style|template|noscript)$/.test(el.localName)) return;
      const own = tabbable(dom, el);
      const index = tabIndexOf(el);
      const nested = isFrame(el) ? inner.get(el) : undefined;
      if (nested) {
        if (!own) return;
        const sub = computeOrder(nested, inner);
        sub.caveats.forEach((c) => caveats.add(c));
        entries.push({ index, stops: sub.stops });
        return;
      }
      if (own && isFrame(el)) caveats.add('A frame that cannot be read may hold more Tab stops.');
      if (own) entries.push({ index, stops: [{ el, dom }] });
      const kids = flatChildren(el);
      if (el.shadowRoot || el.localName === 'slot') {
        const stops = index < 0 && el.shadowRoot ? [] : scope(kids);
        if (stops.length) entries.push({ index: Math.max(0, index), stops });
      } else kids.forEach(visit);
    };
    roots.forEach(visit);
    const positive = entries.filter((e) => e.index > 0).sort((a, b) => a.index - b.index);
    return [...positive, ...entries.filter((e) => e.index <= 0)].flatMap((e) => e.stops);
  };

  let stops = scope(dom.modal ? [dom.modal] : dom.doc.documentElement ? [dom.doc.documentElement] : []);
  // One stop per radio group: the checked button, or the first when none is checked.
  const groups = new Map<string, HTMLInputElement[]>();
  const key = (r: HTMLInputElement) => `${r.form ? dom.selector(r.form) : ''}\n${r.name}\n${dom.prefix}`;
  for (const { el, dom: d } of stops) if (d === dom && isRadio(el)) groups.set(key(el), [...(groups.get(key(el)) ?? []), el]);
  const chosen = new Set([...groups.values()].map((g) => g.find((r) => r.checked) ?? g[0]!));
  stops = stops.filter(({ el, dom: d }) => d !== dom || !isRadio(el) || chosen.has(el));

  for (const el of dom.all) {
    if (!dom.rendered(el) || dom.inert(el)) continue;
    const s = dom.style(el);
    if (el.getAttribute('aria-modal') === 'true' && el !== dom.modal) caveats.add('A dialog says aria-modal, but only its own script can keep Tab inside: that needs real key presses.');
    if (el.hasAttribute('popover')) caveats.add('An open popover is visited after the control that opened it.');
    if (/auto|scroll/.test(`${s.overflowX} ${s.overflowY}`) && el.scrollHeight > el.clientHeight + 1 && !el.hasAttribute('tabindex') && !stops.some((t) => t.el !== el && contains(el, t.el))) {
      caveats.add('Some browsers also stop on a scrolling area that holds no control.');
    }
    const flow = (s as CSSStyleDeclaration & { readingFlow?: string }).readingFlow;
    if (flow && flow !== 'normal') caveats.add('The page sets reading-flow, which changes the order.');
  }
  if (dom.modalCount > 1) caveats.add('Several modal dialogs are open: the top one was guessed.');
  if (dom.truncated) caveats.add('The page was not read to its end.');
  if (dom.closedHosts.length) caveats.add('A closed shadow root may hold more Tab stops.');
  return { stops, caveats: [...caveats] };
}

/** Frames whose document may be read. */
export function readableFrames(dom: PageDom, allowed: (doc: Document) => boolean): { el: Element; doc: Document }[] {
  return dom.all.flatMap((el) => {
    const doc = isFrame(el) && dom.rendered(el) && !dom.inert(el) ? frameDocument(el) : null;
    return doc && allowed(doc) ? [{ el, doc }] : [];
  });
}
