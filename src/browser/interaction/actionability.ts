import { AgentError } from '../../shared/types/results';
import { accessibleName, getRole } from '../dom/accessibility';
import { isDisabled, isVisible, standInLabel } from '../dom/DOMInspector';

export interface Point { x: number; y: number }

/** Scrolls the element into view and returns the centre of its first client rect. */
export function scrollIntoViewAndGetPoint(el: Element): Point {
  el.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
  const rects = el.getClientRects();
  const r = rects.length ? rects[0]! : el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function describeShort(el: Element): string {
  const name = accessibleName(el).slice(0, 60);
  return `${getRole(el)}${name ? ` "${name}"` : ''} <${el.tagName.toLowerCase()}>`;
}

/**
 * Throws a structured error unless the element can receive user input right now.
 * Returns the point a pointer would hit.
 */
export function assertActionable(el: Element, opts: { checkOcclusion?: boolean } = {}): Point {
  if (!el.isConnected) throw new AgentError('STALE_REF', 'The element was removed from the page.', false, { reason: 'detached' });
  if (isDisabled(el)) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} is disabled.`, true);
  const label = standInLabel(el);
  const point = scrollIntoViewAndGetPoint(label ?? el);
  if (!label && !isVisible(el)) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} is not visible.`, true);
  if (opts.checkOcclusion !== false) {
    const doc = el.ownerDocument;
    const hit = typeof doc.elementFromPoint === 'function' ? deepElementFromPoint(doc, point) : null;
    if (hit && !isSameTarget(el, hit)) {
      throw new AgentError('TARGET_OCCLUDED', `${describeShort(el)} is covered by ${describeShort(hit)}.`, true, { occluder: describeShort(hit) });
    }
  }
  return point;
}

function deepElementFromPoint(doc: Document, p: Point): Element | null {
  let hit = doc.elementFromPoint(p.x, p.y);
  // Descend into open shadow roots.
  while (hit?.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(p.x, p.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function isSameTarget(el: Element, hit: Element): boolean {
  if (el === hit || el.contains(hit) || hit.contains(el)) return true;
  // Composed-tree containment for shadow DOM hosts.
  let n: Node | null = hit;
  while (n) {
    if (n === el) return true;
    const root = n.getRootNode();
    n = n.parentNode ?? (root instanceof ShadowRoot ? root.host : null);
  }
  // A <label> for the element forwards clicks to it.
  const label = hit.closest('label');
  if (label && ((label as HTMLLabelElement).control === el || label.contains(el))) return true;
  return false;
}
