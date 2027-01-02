/** What runs in the page. Bundled on its own and injected on demand, so ordinary pages never carry it. Read-only. */
import { contrastRatio, parseColor } from './contrast';
import { backdrop, checkContrast } from './contrastRule';
import type { RuleId } from './criteria';
import { bareUrl, contains, deepActive, find, flatParent, frameDocument, isFrame, PageDom, PIERCE, safeMatches } from './dom';
import { computeOrder, readableFrames, tabIndexOf } from './focusOrder';
import { checkFocusStyle, checkOtherScheme } from './restyle';
import { Sink } from './sink';
import { checkControls, checkCoverage, checkHeadings, checkImages, checkLabels, checkLandmarks, checkPageIdentity, checkStatusExposure } from './structure';
import { checkTargets } from './targetSize';
import type { ElementState, FocusProbe, FrameSeen, PageScan, ScanOptions } from './types';

const PAGE_RULES: RuleId[] = [
  'a11y.title.page', 'a11y.name.dialog',
  'a11y.name.control', 'a11y.role.control', 'a11y.role.hidden-focus', 'a11y.name.frame', 'a11y.label.field', 'a11y.label.association', 'a11y.label.in-name', 'a11y.error.text', 'a11y.status.exposure',
  'a11y.landmark.bypass', 'a11y.landmark.unique', 'a11y.heading.text', 'a11y.heading.order', 'a11y.image.alternative', 'a11y.contrast.text', 'a11y.contrast.control', 'a11y.contrast.other-scheme', 'a11y.target.size', 'a11y.focus.style',
  'a11y.keyboard.reachable', 'a11y.keyboard.order', 'a11y.keyboard.stop-visible',
];

/** A frame without an address of its own (srcdoc, about:blank) counts as part of the page around it. */
function docUrl(doc: Document): string {
  const url = doc.location?.href ?? '';
  const outer = /^about:/.test(url) ? doc.defaultView?.parent?.document : undefined;
  return outer && outer !== doc ? docUrl(outer) : url;
}

export interface PageApi {
  frames(): FrameSeen[];
  scan(options: ScanOptions): PageScan | { moved: string };
  active(): FocusProbe | null;
  state(selector: string): ElementState;
  /** Style signatures of an element and its surroundings, to compare with those it had while focused. */
  styleOf(selector: string): string[];
}

