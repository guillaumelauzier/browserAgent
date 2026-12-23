/**
 * Runs the serialized Contact info reader inside its own jsdom window, as
 * Chrome does with an injected function: source text in, plain data out.
 */
// @ts-expect-error jsdom ships no type declarations.
import { JSDOM } from 'jsdom';
import { DIALOG_LABELS, readContactDialog } from '../../src/browser/selectedProfile';
import type { ProfileRead } from '../../src/crm/selectedReview';

/** `speed` shortens every wait in the page by the same factor, to reach the deadline quickly. */
export async function readInDom(url: string, html: string, speed = 1): Promise<ProfileRead> {
  const { window } = new JSDOM(html, {
    url,
    runScripts: 'dangerously', // only the fixture's own markup
    beforeParse(w: Window & typeof globalThis) {
      const wait = w.setTimeout.bind(w);
      w.setTimeout = ((fn: () => void, ms = 0) => wait(fn, ms / speed)) as typeof w.setTimeout;
      const start = performance.now();
      Object.defineProperty(w.performance, 'now', { value: () => (performance.now() - start) * speed });
      // jsdom has no layout: visibility and line breaks follow the few rules the fixtures need.
      const hidden = 'dialog:not([open]), template, script, [hidden]';
      w.Element.prototype.getClientRects = function () { return (this.isConnected && !this.closest(hidden) ? [{}] : []) as unknown as DOMRectList; };
      const text = (n: Node): string => {
        if (n.nodeType === 3) return (n.nodeValue ?? '').replace(/\s+/g, ' ');
        if (n.nodeType !== 1 || (n as Element).matches(hidden)) return '';
        const inner = [...n.childNodes].map(text).join('');
        return /^(?:P|DIV|H[1-6]|SECTION|DIALOG|DT|DD)$/.test(n.nodeName) ? '\n' + inner + '\n' : inner;
      };
      Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get(this: HTMLElement) { return [...this.childNodes].map(text).join('').trim(); } });
    },
  });
  const slug = decodeURIComponent(new URL(url).pathname.split('/')[2]!);
  try {
    const result: unknown = await window.eval('(' + readContactDialog.toString() + ')(' + JSON.stringify({ slug, labels: DIALOG_LABELS }) + ')');
    return JSON.parse(JSON.stringify(result)) as ProfileRead;
  } finally { window.close(); }
}
