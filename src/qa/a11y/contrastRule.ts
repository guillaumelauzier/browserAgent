/** Contrast of text (1.4.3) and of field boundaries (1.4.11), from computed styles. Doubt is reported, not guessed. */
import { compose, contrastRatio, isLargeText, meets, over, parseColor, showRatio, type PaintStep, type Rgba } from './contrast';
import { closest, contains, flatParent, isField, matchesAny, nativelyDisabled, type PageDom } from './dom';
import type { Sink } from './sink';
import type { ScanOptions } from './types';

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const UNREADABLE = 'The page uses a colour format this check cannot convert.';

interface Backdrop { steps: PaintStep[]; canvas: Rgba; /** Outermost element whose paint can still be seen. */ base: Element | null; doubt?: string }

/** Backgrounds from the outermost element down to `el`, and the reason they may not be what is really behind it. */
export function backdrop(dom: PageDom, el: Element): Backdrop {
  const steps: PaintStep[] = [];
  let doubt: string | undefined;
  let opaque: Element | null = null;
  // Outside an opaque background only group opacity matters: it lets what is behind shine through.
  let group = false;
  for (let n: Element | null = el; n; n = flatParent(n)) {
    const s = dom.style(n);
    const color = parseColor(s.backgroundColor || 'transparent');
    const opacity = s.opacity === '' ? 1 : Number(s.opacity);
    if (opacity < 1) group = true;
    if (!opaque || group) {
      if (!color) doubt ??= UNREADABLE;
      if (s.backgroundImage && s.backgroundImage !== 'none') doubt ??= 'There is an image or gradient behind it.';
      if (s.backdropFilter && s.backdropFilter !== 'none') doubt ??= 'A filter changes what is behind it.';
    }
    if ((s.filter && s.filter !== 'none') || (s.mixBlendMode && s.mixBlendMode !== 'normal')) doubt ??= 'A filter or blend mode changes the colours.';
    steps.unshift({ background: color ?? { r: 0, g: 0, b: 0, a: 0 }, opacity });
    if (!opaque && color?.a === 1) opaque = n;
  }
  // The canvas behind everything: white, unless the page opts into a dark colour scheme.
  if (!opaque) {
    if (/dark/.test(dom.style(dom.doc.documentElement).colorScheme ?? '')) doubt ??= 'The page sets no background and allows a dark colour scheme.';
    if (dom.prefix) doubt ??= 'The frame has no background of its own, so the page around it shows through.';
  }
  return { steps, canvas: WHITE, base: opaque, ...(doubt && { doubt }) };
}

const paints = (dom: PageDom, el: Element): boolean => {
  if (/^(img|video|canvas|iframe|object|embed)$/.test(el.localName)) return true;
  const s = dom.style(el);
  return (parseColor(s.backgroundColor || 'transparent')?.a ?? 1) > 0 || (!!s.backgroundImage && s.backgroundImage !== 'none');
};

/** A positioned element that paints; `through`: the pointer ignores it. */
interface Ghost { el: Element; box: DOMRect; through: boolean }

/** Something that is not an ancestor lies between the text and its background, or covers the text. */
function layered(dom: PageDom, el: Element, base: Element | null, r: DOMRect, ghosts: Ghost[]): string | undefined {
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const hits: Element[] | undefined = x >= 0 && y >= 0 && x < dom.win.innerWidth && y < dom.win.innerHeight ? (el.getRootNode() as Document).elementsFromPoint?.(x, y) : undefined;
  const related = (e: Element) => contains(e, el) || contains(el, e);
  if (hits?.length && hits.some((h) => h === el)) {
    const at = hits.indexOf(el);
    if (hits.slice(0, at).some((h) => !related(h) && paints(dom, h))) return 'Something else covers it at the current scroll position.';
    for (const h of hits.slice(at + 1)) {
      if (h === base) break;
      if (!related(h) && paints(dom, h)) return 'Another element is drawn behind it.';
    }
  }
  // Layers that ignore the pointer are invisible to the hit test, and nothing outside the window can be tested at all.
  const overlaps = ({ el: g, box: b }: Ghost) => b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top && !related(g);
  return ghosts.some((g) => (!hits?.length || g.through) && overlaps(g)) ? 'A positioned element overlaps it.' : undefined;
}