export function createPageApi(doc: Document): PageApi {
  const load = (allowed: (d: Document) => boolean, maxElements?: number) => {
    const inner = new Map<Element, PageDom>();
    const top = new PageDom(doc, '', maxElements);
    const queue = [top];
    const doms: PageDom[] = [];
    while (queue.length && doms.length < 20) {
      const dom = queue.shift()!;
      doms.push(dom);
      for (const { el, doc: d } of readableFrames(dom, allowed)) {
        const sub = new PageDom(d, `${dom.selector(el)}${PIERCE}`, maxElements);
        inner.set(el, sub);
        queue.push(sub);
      }
    }
    // Beyond the limit a frame counts as unread.
    for (const [el, d] of inner) if (!doms.includes(d)) inner.delete(el);
    return { top, doms, inner };
  };

  return {
    frames() {
      const { doms } = load(() => true);
      return doms.flatMap((dom) => dom.all.filter((el) => isFrame(el) && dom.rendered(el)).map((el) => {
        const d = frameDocument(el);
        return { selector: dom.selector(el), url: d ? docUrl(d) : (el as HTMLIFrameElement).src, readable: !!d };
      }));
    },

    scan(options) {
      const url = bareUrl(doc.location.href);
      if (options.expectUrl !== undefined && options.expectUrl !== doc.location.href) return { moved: url };
      const { top, doms, inner } = load((d) => options.frames.includes(docUrl(d)), options.maxElements);
      const sink = new Sink();
      const order = computeOrder(top, inner);
      for (const dom of doms) {
        checkControls(dom, sink);
        checkLabels(dom, sink);
        checkStatusExposure(dom, sink);
        checkLandmarks(dom, sink, order.stops.filter((s) => s.dom === dom).map((s) => s.el), dom === top);
        checkHeadings(dom, sink);
        checkPageIdentity(dom, sink, dom === top);
        checkImages(dom, sink);
        checkContrast(dom, sink, options.exceptions);
        checkTargets(dom, sink, options.exceptions);
        checkCoverage(dom, sink, new Set(inner.keys()));
      }
      for (const dom of doms) {
        checkOtherScheme(dom, sink, sink.results, options.exceptions);
        checkFocusStyle(dom, sink, order.stops.filter((s) => s.dom === dom).map((s) => s.el));
      }
      for (const { el, dom } of order.stops) {
        sink.seen('a11y.keyboard.order');
        if (tabIndexOf(el) > 0) sink.uncertain(dom, 'a11y.keyboard.order', el, 'A positive tabindex moves this element ahead of the page order. Check that the order still makes sense.', { actual: `tabindex="${tabIndexOf(el)}"` });
        sink.seen('a11y.keyboard.stop-visible');
        // A control may be drawn by its label or a sibling while the real one is transparent; only focus shows which.
        if (dom.visuallyHidden(el)) sink.uncertain(dom, 'a11y.keyboard.stop-visible', el, 'Tab stops on something that is not visible now. Check that it appears, or that something else shows the focus.');
      }
      const { results, notApplicable } = sink.finish(PAGE_RULES);
      const win = top.win;
      const media = (q: string) => win.matchMedia?.(q).matches === true;
      const has = (test: (el: Element, dom: PageDom) => boolean) => doms.some((d) => d.all.some((el) => test(el, d)));
      return {
        url,
        viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio },
        colorScheme: media('(prefers-color-scheme: dark)') ? 'dark' : 'light',
        reducedMotion: media('(prefers-reduced-motion: reduce)'),
        ...(win.navigator.language && { locale: win.navigator.language }),
        language: languageOf(top),
        results,
        notApplicable,
        focus: { stops: order.stops.map(({ el, dom }) => ({ ...dom.describe(el), tabIndex: tabIndexOf(el) })), ...(top.modal && { modal: top.selector(top.modal) }), caveats: order.caveats },
        present: {
          images: has((el, d) => /^(img|svg|canvas)$/.test(el.localName) || d.role(el) === 'img'),
          forms: has((el) => el.matches('input:not([type="hidden"]),select,textarea')),
          dialogs: has((el, d) => el.localName === 'dialog' || /dialog$/.test(d.role(el)) || el.hasAttribute('aria-haspopup')),
          media: has((el) => /^(video|audio)$/.test(el.localName)),
          live: has((el, d) => el.hasAttribute('aria-live') || /^(alert|status|log)$/.test(d.role(el))),
        },
      };
    },

    active() {
      const el = deepActive(doc);
      if (!el || el.localName === 'body' || el.localName === 'html') return null;
      const dom = domOf(doc, el);
      const s = dom.style(el);
      const probe: FocusProbe = { ...dom.describe(el), style: signature(dom, el), obscured: obscured(dom, el), invalid: invalid(el), opaqueFrame: isFrame(el) && !frameDocument(el) };
      // Only a solid author outline has one known colour; "auto" is the browser's own two-colour ring.
      const line = parseColor(s.outlineColor);
      if (s.outlineStyle === 'solid' && parseFloat(s.outlineWidth) >= 1 && line) {
        const parent = flatParent(el);
        const { steps, canvas, doubt } = backdrop(dom, parent ?? el);
        if (!doubt) {
          // The outline is painted like text over what surrounds the element.
          let below = canvas;
          for (const step of steps) if (step.background.a === 1) below = step.background;
          if (steps.every((st) => (st.background.a === 0 || st.background.a === 1) && st.opacity === 1) && line.a === 1) probe.outlineContrast = contrastRatio(line, below);
        }
      }
      return probe;
    },

    state(selector) {
      const el = find(doc, selector);
      if (!el) return { exists: false, visible: false, hasFocus: false, containsFocus: false, focusAfter: false, invalid: false };
      const dom = domOf(doc, el);
      const active = deepActive(doc);
      return {
        exists: true,
        visible: dom.rendered(el) && !dom.visuallyHidden(el),
        hasFocus: active === el,
        containsFocus: !!active && active.ownerDocument === el.ownerDocument && contains(el, active),
        focusAfter: !!active && !contains(el, active) && !!(el.compareDocumentPosition(active) & 4),
        invalid: invalid(el),
      };
    },

    styleOf(selector) {
      const el = find(doc, selector);
      return el ? signature(domOf(doc, el), el) : [];
    },
  };
}

