/**
 * A synthetic page shaped like a chat application (#144 owner retests): a
 * main conversation, a long and re-rendering sidebar of other conversations
 * (each snapshot gives its links new refs), and a hidden profile menu button.
 * No real site content: every title and address is invented.
 */
import type { BrowserAction } from '../../src/shared/types/actions';
import type { ActionResult, PageInspection, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';

export const CHAT_URL = 'https://chat.example.test/c/synthetic-0001';
export const CHAT_TITLE = 'Synthetic Chat — Weekly plan';
export const SIDEBAR_SIZE = 80;

const el = (ref: string, role: string, name: string, visible = true, href?: string): ResolvedElement =>
  ({ ref, role, name, tag: role === 'link' ? 'a' : 'button', visible, ...(href && { href }) }) as unknown as ResolvedElement;

export function chatLikeBrowser(opts: { url?: string } = {}) {
  let url = opts.url ?? CHAT_URL;
  let renders = 0;
  const actions: BrowserAction[] = [];
  const ok = (a: BrowserAction, result?: unknown, status: 'verified' | 'not_applicable' = 'not_applicable'): ActionResult =>
    ({ success: true, action: a, verification: { status, evidence: [] }, result, durationMs: 1, timestamp: 0 }) as unknown as ActionResult;
  const sidebar = () => Array.from({ length: SIDEBAR_SIZE }, (_, i) => ({ text: `Other conversation ${i + 1}`, href: `https://chat.example.test/c/other-${i + 1}` }));
  const snapshot = (): PageSnapshot => {
    // The sidebar re-renders: its links get new refs on every snapshot.
    const base = 1000 + 100 * ++renders;
    return {
      url,
      title: url === CHAT_URL ? CHAT_TITLE : 'Synthetic Chat — Other',
      documentId: `d${renders}`,
      viewport: { width: 1200, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 4000, scrollWidth: 1200 },
      elements: [
        el('e1', 'button', 'Open profile menu', false),
        el('e2', 'textbox', 'Message'),
        ...sidebar().map((l, i) => el(`e${base + i}`, 'link', l.text, true, l.href)),
      ],
      truncated: 0,
      frames: [],
      headings: ['Weekly plan'],
    } as unknown as PageSnapshot;
  };
  const inspection = (a: Extract<BrowserAction, { type: 'inspectPage' }>): PageInspection => {
    const include = new Set(a.include?.length ? a.include : ['meta', 'headings', 'links']);
    const main = a.mainOnly === true;
    const p: PageInspection = { url, title: url === CHAT_URL ? CHAT_TITLE : 'Synthetic Chat — Other' };
    if (main) p.mainOnly = true;
    if (include.has('meta')) p.meta = { description: 'A synthetic chat application.' };
    if (include.has('headings')) p.headings = main ? [{ level: 1, text: 'Weekly plan' }] : [{ level: 2, text: 'Today' }, { level: 2, text: 'Previous 7 days' }, { level: 1, text: 'Weekly plan' }];
    if (include.has('links')) p.links = (main ? [] : sidebar()).map((l) => ({ ...l, sameOrigin: true })).slice(0, a.maxLinks ?? 100);
    if (include.has('text')) p.text = main ? 'Weekly plan\nMonday: review the synthetic report.' : `${sidebar().map((l) => l.text).join('\n')}\nWeekly plan\nMonday: review the synthetic report.`;
    return p;
  };
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, snapshot());
    actions.push(a);
    switch (a.type) {
      case 'inspectPage':
        return ok(a, inspection(a));
      case 'listTabs':
        return ok(a, [
          { windowId: 1, id: 1, url, title: url === CHAT_URL ? CHAT_TITLE : 'Synthetic Chat — Other', active: true, agentControlled: false },
          { windowId: 1, id: 2, url: 'https://docs.example.test/guide', title: 'Synthetic Guide', active: false, agentControlled: false },
          { windowId: 1, id: 3, url: 'https://news.example.test/', title: 'Synthetic News', active: false, agentControlled: false },
        ]);
      case 'extractText':
        return ok(a, { url, text: 'Weekly plan\nMonday: review the synthetic report.' });
      case 'navigate':
        url = a.url;
        return ok(a, { url }, 'verified');
      case 'click':
        // A sidebar link leaves the conversation.
        url = 'https://chat.example.test/c/other-1';
        return ok(a, { url }, 'verified');
      default:
        return ok(a);
    }
  };
  return {
    execute,
    actions,
    get url() {
      return url;
    },
    /** Something other than the agent moves the tab (the user, or the page itself). */
    moveTo(next: string) {
      url = next;
    },
    tab: () => ({ id: 1, windowId: 1, url, title: url === CHAT_URL ? CHAT_TITLE : 'Synthetic Chat — Other', active: true, agentControlled: false }),
  };
}
