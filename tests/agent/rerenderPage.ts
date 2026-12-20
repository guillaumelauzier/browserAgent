/**
 * PERF-12 (#174): a synthetic page that re-renders, for compiled-workflow replays (integration tests and
 * `bench:workflows`). It resolves targets by ref (current render only) or by role and name like the controller, and
 * keeps its own state and action log: the oracles are independent of the code under test. Fakes only.
 */
import type { BrowserAction, ElementTarget } from '../../src/shared/types/actions';
import type { ActionResult, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { matchesTarget } from '../../src/workflows/checks';
import { el, fail, ok } from './helpers';

export const URL = 'https://forms.example.test/';

export interface PageOpts {
  /** The Add Element button no longer adds anything (the site changed). */
  addsNothing?: boolean;
  /** Two "Add Element" buttons: the description is ambiguous. */
  twoAdds?: boolean;
  /** The field silently drops what is typed. */
  dropsTyping?: boolean;
  /** Each action's result is decided here first (approval rejected, timeout, …). */
  intercept?: (a: BrowserAction) => ActionResult | undefined;
}

/**
 * A synthetic page that re-renders: refs are stable between renders (as the content script's ref registry keeps them
 * for the same node), and every render (each Add Element click, or `rerender()`) hands out new ones; refs from an
 * earlier render are stale.
 */
export function page(o: PageOpts = {}) {
  const state = { deletes: 0, quantity: '', terms: false, url: URL };
  let gen = 0;
  const actions: BrowserAction[] = [];
  const base = (): Omit<ResolvedElement, 'ref'>[] => [
    { ...el({ ref: '', role: 'heading', name: 'Synthetic form', tag: 'h1' }) },
    { ...el({ ref: '', role: 'button', name: 'Add Element', tag: 'button', type: 'button' }) },
    ...(o.twoAdds ? [el({ ref: '', role: 'button', name: 'Add Element', tag: 'button', type: 'button' })] : []),
    { ...el({ ref: '', role: 'spinbutton', name: 'Quantity', tag: 'input', type: 'number', editable: true, value: state.quantity, inForm: true }) },
    { ...el({ ref: '', role: 'checkbox', name: 'Accept terms', tag: 'input', type: 'checkbox', checked: state.terms }) },
    ...Array.from({ length: state.deletes }, () => el({ ref: '', role: 'button', name: 'Delete', tag: 'button', type: 'button' })),
  ];
  let current: ResolvedElement[] = [];
  const rerender = () => gen++;
  const snapshot = (): PageSnapshot => {
    current = base().map((e, i) => ({ ...e, ref: `e${gen * 100 + i}` }) as ResolvedElement);
    return { url: state.url, title: 'Synthetic form', documentId: `doc${gen}`, viewport: { width: 1, height: 1, scrollX: 0, scrollY: 0, scrollHeight: 1, scrollWidth: 1 }, elements: current, truncated: 0, frames: [], headings: [] };
  };
  /** Resolves like the controller: a ref of the current render, or a description matching exactly one element. */
  const resolve = (a: BrowserAction, t: ElementTarget): ResolvedElement | ActionResult => {
    if (t.ref) {
      const hit = current.find((e) => e.ref === t.ref);
      return hit ?? fail(a, 'STALE_REF');
    }
    const live = snapshot().elements.filter((e) => matchesTarget(e, t));
    if (live.length > 1) return fail(a, 'AMBIGUOUS_TARGET');
    return live[0] ?? fail(a, 'TARGET_NOT_FOUND');
  };
  const execute = async (a: BrowserAction): Promise<ActionResult> => {
    if (a.type === 'snapshot') return ok(a, 'not_applicable', snapshot());
    actions.push(a);
    const pre = o.intercept?.(a);
    if (pre) return pre;
    if (a.type === 'navigate') {
      state.url = a.url;
      return ok(a, 'verified', { url: a.url });
    }
    if (!('target' in a) || !a.target) return ok(a);
    const target = resolve(a, a.target);
    if ('success' in target) return target;
    const done = (status: ActionResult['verification']['status'] = 'verified'): ActionResult => ({ ...ok(a, status), target });
    switch (a.type) {
      case 'click':
        if (target.name === 'Add Element' && !o.addsNothing) state.deletes++;
        rerender();
        return done();
      case 'type':
        if (target.name === 'Quantity' && !o.dropsTyping) state.quantity = a.text;
        return done(o.dropsTyping ? 'failed' : 'verified');
      case 'check':
        if (target.name === 'Accept terms') state.terms = a.checked;
        return done();
      default:
        return done();
    }
  };
  return { execute, actions, state, rerender, effects: () => actions.filter((a) => a.type !== 'snapshot') };
}