const MAX_WORDS = 3_000;
/** The declared language, and text of the page to compare it with. Parts with a language of their own and what someone typed are left out. */
function languageOf(dom: PageDom): PageScan['language'] {
  let text = '';
  for (const el of dom.all) {
    if (text.length >= MAX_WORDS) break;
    if (!dom.rendered(el) || el.closest('[lang]:not(html),[translate="no"],[contenteditable],code,pre,svg,textarea,select')) continue;
    for (const n of Array.from(el.childNodes)) if (n.nodeType === 3 && /\S/.test(n.textContent ?? '')) text += ` ${n.textContent!.trim()}`;
  }
  const root = dom.doc.documentElement;
  return { declared: (root.getAttribute('lang') ?? root.getAttribute('xml:lang') ?? '').trim(), text: text.replace(/\s+/g, ' ').trim().slice(0, MAX_WORDS) };
}

const invalid = (el: Element): boolean => el.getAttribute('aria-invalid') === 'true' || (el.matches('input,select,textarea') && safeMatches(el, ':user-invalid'));

/** One element's view of the page: selectors and styles, without reading the whole page. */
function domOf(top: Document, el: Element): PageDom {
  const path: string[] = [];
  for (let d = el.ownerDocument; d !== top; ) {
    const frame = d.defaultView?.frameElement;
    if (!frame) break;
    path.unshift(`${new PageDom(frame.ownerDocument, '', 0).selector(frame)}${PIERCE}`);
    d = frame.ownerDocument;
  }
  return new PageDom(el.ownerDocument, path.join(''), 0);
}

const LOOK = ['outlineStyle', 'outlineWidth', 'outlineColor', 'outlineOffset', 'boxShadow', 'borderTopColor', 'borderBottomColor', 'borderTopWidth', 'borderBottomWidth', 'backgroundColor', 'backgroundImage', 'color', 'textDecorationLine', 'textDecorationColor', 'transform', 'filter', 'opacity', 'fontWeight'] as const;

/** The element first, then its surroundings: focus may be drawn by a parent (:focus-within) or a sibling (a styled checkbox). */
function signature(dom: PageDom, el: Element): string[] {
  const parent = flatParent(el);
  const around = [el, el.nextElementSibling, el.previousElementSibling, parent, parent && flatParent(parent)].filter((e): e is Element => !!e);
  return around.map((e) => {
    const s = dom.win.getComputedStyle(e);
    const line = s.outlineStyle === 'none' ? 'no outline' : '';
    return LOOK.map((k) => (line && k.startsWith('outline') ? '' : s[k])).join(';') + line;
  });
}

/** Whether other content covers the element: five points of it, tested where they are on screen. */
function obscured(dom: PageDom, el: Element): FocusProbe['obscured'] {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || typeof dom.doc.elementFromPoint !== 'function') return 'unknown';
  const at = [[0.5, 0.5], [0.1, 0.2], [0.9, 0.2], [0.1, 0.8], [0.9, 0.8]].map(([x, y]) => [r.left + r.width * x!, r.top + r.height * y!] as const);
  const inside = at.filter(([x, y]) => x >= 0 && y >= 0 && x < dom.win.innerWidth && y < dom.win.innerHeight);
  if (!inside.length) return 'fully';
  const root = el.getRootNode() as Document;
  const covered = inside.filter(([x, y]) => {
    const hit = root.elementFromPoint(x, y);
    return !!hit && !contains(el, hit) && !contains(hit, el) && !Array.from((el as HTMLInputElement).labels ?? []).some((l) => contains(l, hit));
  });
  return covered.length === inside.length ? 'fully' : covered.length || inside.length < at.length ? 'partly' : 'no';
}