export function checkContrast(dom: PageDom, sink: Sink, exceptions: ScanOptions['exceptions'] = {}): void {
  const ghosts = dom.all.filter((el) => dom.rendered(el) && /^(absolute|fixed|sticky|relative)$/.test(dom.style(el).position) && paints(dom, el))
    .map((el): Ghost => ({ el, box: el.getBoundingClientRect(), through: dom.style(el).pointerEvents === 'none' }));
  const offLabels = new Set(dom.all.filter((e) => e.hasAttribute('aria-labelledby') && (nativelyDisabled(e) || e.getAttribute('aria-disabled') === 'true')).flatMap((e) => e.getAttribute('aria-labelledby')!.split(/\s+/)));
  for (const el of dom.all) {
    if (!dom.rendered(el) || dom.inert(el) || dom.visuallyHidden(el) || el.closest('svg')) {
      if (el.localName === 'text' && dom.rendered(el) && !dom.inert(el)) sink.uncertain(dom, 'a11y.contrast.text', el, 'The contrast of text drawn in an SVG was not calculated.');
      continue;
    }
    const field = isField(el);
    const inp = el as HTMLInputElement;
    // Which text a field shows: its value, or its placeholder while empty. The value itself is never kept.
    const typed = field && !/^(checkbox|radio|range|color|file)$/.test(inp.type) && (el.localName === 'select' || !!inp.value);
    const hint = field && !typed && !!inp.placeholder && el.localName !== 'select';
    const button = el.localName === 'input' && /^(button|submit|reset)$/.test(inp.type);
    const own = Array.from(el.childNodes).filter((n) => n.nodeType === 3 && /\S/.test(n.textContent ?? ''));
    if (typed || hint || button || (own.length && !/^(select|option|optgroup|textarea)$/.test(el.localName))) checkText(dom, sink, el, own as Text[], hint, ghosts, offLabels, exceptions);
    if (field) checkBoundary(dom, sink, el);
  }
}

function disabledText(el: Element, offLabels: Set<string>): boolean {
  if (closest(el, (e) => nativelyDisabled(e) || e.getAttribute('aria-disabled') === 'true')) return true;
  const label = closest(el, (e) => e.localName === 'label') as HTMLLabelElement | null;
  if (label?.control && (nativelyDisabled(label.control) || label.control.getAttribute('aria-disabled') === 'true')) return true;
  return closest(el, (e) => !!e.id && offLabels.has(e.id)) !== null;
}

