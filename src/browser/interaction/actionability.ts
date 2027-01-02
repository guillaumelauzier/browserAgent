import { AgentError } from '../../shared/types/results';
import { accessibleName, getRole } from '../dom/accessibility';
import { isDisabled, isVisible, standInLabel } from '../dom/DOMInspector';
import { composedContains, unusableReason } from '../dom/reachability';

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
export function assertActionable(el: Element, opts: { checkOcclusion?: boolean; allowOffPage?: boolean } = {}): Point {
  if (!el.isConnected) throw new AgentError('STALE_REF', 'The element was removed from the page.', false, { reason: 'detached' });
  if (isDisabled(el)) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} is disabled.`, true);
  const label = standInLabel(el);
  const unusable = unusableReason(label ?? el, { offPage: !opts.allowOffPage });
  if (unusable) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} ${unusable}.`, true);
  const point = scrollIntoViewAndGetPoint(label ?? el);
  if (!label && !isVisible(el)) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} is not visible.`, true);
  if (opts.checkOcclusion !== false) {
    const doc = el.ownerDocument;
    const hit = typeof doc.elementFromPoint === 'function' ? deepElementFromPoint(doc, point) : null;
    if (hit && !isSameTarget(el, hit)) {
      if (!composedContains(hit, el)) throw new AgentError('TARGET_OCCLUDED', `${describeShort(el)} is covered by ${describeShort(hit)}.`, true, { occluder: describeShort(hit) });
      // The page answers with what is around the control: clipped away, closed to the pointer, or only not drawn at this point.
      const other = pointWithin(el, doc);
      if (!other) throw new AgentError('TARGET_NOT_INTERACTABLE', `${describeShort(el)} does not take clicks: a click there lands on ${describeShort(hit)}.`, true);
      return other;
    }
  }
  return point;
}

/** A point of the control where a click reaches it: the middle of each of its boxes, and of what it contains. */
function pointWithin(el: Element, doc: Document): Point | undefined {
  const boxes = [...el.getClientRects(), ...[...el.querySelectorAll('*')].slice(0, 20).map((c) => c.getBoundingClientRect())];
  for (const r of boxes.slice(0, 40)) {
    if (!(r.width > 0 && r.height > 0)) continue;
    const p = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    const hit = deepElementFromPoint(doc, p);
    if (hit && isSameTarget(el, hit)) return p;
  }
  return undefined;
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
  if (composedContains(el, hit)) return true;
  // Words put into a control through a slot belong to the component around it, and a click on them still reaches the control.
  if (el.getRootNode() instanceof ShadowRoot)
    for (const slot of [el, ...el.querySelectorAll('slot')]) if (slot instanceof HTMLSlotElement && slot.assignedNodes({ flatten: true }).some((n) => composedContains(n, hit) || (n.nodeType === Node.TEXT_NODE && n.parentNode === hit))) return true;
  // A <label> for the element forwards clicks to it.
  const label = hit.closest('label');
  if (label && ((label as HTMLLabelElement).control === el || label.contains(el))) return true;
  return false;
}
