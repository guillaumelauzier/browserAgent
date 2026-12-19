/**
 * Revalidation of an approved action right before it runs (issue #24).
 *
 * A human approves a specific action on a specific element of a specific page.
 * Approvals can wait minutes; meanwhile the page may navigate, reload or
 * re-render. Element refs are per-document sequence numbers ("e3"), so after a
 * navigation the same ref can name a different element. Before executing, the
 * controller re-reads the tab, the document identity and the target and
 * compares them with what was shown in the approval. Any difference means the
 * approval no longer describes what would happen: the action is not performed.
 */
import type { BrowserAction } from '../../shared/types/actions';
import type { ResolvedElement, TabInfo } from '../../shared/types/results';
import { pageKey } from '../../shared/util/pageKey';

/** What the user saw when approving. */
export interface ApprovedContext {
  tab?: Pick<TabInfo, 'id' | 'url'>;
  /** Content-script document id when the approval was requested (absent if it could not be read). */
  documentId?: string;
  target?: ResolvedElement;
}

/** What is there now. `undefined` fields could not be read. */
export interface CurrentContext {
  tab?: Pick<TabInfo, 'id' | 'url' | 'status'>;
  documentId?: string;
  target?: ResolvedElement;
  /** Why the target could not be re-resolved (e.g. STALE_REF). */
  targetError?: string;
}

/** URLs compared without an in-page anchor; a hash route ("#/inbox/2") is another page (#144). */
const pageUrl = (u: string) => pageKey(u);

/** Fields that identify the element the user approved. Position and viewport state may change. */
const IDENTITY: (keyof ResolvedElement)[] = ['role', 'tag', 'name', 'type', 'href', 'sensitiveField', 'inForm'];

/** Actions whose approval does not depend on the current page's content. */
const PAGE_INDEPENDENT = new Set<BrowserAction['type']>(['navigate', 'openTab', 'listTabs']);

/** Returns why the approval is stale, or undefined when it still applies. */
export function staleReason(action: BrowserAction, approved: ApprovedContext, now: CurrentContext): string | undefined {
  if (action.type === 'openTab' || action.type === 'listTabs') return undefined;
  if (approved.tab) {
    if (!now.tab) return 'the tab was closed while waiting for approval';
    if (PAGE_INDEPENDENT.has(action.type)) return undefined;
    if (pageUrl(now.tab.url) !== pageUrl(approved.tab.url)) return `the page changed from ${approved.tab.url} to ${now.tab.url} while waiting for approval`;
    if (now.tab.status === 'loading') return 'the page started loading while waiting for approval';
  }
  if (approved.documentId !== undefined && now.documentId !== approved.documentId) return 'the page was reloaded or replaced while waiting for approval';
  if (approved.target) {
    if (!now.target) return `the approved element is no longer on the page${now.targetError ? ` (${now.targetError})` : ''}`;
    if (now.target.ref !== approved.target.ref) return 'a different element now answers to the approved reference';
    for (const k of IDENTITY) {
      if ((now.target[k] ?? undefined) !== (approved.target[k] ?? undefined)) return `the approved element changed (${k}: "${String(approved.target[k] ?? '')}" → "${String(now.target[k] ?? '')}")`;
    }
    if (!now.target.visible) return 'the approved element is no longer visible';
    if (now.target.disabled && !approved.target.disabled) return 'the approved element is now disabled';
  }
  return undefined;
}