function checkText(dom: PageDom, sink: Sink, el: Element, texts: Text[], hint: boolean, ghosts: Ghost[], offLabels: Set<string>, exceptions: NonNullable<ScanOptions['exceptions']>): void {
  const rule = 'a11y.contrast.text' as const;
  if (disabledText(el, offLabels)) return;
  const s = dom.style(el);
  let rect = el.getBoundingClientRect();
  if (texts.length && typeof dom.doc.createRange === 'function') {
    const range = dom.doc.createRange();
    range.selectNodeContents(texts[0]!);
    const drawn = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()).find((r) => r.width > 0 && r.height > 0) : undefined;
    if (typeof range.getClientRects === 'function' && !drawn) return;
    rect = drawn ?? rect;
  }
  const px = parseFloat(s.fontSize);
  if (px === 0) return;
  sink.seen(rule);
  const raw = hint ? dom.win.getComputedStyle(el, '::placeholder').color || s.color : s.getPropertyValue('-webkit-text-fill-color') || s.color;
  const ink = parseColor(raw || 'rgb(0, 0, 0)');
  if (!ink) return sink.uncertain(dom, rule, el, `Contrast is not known. ${UNREADABLE}`);
  const { steps, canvas, base, doubt } = backdrop(dom, el);
  const clipped = `${s.backgroundClip} ${s.getPropertyValue('-webkit-background-clip')}`.includes('text');
  const why = clipped ? 'The text is filled with a background.' : (doubt ?? layered(dom, el, base, rect, ghosts));
  if (why) return sink.uncertain(dom, rule, el, `Contrast is not known. ${why}`);
  if (ink.a === 0) return sink.uncertain(dom, rule, el, 'The text colour is fully transparent.');
  const { fg, bg } = compose(steps, ink, canvas);
  const ratio = contrastRatio(fg, bg);
  const large = isLargeText(px, Number(s.fontWeight === 'bold' ? 700 : s.fontWeight) || 400);
  const needed = large ? 3 : 4.5;
  if (meets(ratio, needed)) return;
  const found = { expected: `at least ${needed}:1${large ? ' (large text)' : ''}`, actual: showRatio(ratio) };
  const text = texts.map((t) => t.textContent).join('');
  if (matchesAny(el, exceptions.logo) || closest(el, (e) => /(^|[-_\s])(logo|logotype|wordmark)([-_\s]|$)/i.test(`${e.id} ${e.getAttribute('class') ?? ''}`))) {
    sink.uncertain(dom, rule, el, 'The contrast is too low, but this looks like a logo, which is exempt. Confirm that it is one.', found);
  } else if (texts.length && !/[\p{L}\p{N}]/u.test(text)) {
    sink.uncertain(dom, rule, el, 'A symbol has a low contrast. It needs 3:1 if it carries meaning.', found);
  } else if (s.textShadow && s.textShadow !== 'none') {
    sink.uncertain(dom, rule, el, 'The contrast is too low without the text shadow. The shadow may help.', found);
  } else if (dom.ariaHidden(el)) {
    sink.uncertain(dom, rule, el, 'The contrast is too low, but the text is hidden from screen readers. It is exempt only if it is pure decoration.', found);
  } else {
    sink.fail(dom, rule, el, `${hint ? 'The placeholder text' : 'This text'} is hard to read: its contrast is below the minimum.`, found);
  }
}

/** A field must be recognisable by its border or its fill. */
function checkBoundary(dom: PageDom, sink: Sink, el: Element): void {
  const rule = 'a11y.contrast.control' as const;
  const s = dom.style(el);
  const type = (el as HTMLInputElement).type;
  if (nativelyDisabled(el) || el.getAttribute('aria-disabled') === 'true' || /^(range|color|file)$/.test(type)) return;
  const appearance = s.appearance || s.getPropertyValue('-webkit-appearance');
  if (/^(checkbox|radio)$/.test(type) && appearance !== 'none') return;
  // Chrome's own text-field border.
  if (s.borderTopStyle === 'inset' && s.borderTopWidth === '2px') return;
  sink.seen(rule);
  const parent = flatParent(el);
  if (!parent) return;
  const outside = backdrop(dom, parent);
  const fill = parseColor(s.backgroundColor || 'transparent');
  const sides = (['Top', 'Right', 'Bottom', 'Left'] as const).filter((k) => parseFloat(s[`border${k}Width`]) > 0 && !/^(none|hidden|)$/.test(s[`border${k}Style`]));
  const borders = sides.map((k) => parseColor(s[`border${k}Color`]));
  const image = s.backgroundImage && s.backgroundImage !== 'none';
  const shadow = (s.boxShadow && s.boxShadow !== 'none') || (s.outlineStyle && !/^(none|auto)$/.test(s.outlineStyle) && parseFloat(s.outlineWidth) > 0);
  if (outside.doubt || !fill || borders.some((b) => !b) || image) return sink.uncertain(dom, rule, el, `The contrast of the field's edge is not known. ${outside.doubt ?? (image ? 'The field draws an image.' : UNREADABLE)}`);
  const around = compose(outside.steps, { r: 0, g: 0, b: 0, a: 0 }, outside.canvas).bg;
  const inside = over(fill, around);
  const ratios = [contrastRatio(inside, around), ...borders.map((b) => contrastRatio(over(b!, inside), around))];
  const best = Math.max(...ratios);
  if (meets(best, 3)) return;
  const found = { expected: 'at least 3:1', actual: showRatio(best) };
  if (shadow || !sides.some((_, i) => borders[i]!.a > 0) || Number(s.opacity) < 1) sink.uncertain(dom, rule, el, 'Nothing measurable marks the edge of this field. Check that people can see where it is.', found);
  else sink.fail(dom, rule, el, 'The edge of this field is hard to see: neither its border nor its fill stands out.', found);
}
