/**
 * Reads the layout of the page it runs in (content script, or a Playwright
 * page). Read-only: it never scrolls, focuses, pauses or restyles anything.
 * It reports measurements; `rules.ts` decides what they mean. Page text is
 * data: it is only shortened into names. Field values are never read.
 */
import { isDisabled, isEditable, isInteractive, isVisible, sensitiveFieldKind, walkElements } from '../../browser/dom/DOMInspector';
import { accessibleName, childrenOf, collapse, cssEscape, getRole } from '../../browser/dom/accessibility';
import type { BarFact, ClipHint, DialogFact, ElementFact, MaskKind, MaskRegion, MeasureOptions, PageMeasure, Rect } from './types';

const MAX_FACTS = 2_500;
const MAX_OBSERVE_MS = 5_000;
const NAME_LENGTH = 80;
const POPUP = '[role="menu"],[role="listbox"],[role="tooltip"],[role="dialog"],[popover],dialog';
/** Native HTML elements allowed as shadow hosts, in addition to custom elements. */
const SHADOW_HOST = new Set('article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span'.split(' '));
/** Times and dates: short texts like these differ on every visit. */
const CLOCK = /\b\d{1,2}:\d{2}(:\d{2})?\b|\b\d{4}-\d{2}-\d{2}\b|\b\d+ (second|minute|hour|day)s? ago\b/i;

const r1 = (n: number) => Math.round(n * 10) / 10;
const toRect = (r: { x: number; y: number; width: number; height: number }): Rect => ({ x: r1(r.x), y: r1(r.y), width: r1(r.width), height: r1(r.height) });
const px = (v: string) => Number.parseFloat(v) || 0;
const parentOf = (el: Element): Element | null => el.assignedSlot ?? el.parentElement ?? (el.getRootNode() instanceof ShadowRoot ? (el.getRootNode() as ShadowRoot).host : null);
const closestUp = (el: Element, test: (e: Element) => boolean): Element | null => {
  for (let e: Element | null = el; e; e = parentOf(e)) if (test(e)) return e;
  return null;
};
const within = (el: Element, ancestor: Element) => closestUp(el, (e) => e === ancestor) !== null;

function union(rects: readonly { x: number; y: number; width: number; height: number }[]): Rect | undefined {
  const rs = rects.filter((r) => r.width > 0 && r.height > 0);
  if (!rs.length) return undefined;
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  return { x, y, width: Math.max(...rs.map((r) => r.x + r.width)) - x, height: Math.max(...rs.map((r) => r.y + r.height)) - y };
}

