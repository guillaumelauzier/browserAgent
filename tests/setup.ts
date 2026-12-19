// Shared test setup. jsdom has no layout engine: give elements a non-zero box
// unless a test overrides it, so visibility checks behave like a real page.
import 'fake-indexeddb/auto';

// Files that opt into `@vitest-environment node` (e.g. the real OCR engine test) have no DOM.
if (typeof Element !== 'undefined') {
  const realRect = Element.prototype.getBoundingClientRect;
  Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: function (this: Element) {
      const custom = (this as Element & { __rect?: DOMRect }).__rect;
      if (custom) return custom;
      if (!this.isConnected) return realRect.call(this);
      return { x: 10, y: 10, left: 10, top: 10, width: 100, height: 20, right: 110, bottom: 30, toJSON() {} } as DOMRect;
    },
  });
  Object.defineProperty(Element.prototype, 'getClientRects', {
    configurable: true,
    value: function (this: Element) {
      return [this.getBoundingClientRect()];
    },
  });
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = function () {};
  }
}
