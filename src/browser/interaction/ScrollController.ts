import type { ScrollDirection } from '../../shared/types/actions';

export interface ScrollOutcome {
  container: 'page' | 'element';
  before: { x: number; y: number };
  after: { x: number; y: number };
  atBoundary: boolean;
}

function isScrollable(el: Element): boolean {
  const cs = getComputedStyle(el);
  const oy = cs.overflowY;
  const ox = cs.overflowX;
  const canY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 1;
  const canX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth > el.clientWidth + 1;
  return canY || canX;
}

/**
 * Scrolls the page, or — for app-like layouts where the document itself does
 * not scroll — the largest visible scrollable container.
 */
export class ScrollController {
  constructor(private readonly doc: Document = document) {}

  scrollIntoView(el: Element): ScrollOutcome {
    const win = this.doc.defaultView ?? window;
    const before = { x: win.scrollX, y: win.scrollY };
    const r0 = el.getBoundingClientRect();
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
    const r1 = el.getBoundingClientRect();
    const after = { x: before.x + (r0.left - r1.left), y: before.y + (r0.top - r1.top) };
    return { container: 'element', before, after, atBoundary: r0.top === r1.top && r0.left === r1.left };
  }

  /** The list or panel that scrolls `el`, or `el` itself when it scrolls. The page is none. */
  scrollerOf(el: Element): HTMLElement | null {
    for (let n: Element | null = el; n && n !== this.doc.body && n !== this.doc.documentElement; ) {
      if (n instanceof HTMLElement && isScrollable(n)) return n;
      const root: Node = n.getRootNode();
      n = n.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return null;
  }

  scroll(direction: ScrollDirection, amount?: number, inside?: HTMLElement): ScrollOutcome {
    const win = this.doc.defaultView ?? window;
    const se = (this.doc.scrollingElement ?? this.doc.documentElement) as HTMLElement;
    const pageScrollable = se.scrollHeight > win.innerHeight + 1 || se.scrollWidth > win.innerWidth + 1;
    const container: HTMLElement = inside ? inside : pageScrollable ? se : (this.findScrollContainer() ?? se);
    const isPage = container === se;
    const viewportH = isPage ? win.innerHeight : container.clientHeight;
    const viewportW = isPage ? win.innerWidth : container.clientWidth;
    const step = amount ?? Math.round((direction === 'left' || direction === 'right' ? viewportW : viewportH) * 0.8);
    const before = { x: container.scrollLeft, y: container.scrollTop };
    const maxY = container.scrollHeight - (isPage ? win.innerHeight : container.clientHeight);
    const maxX = container.scrollWidth - (isPage ? win.innerWidth : container.clientWidth);

    let x = before.x;
    let y = before.y;
    switch (direction) {
      case 'down': y += step; break;
      case 'up': y -= step; break;
      case 'right': x += step; break;
      case 'left': x -= step; break;
      case 'top': y = 0; break;
      case 'bottom': y = maxY; break;
    }
    x = Math.max(0, Math.min(x, Math.max(0, maxX)));
    y = Math.max(0, Math.min(y, Math.max(0, maxY)));
    container.scrollTo({ left: x, top: y, behavior: 'instant' as ScrollBehavior });
    const after = { x: container.scrollLeft, y: container.scrollTop };
    const atBoundary =
      (direction === 'down' || direction === 'bottom') ? before.y >= maxY - 1 :
      (direction === 'up' || direction === 'top') ? before.y <= 0 :
      direction === 'right' ? before.x >= maxX - 1 : before.x <= 0;
    return { container: isPage ? 'page' : 'element', before, after, atBoundary };
  }

  private findScrollContainer(): HTMLElement | null {
    let best: HTMLElement | null = null;
    let bestArea = 0;
    for (const el of Array.from(this.doc.querySelectorAll<HTMLElement>('body *'))) {
      if (!isScrollable(el)) continue;
      const r = el.getBoundingClientRect();
      const area = r.width * r.height;
      if (area > bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  }
}