/** A selector that finds the element again. Generated-looking ids are skipped: they change between visits. */
export function selectorOf(el: Element): string {
  const root = el.getRootNode() as Document | ShadowRoot;
  const parts: string[] = [];
  for (let e: Element | null = el; e; e = e.parentElement) {
    const id = e.id;
    if (id && /^[A-Za-z][\w-]{0,60}$/.test(id) && !/\d{4,}/.test(id) && root.querySelectorAll?.(`#${cssEscape(id)}`).length === 1) {
      parts.unshift(`#${cssEscape(id)}`);
      break;
    }
    const tag = e.tagName.toLowerCase();
    const same = e.parentElement ? childrenOf(e.parentElement).filter((s) => s.tagName === e!.tagName) : [];
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(e) + 1})` : tag);
  }
  const own = parts.join(' > ');
  return root instanceof ShadowRoot ? `${selectorOf(root.host)} >>> ${own}` : own;
}

function browserOf(win: Window): string {
  const m = /(Chrome|Firefox|Version)\/(\d+)/.exec(win.navigator.userAgent);
  return m ? `${m[1] === 'Version' ? 'Safari' : m[1]} ${m[2]}` : 'unknown';
}

/** Changes with the address without revealing it. */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16);
}

interface Watched {
  shift: PageMeasure['shift'];
  changed: Set<Element>;
  moving: Set<Element>;
  fontsReady: boolean;
}

/** Watches the page for a bounded time: layout shifts, text that changes, animations that do not end, web fonts. */
async function watch(doc: Document, windowMs: number): Promise<Watched> {
  const win = doc.defaultView!;
  const changed = new Set<Element>();
  const mutations = new win.MutationObserver((list) => {
    for (const m of list) {
      const el = m.target instanceof Element ? m.target : m.target.parentElement;
      if (el && el !== doc.body && el !== doc.documentElement && changed.size < 100) changed.add(el);
    }
  });
  mutations.observe(doc, { subtree: true, childList: true, characterData: true });

  type Shift = PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node: Node | null }[] };
  const shifts: Shift[] = [];
  const Observer = win.PerformanceObserver as typeof PerformanceObserver | undefined;
  const supported = !!Observer?.supportedEntryTypes?.includes('layout-shift');
  let observer: PerformanceObserver | undefined;
  if (supported) {
    observer = new Observer!((l) => shifts.push(...(l.getEntries() as Shift[])));
    observer.observe({ type: 'layout-shift', buffered: true });
  }
  let fontsReady = !doc.fonts || doc.fonts.status === 'loaded';
  void doc.fonts?.ready.then(() => { fontsReady = true; });
  await new Promise((r) => setTimeout(r, windowMs));
  if (observer) {
    shifts.push(...(observer.takeRecords() as Shift[]));
    observer.disconnect();
  }
  mutations.disconnect();

  // Shifts are grouped like the public metric: at most 1 s apart, 5 s in all; the worst group counts.
  let score = 0;
  let group: Shift[] = [];
  let worst: Shift[] = [];
  for (const s of shifts.filter((x) => !x.hadRecentInput).sort((a, b) => a.startTime - b.startTime)) {
    if (group.length && (s.startTime - group.at(-1)!.startTime > 1_000 || s.startTime - group[0]!.startTime > 5_000)) group = [];
    group.push(s);
    const sum = group.reduce((n, x) => n + x.value, 0);
    if (sum > score) [score, worst] = [sum, [...group]];
  }
  const nodes = new Set(worst.flatMap((s) => (s.sources ?? []).map((x) => x.node)).map((n) => (n instanceof Element ? n : n?.parentElement)).filter((n): n is Element => !!n?.isConnected));
  const moving = new Set<Element>();
  for (const a of doc.getAnimations?.() ?? []) {
    const target = (a.effect as KeyframeEffect | null)?.target;
    if (target && a.playState === 'running') moving.add(target);
  }
  return { shift: { supported, score: Math.round(score * 1000) / 1000, sources: [...nodes].slice(0, 5).map(selectorOf), windowMs }, changed, moving, fontsReady };
}

export async function measurePage(doc: Document, options: MeasureOptions): Promise<PageMeasure> {
  const win = doc.defaultView!;
  const root = doc.documentElement;
  const watched = await watch(doc, Math.min(Math.max(0, options.observeMs), MAX_OBSERVE_MS));

  const styles = new Map<Element, CSSStyleDeclaration>();
  const css = (el: Element) => {
    let s = styles.get(el);
    if (!s) styles.set(el, (s = win.getComputedStyle(el)));
    return s;
  };
  const clientWidth = root.clientWidth || win.innerWidth;
  const vh = win.innerHeight;
  const scroller = doc.scrollingElement ?? root;
  const all = [...walkElements(doc)];
  const alpha = (c: string) => (c === 'transparent' ? 0 : Number(/^rgba\([^)]*,\s*([\d.]+)\)$|\/\s*([\d.]+)\)$/.exec(c)?.slice(1).find(Boolean) ?? 1));
  const paints = (el: Element) => alpha(css(el).backgroundColor) > 0.9 || css(el).backgroundImage !== 'none';
  const transformed = (el: Element) => css(el).transform !== 'none' || (css(el).translate ?? 'none') !== 'none';
  const pin = (el: Element) => closestUp(el, (e) => css(e).position === 'fixed' || css(e).position === 'sticky');

  const isModal = (el: Element) => {
    if (el.getAttribute('aria-modal') === 'true') return true;
    try { return el.matches(':modal'); } catch { return false; }
  };
  const dialogEls = all.filter((e) => (e.matches('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]')) && isVisible(e));
  const modals = dialogEls.filter(isModal);
  // The last one is the one on top.
  const modal = modals.at(-1);

  /** Visually hidden on purpose (screen-reader text), or parked by a 1px box or clip. */
  const visuallyHidden = (el: Element, r: DOMRect) => {
    if (r.width <= 2 || r.height <= 2) return true;
    return closestUp(el, (e) => {
      const s = css(e);
      return /inset\((50|100)%/.test(s.clipPath) || (s.position === 'absolute' && /^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)|^rect\(1px,? 1px,? 1px,? 1px\)/.test(s.clip)) ||
        (s.overflowX === 'hidden' && e.getBoundingClientRect().width <= 2 && s.position === 'absolute');
    }) !== null;
  };

  /** Walks the containing blocks of `el` and subtracts what each clipping box hides of `r`. */
  const clipOf = (el: Element, r: Rect, own: boolean): Pick<ElementFact, 'clip' | 'scroller'> & { visible: Rect } => {
    let [left, top, right, bottom] = [r.x, r.y, r.x + r.width, r.y + r.height];
    let mode = css(el).position;
    let hint: ClipHint | undefined;
    let by = '';
    let stopX = false;
    let stopY = false;
    // What a scroll area hides can be scrolled to, so it is not lost; only what was cut before it is.
    let lostX: number | undefined;
    let lostY: number | undefined;
    let inScroller = false;
    let moved = !own && transformed(el);
    for (let p: Element | null = own ? el : parentOf(el); p && p !== root && p !== doc.body; p = parentOf(p)) {
      const s = css(p);
      const contains = transformed(p) || s.filter !== 'none' || /paint|layout|strict|content/.test(s.contain);
      if (p !== el && ((mode === 'fixed' && !contains) || (mode === 'absolute' && s.position === 'static' && !contains))) continue;
      mode = s.position;
      const b = p.getBoundingClientRect();
      const box = { l: b.left + p.clientLeft, t: b.top + p.clientTop, w: p.clientWidth, h: p.clientHeight };
      const hides = (o: string) => o === 'hidden' || o === 'clip';
      const scrolls = (o: string) => o === 'auto' || o === 'scroll';
      const inline = s.display === 'inline';
      if (!inline && !stopX) {
        if (hides(s.overflowX) && (left < box.l - 0.5 || right > box.l + box.w + 0.5)) {
          by ||= selectorOf(p);
          if (s.textOverflow === 'ellipsis') hint ??= 'ellipsis';
          if (moved || watched.moving.has(p)) hint ??= 'moving';
          left = Math.max(left, box.l);
          right = Math.min(right, box.l + box.w);
        } else if (scrolls(s.overflowX) && p.scrollWidth > p.clientWidth + 1) {
          stopX = inScroller = true;
          lostX = r.width - (right - left);
          [left, right] = [Math.max(left, box.l), Math.min(right, box.l + box.w)];
        }
      }
      if (!inline && !stopY) {
        if (hides(s.overflowY) && (top < box.t - 0.5 || bottom > box.t + box.h + 0.5)) {
          by ||= selectorOf(p);
          if (s.webkitLineClamp && s.webkitLineClamp !== 'none') hint ??= 'ellipsis';
          if (p.id && doc.querySelector(`[aria-controls~="${cssEscape(p.id)}"][aria-expanded="false"]`)) hint ??= 'expandable';
          else if (p.parentElement?.querySelector(':scope > [aria-expanded="false"], :scope > summary')) hint ??= 'maybe-expandable';
          if (moved) hint ??= 'moving';
          top = Math.max(top, box.t);
          bottom = Math.min(bottom, box.t + box.h);
        } else if (scrolls(s.overflowY) && p.scrollHeight > p.clientHeight + 1) {
          stopY = inScroller = true;
          lostY = r.height - (bottom - top);
          [top, bottom] = [Math.max(top, box.t), Math.min(bottom, box.t + box.h)];
        }
      }
      if (transformed(p)) moved = true;
    }
    const visible = { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    const hidden = { x: r1(lostX ?? r.width - visible.width), y: r1(lostY ?? r.height - visible.height) };
    return {
      visible,
      ...(inScroller && { scroller: true as const }),
      ...((hidden.x > 0 || hidden.y > 0) && by && { clip: { ...hidden, by, ...(hint && { hint }), ...((hidden.x >= r.width || hidden.y >= r.height) && { whole: true as const }) } }),
    };
  };

  /** Client rects of the element's own text (not of its child elements). */
  const linesOf = (el: Element): DOMRect[] => {
    const out: DOMRect[] = [];
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.nodeValue?.trim()) continue;
      const range = doc.createRange();
      range.selectNodeContents(n);
      out.push(...[...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    return out;
  };

  const elementAt = (x: number, y: number): Element | null => {
    let el = doc.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner: Element | null = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  const reaches = (hit: Element, el: Element) => within(hit, el) || (closestUp(hit, (e) => e.tagName === 'LABEL') as HTMLLabelElement | null)?.control === el;

  const hitTest = (el: Element, visible: Rect): ElementFact['hit'] => {
    // The largest line of an inline link: the centre of its bounding box may lie between two lines.
    const line = [...el.getClientRects()].sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? el.getBoundingClientRect();
    const l = Math.max(line.left, visible.x, 0);
    const t = Math.max(line.top, visible.y, 0);
    const r = Math.min(line.right, visible.x + visible.width, clientWidth);
    const b = Math.min(line.bottom, visible.y + visible.height, vh);
    if (r - l < 3 || b - t < 3 || css(el).pointerEvents === 'none') return undefined;
    let tested = 0;
    let blocked = 0;
    let centre = false;
    const blockers = new Map<Element, number>();
    for (const fx of [0.5, 0.2, 0.8]) {
      for (const fy of [0.5, 0.2, 0.8]) {
        const hit = elementAt(l + (r - l) * fx, t + (b - t) * fy);
        if (!hit) continue;
        tested++;
        if (reaches(hit, el)) continue;
        blocked++;
        if (fx === 0.5 && fy === 0.5) centre = true;
        blockers.set(hit, (blockers.get(hit) ?? 0) + 1);
      }
    }
    if (!tested) return undefined;
    const by = [...blockers].sort((a, c) => c[1] - a[1])[0]?.[0];
    if (!by) return { tested, blocked, centre };
    const bar = pin(by);
    const barBox = bar?.getBoundingClientRect();
    return {
      tested, blocked, centre, by: selectorOf(by),
      ...(bar && !within(el, bar) && { pinned: css(bar).position as 'fixed' | 'sticky', barRect: toRect(barBox!) }),
      ...(barBox && barBox.width >= clientWidth * 0.9 && barBox.height >= vh * 0.9 && { layer: true as const }),
      ...(closestUp(by, (e) => e.matches(POPUP)) && !within(el, closestUp(by, (e) => e.matches(POPUP))!) && { popup: true as const }),
    };
  };

  const elements: ElementFact[] = [];
  const sources: Element[] = [];
  const texts: { el: Element; fact: ElementFact; lines: Rect[] }[] = [];
  const details = new Map<Element, { visible: boolean; clipped: NonNullable<ElementFact['clip']>[] }>();
  let truncated = 0;
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (/^(script|style|noscript|template|head|title|meta|link|br|option|optgroup|source|track)$/.test(tag) || el.closest('svg') && tag !== 'svg') continue;
    const control = isInteractive(el) && !/^(details|area)$/.test(tag) && !isDisabled(el);
    const media = tag === 'img' || tag === 'video';
    const lines = isEditable(el) || el.closest('[contenteditable=""],[contenteditable="true"]') || tag === 'textarea' ? [] : linesOf(el);
    if (!control && !media && !lines.length) continue;
    if (!isVisible(el) || el.closest('[inert]')) continue;
    const box = el.getBoundingClientRect();
    if (visuallyHidden(el, box)) continue;
    const hiddenFromAll = closestUp(el, (e) => e.getAttribute('aria-hidden') === 'true') !== null;
    if (hiddenFromAll && !control) continue; // decoration
    if (elements.length >= MAX_FACTS) { truncated++; continue; }

    const textRect = union(lines);
    const subject = lines.length && !control ? textRect! : toRect(box);
    const c = clipOf(el, subject, false);
    const textClip = textRect && clipOf(el, textRect, true);
    const clip = control ? c.clip ?? textClip?.clip : media ? c.clip : textClip?.clip;
    // Chrome reports only the shown part of an ellipsised line, so its hidden width comes from the box.
    const cutter = textRect && css(el).textOverflow === 'ellipsis' && css(el).overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
    const owner = control ? null : closestUp(el, (e) => isInteractive(e));
    const pinned = pin(el);
    const placed = closestUp(el, (e) => ['fixed', 'absolute'].includes(css(e).position) || transformed(e));
    const role = getRole(el);
    const text = collapse(el.textContent);
    const name = (control || media ? accessibleName(el) : text).slice(0, NAME_LENGTH);
    const fact: ElementFact = {
      selector: selectorOf(el),
      kind: control ? 'control' : lines.length ? 'text' : 'media',
      ...(role && role !== 'generic' && { role }),
      ...(name && { name }),
      rect: toRect(box),
      ...(textRect && { textRect: toRect(textRect), lineHeight: r1(Math.max(...lines.map((l) => l.height))) }),
      ...(owner && { control: selectorOf(owner) }),
      ...(pinned && { pinned: true as const }),
      ...((c.scroller || textClip?.scroller) && { scroller: true as const }),
      ...(modal && !within(el, modal) && { behindModal: true as const }),
      ...(placed && { placed: true as const }),
      ...(cutter ? { clip: { x: el.scrollWidth - el.clientWidth, y: 0, by: selectorOf(el), hint: 'ellipsis' as const } } : clip && { clip }),
    };
    if (fact.clip && text) {
      const full = closestUp(el, (e) => [e.getAttribute('title'), e.getAttribute('aria-label')].some((v) => !!v && collapse(v).includes(text)));
      if (full) fact.fullText = true;
    }
    if (control && css(el).overflowX === 'visible' && css(el).display !== 'inline' && (paints(el) || px(css(el).borderTopWidth) > 0)) {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const inner = union([...range.getClientRects()]);
      // Children placed on purpose (badges, menus) may stick out; plain text may not.
      if (inner && ![...el.querySelectorAll('*')].some((e) => css(e).position === 'absolute')) {
        const spill = { x: r1(Math.max(box.left - inner.x, inner.x + inner.width - box.right, 0)), y: r1(Math.max(box.top - inner.y, inner.y + inner.height - box.bottom, 0)) };
        if (spill.x > 0 || spill.y > 0) fact.spill = spill;
      }
    }
    if (control && !fact.behindModal) {
      const hit = hitTest(el, c.visible);
      if (hit) fact.hit = hit;
    }
    if (media) {
      const img = el as HTMLImageElement;
      const video = el as HTMLVideoElement;
      const nw = tag === 'img' ? img.naturalWidth : video.videoWidth;
      const nh = tag === 'img' ? img.naturalHeight : video.videoHeight;
      const failed = tag === 'img' ? img.complete && nw === 0 && !!(img.currentSrc || img.getAttribute('src')) : !!video.error || video.networkState === 3;
      const pending = tag === 'img' ? !img.complete : false;
      const vector = /\.svg($|[?#])|^data:image\/svg/i.test(img.currentSrc ?? '');
      const fill = css(el).objectFit === 'fill';
      const w = el.clientWidth - px(css(el).paddingLeft) - px(css(el).paddingRight);
      const h = el.clientHeight - px(css(el).paddingTop) - px(css(el).paddingBottom);
      const ratio = nw && nh && w > 0 && h > 0 ? w / h / (nw / nh) : 1;
      fact.media = {
        state: failed ? 'broken' : pending ? 'loading' : 'ok',
        upscale: nw && !vector && w * h > 400 ? Math.round((w * win.devicePixelRatio) / nw / Math.min(win.devicePixelRatio, 2) * 100) / 100 : 1,
        distortion: fill && !vector ? Math.round(Math.max(ratio, 1 / ratio) * 100) / 100 : 1,
      };
    }
    elements.push(fact);
    sources.push(el);
    if (lines.length && !hiddenFromAll && !fact.behindModal && Number(css(el).opacity) > 0.3 && textClip) {
      const v = textClip.visible;
      texts.push({ el, fact, lines: lines.map(toRect).filter((l) => l.y < v.y + v.height && l.y + l.height > v.y && l.x < v.x + v.width && l.x + l.width > v.x) });
      const list = fact.kind === 'text' && !fact.placed && el.closest('dt,dd')?.closest('dl');
      if (list) {
        const group = details.get(list) ?? { visible: false, clipped: [] };
        if (v.width > 0 && v.height >= fact.lineHeight! * 0.7) group.visible = true;
        if (fact.clip?.whole && !fact.clip.hint && v.height === 0) group.clipped.push(fact.clip);
        details.set(list, group);
      }
    }
  }
  for (const { visible, clipped } of details.values()) {
    if (visible) for (const clip of clipped) clip.hint = 'visible-details';
  }

  // Texts drawn over each other. A text covered by an opaque box is not mixed, only hidden by it.
  const textOverlaps: PageMeasure['textOverlaps'] = [];
  const opaqueBelow = (el: Element, other: Element) => {
    for (let e: Element | null = el; e && !within(other, e); e = parentOf(e)) if (paints(e)) return true;
    return false;
  };
  const lines = texts.flatMap((t) => t.lines.map((line) => ({ ...t, line }))).sort((a, b) => a.line.y - b.line.y);
  const seen = new Set<string>();
  for (let i = 0; i < lines.length && textOverlaps.length < 20; i++) {
    const a = lines[i]!;
    for (let j = i + 1; j < lines.length && lines[j]!.line.y < a.line.y + a.line.height; j++) {
      const b = lines[j]!;
      if (a.el === b.el) continue;
      const x0 = Math.max(a.line.x, b.line.x);
      const x1 = Math.min(a.line.x + a.line.width, b.line.x + b.line.width);
      const y1 = Math.min(a.line.y + a.line.height, b.line.y + b.line.height);
      // Tight headings let line boxes touch: only half a line of common height is really on top of each other.
      if (x1 - x0 < 4 || y1 - b.line.y < Math.min(a.line.height, b.line.height) * 0.5) continue;
      if (within(a.el, b.el) || within(b.el, a.el) || a.fact.pinned !== b.fact.pinned) continue;
      const id = `${a.fact.selector}|${b.fact.selector}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if ([a.el, b.el].some((e, k) => { const p = closestUp(e, (n) => n.matches(POPUP)); return p && !within([b.el, a.el][k]!, p); })) continue;
      const stack = doc.elementsFromPoint?.((x0 + x1) / 2, (b.line.y + y1) / 2) ?? [];
      const ia = stack.findIndex((e) => within(e, a.el) || within(a.el, e) && !within(b.el, e));
      const ib = stack.findIndex((e) => within(e, b.el) || within(b.el, e) && !within(a.el, e));
      const top = ia >= 0 && (ib < 0 || ia < ib) ? a : ib >= 0 ? b : undefined;
      const covered = top ? opaqueBelow(top.el, top === a ? b.el : a.el) : opaqueBelow(a.el, b.el) || opaqueBelow(b.el, a.el);
      if (!covered) textOverlaps.push({ a: a.fact.selector, b: b.fact.selector, rect: toRect({ x: x0, y: b.line.y, width: x1 - x0, height: y1 - b.line.y }) });
    }
  }

  const bars: BarFact[] = [];
  for (const el of all) {
    const s = css(el);
    if ((s.position !== 'fixed' && s.position !== 'sticky') || !isVisible(el) || (modal && (within(el, modal) || within(modal, el)))) continue;
    const up = parentOf(el);
    if (up && pin(up)) continue;
    const b = el.getBoundingClientRect();
    if (b.right <= 0 || b.left >= clientWidth || (s.position === 'fixed' && (b.bottom <= 0 || b.top >= vh)) || s.pointerEvents === 'none') continue;
    const top = s.position === 'fixed' ? b.top : s.top === 'auto' ? undefined : px(s.top);
    bars.push({
      selector: selectorOf(el), position: s.position, rect: toRect(b), opaque: paints(el) && Number(s.opacity) > 0.5,
      ...(top !== undefined && b.width >= clientWidth / 2 && { stuckTop: top }),
      ...(s.position === 'sticky' && el.parentElement && { until: r1(el.parentElement.getBoundingClientRect().bottom + win.scrollY) }),
    });
  }

  const dialogs: DialogFact[] = dialogEls.filter((d) => !dialogEls.some((o) => o !== d && within(d, o))).map((d) => {
    const b = d.getBoundingClientRect();
    const cut = { top: Math.max(0, -b.top), right: Math.max(0, b.right - clientWidth), bottom: Math.max(0, b.bottom - vh), left: Math.max(0, -b.left) };
    const box = closestUp(parentOf(d) ?? root, (e) => e !== root && e !== doc.body && /auto|scroll/.test(css(e).overflowY) && e.scrollHeight > e.clientHeight + 1);
    const locked = [root, doc.body].some((e) => /hidden|clip/.test(css(e).overflowY));
    if (box) {
      const o = box.getBoundingClientRect();
      // Content placed above the start of a scroll area can never be scrolled to.
      cut.top = Math.max(0, o.top - (b.top + box.scrollTop));
      cut.bottom = Math.max(0, b.bottom - (box.scrollHeight - box.clientHeight - box.scrollTop) - o.bottom);
    } else if (!locked && !closestUp(d, (e) => css(e).position === 'fixed')) {
      cut.top = Math.max(0, -(b.top + win.scrollY));
      cut.bottom = Math.max(0, b.bottom + win.scrollY - scroller.scrollHeight);
    }
    const name = accessibleName(d).slice(0, NAME_LENGTH);
    return { selector: selectorOf(d), ...(name && { name }), rect: toRect(b), modal: isModal(d), cut: { top: r1(cut.top), right: r1(cut.right), bottom: r1(cut.bottom), left: r1(cut.left) } };
  });

  const anchors: PageMeasure['anchors'] = [];
  for (const a of doc.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    if (anchors.length >= 100) break;
    const id = decodeURIComponentSafe(a.getAttribute('href')!.slice(1));
    const target = id ? doc.getElementById(id) : null;
    if (!target || !isVisible(target) || pin(target)) continue;
    const range = doc.createRange();
    range.selectNodeContents(target);
    const first = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0).sort((x, y) => x.top - y.top)[0];
    const top = target.getBoundingClientRect().top;
    anchors.push({ link: selectorOf(a), target: selectorOf(target), y: r1(top + win.scrollY), textOffset: r1(first ? first.top - top : 0), margin: r1(px(css(target).scrollMarginTop) + px(css(root).scrollPaddingTop)) });
  }

  // Masks -----------------------------------------------------------------
  const masks: MaskRegion[] = [];
  const maskProblems: string[] = [];
  const addMask = (el: Element, kind: MaskKind, reason: string) => {
    if (kind !== 'dynamic') {
      const mover = closestUp(el, (e) => watched.moving.has(e));
      if (mover) maskProblems.push(`${selectorOf(el)} is moving, so its place in the picture is not certain.`);
    }
    const range = doc.createRange();
    range.selectNodeContents(el);
    // Content may stick out of the element's own box.
    const rect = union([el.getBoundingClientRect(), ...range.getClientRects()]);
    if (!rect) {
      if (kind !== 'dynamic' && !closestUp(el, (n) => css(n).display === 'none')) {
        maskProblems.push(`${selectorOf(el)} has no measurable box for its private content.`);
      }
      return;
    }
    if (css(el).visibility === 'hidden' && !el.childElementCount && kind !== 'frame') return;
    if (rect.x >= win.innerWidth || rect.y >= vh || rect.x + rect.width <= 0 || rect.y + rect.height <= 0) return;
    masks.push({ kind, rect: toRect({ x: rect.x, y: rect.y, width: rect.width, height: rect.height }), selector: selectorOf(el), reason });
  };
  // Only the extension can see closed components; `chrome.dom` does not exist in a page.
  const closedRoot = (el: Element) => (typeof chrome === 'undefined' || !(el instanceof win.HTMLElement) ? null : chrome.dom?.openOrClosedShadowRoot?.(el));
  let frames = 0;
  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    const kind = sensitiveFieldKind(el) ?? (tag === 'input' && /^(email|tel)$/i.test(el.getAttribute('type') ?? '') ? 'contact' : undefined);
    if (kind) addMask(el, kind, `${kind} field`);
    if (tag === 'iframe' || tag === 'frame' || tag === 'object' || tag === 'embed') {
      if (isVisible(el)) { frames++; addMask(el, 'frame', 'embedded page: its content was not checked for private fields'); }
    } else if ((tag.includes('-') || SHADOW_HOST.has(tag)) && !el.shadowRoot && closedRoot(el)) {
      addMask(el, 'frame', 'closed component: its content was not checked for private fields');
    }
  }
  const bySelector = (selector: string): Element[] | undefined => {
    // The exported selector format explicitly crosses an open shadow root.
    // Plain CSS selectors retain their document scope.
    const parts = selector.split(' >>> ');
    if (parts.length > 10 || parts.some((s) => !s.trim())) return undefined;
    try {
      let roots: (Document | ShadowRoot)[] = [doc];
      for (const [i, part] of parts.entries()) {
        const found = roots.flatMap((root) => [...root.querySelectorAll(part)]);
        if (i === parts.length - 1) return found;
        roots = found.flatMap((el) => el.shadowRoot ? [el.shadowRoot] : []);
      }
    } catch { return undefined; }
    return [];
  };
  for (const s of options.ownerMasks ?? []) {
    const found = bySelector(s);
    if (!found) maskProblems.push(`The mask "${s}" is not a valid selector.`);
    else if (!found.length) maskProblems.push(`The mask "${s}" matches nothing on this page.`);
    else for (const el of found) addMask(el, 'owner', 'hidden by the owner');
  }
  const dynamic = new Map<Element, string>();
  for (const s of options.dynamic ?? []) for (const el of bySelector(s) ?? []) dynamic.set(el, 'marked as changing');
  for (const t of texts) if (t.el.tagName === 'TIME' || (t.fact.name!.length <= 40 && CLOCK.test(t.fact.name!))) dynamic.set(t.el, 'time or date');
  for (const el of watched.changed) if (el.isConnected && isVisible(el)) dynamic.set(el, 'changed while watched');
  for (const el of watched.moving) if (el.isConnected && isVisible(el)) dynamic.set(el, 'animation still running');
  for (const el of all) if (el.tagName === 'VIDEO' && !(el as HTMLVideoElement).paused) dynamic.set(el, 'playing video');
  const focused = doc.activeElement;
  if (focused && isEditable(focused) && !masks.some((m) => m.selector === selectorOf(focused))) dynamic.set(focused, 'blinking cursor');
  for (const [el, reason] of dynamic) addMask(el, 'dynamic', reason);
  // A name may repeat what a mask hides.
  const hidden = (options.ownerMasks ?? []).flatMap((s) => bySelector(s) ?? []);
  if (hidden.length) sources.forEach((el, i) => { if (hidden.some((h) => within(el, h) || within(h, el))) delete elements[i]!.name; });

  // The outermost boxes that are too wide: one table, not each of its cells.
  const wide: PageMeasure['wide'] = [];
  const past = (el: Element) => { const b = el.getBoundingClientRect(); return b.width > 0 && (css(root).direction === 'rtl' ? b.left + win.scrollX < -1 : b.right + win.scrollX > clientWidth + 1); };
  if (scroller.scrollWidth > clientWidth + 1) {
    for (const el of all) {
      if (wide.length >= 5) break;
      if (el === root || el === doc.body || !past(el) || (el.parentElement && el.parentElement !== root && el.parentElement !== doc.body && past(el.parentElement)) || !isVisible(el) || closestUp(el, (e) => css(e).position === 'fixed')) continue;
      const rect = toRect(el.getBoundingClientRect());
      const c = clipOf(el, rect, false);
      if (!c.clip && !c.scroller) wide.push({ selector: selectorOf(el), rect });
    }
  }

  const loc = doc.location;
  return {
    url: `${loc.origin}${loc.pathname}`,
    documentId: `${Math.round(win.performance.timeOrigin)}-${hash(loc.href)}`,
    viewport: { width: win.innerWidth, height: vh, dpr: win.devicePixelRatio, clientWidth },
    scroll: { x: r1(win.scrollX), y: r1(win.scrollY), maxY: Math.max(0, scroller.scrollHeight - scroller.clientHeight) },
    contentWidth: scroller.scrollWidth,
    clipsX: [root, doc.body].some((e) => !!e && /hidden|clip/.test(css(e).overflowX)),
    rtl: css(root).direction === 'rtl',
    locale: root.lang || win.navigator.language,
    browser: browserOf(win),
    colorScheme: win.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    reducedMotion: !!win.matchMedia?.('(prefers-reduced-motion: reduce)').matches,
    fontsReady: watched.fontsReady,
    modalOpen: !!modal,
    elements, wide, truncated, textOverlaps, bars, dialogs, anchors,
    shift: watched.shift,
    masks, maskProblems, frames,
  };
}

function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}
