import type { BrowserAction } from '../../shared/types/actions';
import type { PageChangeSummary, TabInfo, Verification } from '../../shared/types/results';

/**
 * Pure verification rules. They decide what an action's observable outcome
 * means; they never claim success they cannot see.
 */

export function verifyClick(changes: PageChangeSummary, extra: { navigating?: boolean; targetEditable?: boolean } = {}): Verification {
  const evidence: string[] = [];
  if (extra.navigating) evidence.push('page started navigating');
  if (changes.urlChanged) evidence.push(`URL changed to ${changes.url}`);
  if (changes.targetDetached) evidence.push('target was removed from the page');
  if (changes.targetChanged) evidence.push('target state changed');
  if (changes.titleChanged) evidence.push('document title changed');
  if (changes.addedNodes || changes.removedNodes) evidence.push(`${changes.addedNodes} node(s) added, ${changes.removedNodes} removed`);
  else if (changes.attributeChanges) evidence.push(`${changes.attributeChanges} attribute change(s)`);
  if (changes.focusChanged) evidence.push('focus moved to another element');
  if (extra.targetEditable && changes.targetFocused) evidence.push('field is focused');
  if (evidence.length) return { status: 'verified', evidence };
  return { status: 'no_observable_change', evidence: [`click dispatched but the page did not visibly react${changes.ownChanges ? ' (it only went on with what it changes by itself)' : ''}`] };
}

export function verifyTyping(expected: string, actual: string, mode: 'replace' | 'append'): Verification {
  const ok = mode === 'replace' ? actual === expected : actual.endsWith(expected);
  if (ok) return { status: 'verified', evidence: [`field value now ${mode === 'replace' ? 'equals' : 'ends with'} the typed text (${expected.length} chars)`] };
  // Inputs can legitimately reformat (e.g. phone masks). Report it rather than hide it.
  return {
    status: 'failed',
    evidence: [`expected field to ${mode === 'replace' ? 'equal' : 'end with'} typed text but it contains ${actual.length} chars that differ`],
  };
}

export function verifyScroll(before: { x: number; y: number }, after: { x: number; y: number }, atBoundary: boolean): Verification {
  const dx = Math.round(after.x - before.x);
  const dy = Math.round(after.y - before.y);
  if (dx || dy) return { status: 'verified', evidence: [`scrolled by (${dx}, ${dy}) px`] };
  if (atBoundary) return { status: 'verified', evidence: ['already at the scroll boundary'] };
  return { status: 'no_observable_change', evidence: ['scroll position did not change'] };
}

export function verifyState<T>(label: string, expected: T, actual: T): Verification {
  return expected === actual
    ? { status: 'verified', evidence: [`${label} is ${String(actual)}`] }
    : { status: 'failed', evidence: [`expected ${label} ${String(expected)} but it is ${String(actual)}`] };
}

/** Navigation outcome as seen from the tabs API. */
export function verifyNavigation(action: BrowserAction, before: TabInfo | undefined, after: TabInfo, expectedUrl?: string): Verification {
  const evidence: string[] = [];
  if (after.status !== 'complete') return { status: 'no_observable_change', evidence: [`tab is still ${after.status}`] };
  if (expectedUrl) {
    if (sameDestination(after.url, expectedUrl)) evidence.push(`tab is at ${after.url}`);
    else return { status: 'verified', evidence: [`tab loaded ${after.url} (requested ${expectedUrl}; likely redirected)`] };
  } else if (action.type === 'reload') {
    evidence.push('page reloaded');
  } else if (before && before.url !== after.url) {
    evidence.push(`URL changed from ${before.url} to ${after.url}`);
  } else {
    return { status: 'no_observable_change', evidence: ['URL did not change (no history entry?)'] };
  }
  return { status: 'verified', evidence };
}

function sameDestination(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin && ua.pathname.replace(/\/$/, '') === ub.pathname.replace(/\/$/, '') && ua.search === ub.search;
  } catch {
    return a === b;
  }
}

export const NOT_APPLICABLE: Verification = { status: 'not_applicable', evidence: [] };
