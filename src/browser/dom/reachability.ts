/**
 * Whether a person could use a control (#540), beyond whether it is drawn. A page can keep a control in the document
 * that nobody can reach: switched off (`inert`), behind an open modal dialog, or placed off the page (a trap for
 * robots). Scripts can still fill in and click these, so the extension has to refuse by itself.
 */

/** The parent in the composed tree: out of a shadow root to its host. */
function composedParent(n: Node): Node | null {
  return n.parentNode ?? (n instanceof ShadowRoot ? n.host : null);
}

/** Whether `el` is `outer` or inside it, shadow roots included. */
export function composedContains(outer: Node, el: Node): boolean {
  for (let n: Node | null = el; n; n = composedParent(n)) if (n === outer) return true;
  return false;
}

/** The open modal dialogs (`showModal()`). While there is one, the browser makes everything outside it inert. */
function openModals(doc: Document): Element[] {
  try {
    return [...doc.querySelectorAll('dialog:modal')];
  } catch {
    return []; // an engine without :modal has no way to tell
  }
}

function scrolls(el: Element): boolean {
  const cs = getComputedStyle(el);
  return /(auto|scroll|overlay)/.test(`${cs.overflowX} ${cs.overflowY}`) && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth);
}

/** Left of or above the page's start, where no scrolling leads. Inside a list that scrolls, a row above the page is normal. */
function offPage(el: Element): boolean {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  const r = el.getBoundingClientRect();
  if (!win || !(r.width > 0 && r.height > 0)) return false;
  const above = r.bottom + win.scrollY <= 0;
  // In a right-to-left page the content goes on to the left.
  const before = r.right + win.scrollX <= 0 && getComputedStyle(doc.documentElement).direction !== 'rtl';
  if (!above && !before) return false;
  for (let n = composedParent(el); n; n = composedParent(n)) if (n instanceof Element && n !== doc.documentElement && n !== doc.body && scrolls(n)) return false;
  return true;
}

/** Why a person could not use the control now, in words for the result; undefined when nothing speaks against it. */
export function unusableReason(el: Element, opts: { offPage?: boolean } = {}): string | undefined {
  for (let n: Node | null = el; n; n = composedParent(n)) if (n instanceof Element && n.hasAttribute('inert')) return 'is in a part of the page that is switched off (inert)';
  const modals = openModals(el.ownerDocument);
  if (modals.length && !modals.some((m) => composedContains(m, el))) return 'is behind an open dialog';
  if (opts.offPage !== false && offPage(el)) return 'is placed outside the page, where nobody can see it';
  return undefined;
}
