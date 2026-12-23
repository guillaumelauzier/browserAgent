/** Target size, minimum (2.5.8), with its exceptions. The geometry is pure. */
import { closest, contains, isField, matchesAny, nativelyDisabled, type PageDom } from './dom';
import { isControl } from './structure';
import type { Sink } from './sink';
import type { ScanOptions } from './types';

export interface Box { left: number; top: number; right: number; bottom: number }
export const MIN_TARGET = 24;

const width = (b: Box) => b.right - b.left;
const height = (b: Box) => b.bottom - b.top;
export const bigEnough = (b: Box): boolean => width(b) >= MIN_TARGET && height(b) >= MIN_TARGET;
const centre = (b: Box) => ({ x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 });

/** Spacing exception: a 24px circle on the target touches no other target, nor the circle of another small target. */
export function spaced(target: Box, others: Box[]): boolean {
  const c = centre(target);
  return others.every((o) => {
    if (!bigEnough(o)) {
      const d = centre(o);
      if (Math.hypot(c.x - d.x, c.y - d.y) < MIN_TARGET) return false;
    }
    const dx = Math.max(o.left - c.x, 0, c.x - o.right);
    const dy = Math.max(o.top - c.y, 0, c.y - o.bottom);
    return Math.hypot(dx, dy) >= MIN_TARGET / 2;
  });
}

/** A link inside a sentence: its line height is set by the text around it. */
function inline(dom: PageDom, el: Element): boolean {
  if (!/^inline/.test(dom.style(el).display) || el.localName === 'input') return false;
  const block = closest(el, (e) => e !== el && !/^(inline|contents)/.test(dom.style(e).display));
  if (!block) return false;
  let text = '';
  const collect = (n: Node) => {
    if (n === el) return;
    if (n.nodeType === 3) text += n.textContent;
    else if (n.nodeType === 1 && !isControl(dom, n as Element) && !(/^(block|flex|grid|list-item|table)/.test(dom.style(n as Element).display))) n.childNodes.forEach(collect);
  };
  block.childNodes.forEach(collect);
  // Separators between links ("|", "·") are not a sentence.
  return /[\p{L}\p{N}]/u.test(text);
}

/** Chrome's own look, untouched by the page. */
function unstyled(dom: PageDom, el: Element): boolean {
  const s = dom.style(el);
  if ((s.appearance || s.getPropertyValue('-webkit-appearance')) === 'none') return false;
  if (el.matches('input[type="checkbox"],input[type="radio"]')) return s.width === '13px' && s.height === '13px';
  if (el.localName === 'summary') return s.display === 'list-item' && s.lineHeight === 'normal' && parseFloat(s.paddingTop) === 0 && parseFloat(s.fontSize) >= 16;
  if (s.fontSize !== '13.3333px') return false;
  if (el.localName === 'select') return s.paddingTop === '0px' && s.borderTopWidth === '1px';
  return s.paddingTop === '1px' && s.borderTopWidth === '2px' && /^(outset|inset)$/.test(s.borderTopStyle);
}

export function checkTargets(dom: PageDom, sink: Sink, exceptions: ScanOptions['exceptions'] = {}): void {
  const rule = 'a11y.target.size' as const;
  const targets: { el: Element; box: Box }[] = [];
  for (const el of dom.all) {
    if (!isControl(dom, el) || el.localName === 'option' || !dom.rendered(el) || dom.inert(el) || dom.visuallyHidden(el)) continue;
    if (nativelyDisabled(el) || el.getAttribute('aria-disabled') === 'true' || dom.style(el).pointerEvents === 'none') continue;
    let box: Box = el.getBoundingClientRect();
    // A click on the label counts as a click on the field, so a label that touches the field enlarges it.
    const label = isField(el) ? Array.from((el as HTMLInputElement).labels ?? []).find((l) => contains(l, el)) : undefined;
    if (label && dom.rendered(label)) {
      const l = label.getBoundingClientRect();
      box = { left: Math.min(box.left, l.left), top: Math.min(box.top, l.top), right: Math.max(box.right, l.right), bottom: Math.max(box.bottom, l.bottom) };
    }
    targets.push({ el, box });
  }
  for (const { el, box } of targets) {
    sink.seen(rule);
    if (bigEnough(box) || inline(dom, el) || unstyled(dom, el)) continue;
    const near = targets.filter((t) => t.el !== el && !spaced(box, [t.box]) && !contains(t.el, el) && !contains(el, t.el));
    if (!near.length) continue;
    const label = isField(el) && Array.from((el as HTMLInputElement).labels ?? []).some((l) => dom.rendered(l) && bigEnough(l.getBoundingClientRect()));
    const href = el.localName === 'a' ? (el as HTMLAnchorElement).href : '';
    if (label || (href && targets.some((t) => t.el !== el && bigEnough(t.box) && (t.el as HTMLAnchorElement).href === href))) continue;
    const found = { expected: 'at least 24 by 24 CSS pixels, or enough space around it', actual: `${+width(box).toFixed(2)} by ${+height(box).toFixed(2)}` };
    if (matchesAny(el, exceptions.essential)) sink.uncertain(dom, rule, el, 'This target is too small. It was declared essential: confirm that its size cannot change.', found);
    else sink.fail(dom, rule, el, 'This target is small and too close to another one: people with limited precision may hit the wrong one.', found);
  }
}
