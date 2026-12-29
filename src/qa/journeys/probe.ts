/**
 * What a journey asks the page besides its text and controls (#352, #371): which requests the site refused, whether an
 * opened dialog took the focus, and whether a control that was not found is in a closed menu. Reads only. Addresses are
 * returned as paths; what was sent or answered cannot be read here.
 */
import type { ElementTarget } from '../../shared/types/actions';

export interface ProbeAsk {
  origin: string;
  /** The mark of an earlier probe: requests before it are left out. */
  since?: PageMark;
  /** Controls to look for in closed parts. */
  missing?: Pick<ElementTarget, 'role' | 'name' | 'text' | 'label' | 'exact'>[];
}
export interface PageMark {
  /** Tells one document from the next. */
  document: number;
  time: number;
}
export interface PageProbe {
  mark: PageMark;
  /** Finished requests to the page's own site that carry data, since the mark. */
  requests: { path: string; status: number }[];
  /** Open dialogs. */
  dialogs: { name: string; /** It must hold the focus: modal, or a dialog element with a control in it. */ needsFocus: boolean; focused: boolean }[];
  /** The page itself says that something is wrong: a field marked as invalid, or an alert. */
  complains: boolean;
  /** For each missing control: the name of the visible control that opens the closed part it is in. */
  closed: (string | null)[];
}

/** Runs in the page, so it uses nothing from this file. Null on another origin. */
export function probePage(ask: ProbeAsk): PageProbe | null {
  if (location.origin !== ask.origin) return null;
  const all: Element[] = [];
  const look = (root: Document | ShadowRoot): void => {
    for (const el of root.querySelectorAll('*')) {
      all.push(el);
      if (el.shadowRoot) look(el.shadowRoot);
    }
  };
  look(document);
  const words = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();
  const shown = (e: Element): boolean => e.checkVisibility({ visibilityProperty: true }) && e.getBoundingClientRect().width > 0;
  const byIds = (e: Element, attribute: string): string => words((e.getAttribute(attribute) ?? '').split(/\s+/).filter(Boolean).map((id) => (e.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? '').join(' '));
  const nameOf = (e: Element): string => (byIds(e, 'aria-labelledby') || words(e.getAttribute('aria-label')) || words((e as HTMLInputElement).labels?.[0]?.textContent) || words(e.textContent) || words(e.querySelector('img')?.alt) || words(e.getAttribute('title'))).slice(0, 200);

  let focus = document.activeElement;
  while (focus?.shadowRoot?.activeElement) focus = focus.shadowRoot.activeElement;
  const holds = (outer: Element): boolean => {
    for (let n: Node | null = focus; n; n = n.parentNode ?? ((n as ShadowRoot).host || null)) if (n === outer) return true;
    return false;
  };
  const dialogs = all.filter((e) => e.matches('dialog[open], [role="dialog"], [role="alertdialog"]') && shown(e)).map((e) => ({
    name: nameOf(e).slice(0, 60),
    // show() and showModal() move the focus themselves; a dialog element without it was only made visible.
    needsFocus: e.matches(':modal, [aria-modal="true"]') || (e.localName === 'dialog' && [...e.querySelectorAll('button, a[href], input, select, textarea')].some(shown)),
    focused: holds(e),
  }));

  const mark = { document: performance.timeOrigin, time: performance.now() };
  const sameDocument = !ask.since || ask.since.document === mark.document;
  const requests = sameDocument
    ? (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
        .filter((r) => /^(fetch|xmlhttprequest|beacon)$/.test(r.initiatorType) && r.startTime >= (ask.since?.time ?? 0) && r.responseStatus > 0 && new URL(r.name).origin === location.origin)
        .slice(-50)
        .map((r) => ({ path: new URL(r.name).pathname, status: r.responseStatus }))
    : [];

  const openers = all.filter((e) => e.matches('[aria-controls], [popovertarget], summary, [aria-haspopup]'));
  /** The visible control that opens the part `el` is hidden in. */
  const openerOf = (el: Element): string | null => {
    for (let e: Element | null = el.parentElement; e; e = e.parentElement) {
      if (shown(e) && !(e instanceof HTMLDetailsElement && !e.open)) continue;
      const id = e.getAttribute('id');
      const by = e instanceof HTMLDetailsElement ? e.querySelector('summary') : id ? openers.find((o) => o.getAttribute('aria-controls')?.split(/\s+/).includes(id) || o.getAttribute('popovertarget') === id) : undefined;
      if (by && shown(by)) return nameOf(by).slice(0, 60) || 'menu';
    }
    return null;
  };
  const TAGS: Record<string, string> = { link: 'a[href], area[href]', button: 'button, summary, input[type="button"], input[type="submit"], input[type="reset"]', textbox: 'input, textarea', combobox: 'select', checkbox: 'input[type="checkbox"]', radio: 'input[type="radio"]' };
  const closed = (ask.missing ?? []).map((t): string | null => {
    const wanted = words(t.name ?? t.label ?? t.text).toLowerCase();
    if (!wanted) return null;
    const role = t.role?.toLowerCase();
    const candidates = all.filter((e) => (role ? e.matches(`[role="${CSS.escape(role)}"]`) || (!e.hasAttribute('role') && !!TAGS[role] && e.matches(TAGS[role])) : e.matches('a[href], button, input, select, textarea, summary, [role]')) && nameOf(e).toLowerCase() === wanted);
    // One that is visible is there: then something else is wrong.
    if (!candidates.length || candidates.some(shown)) return null;
    return candidates.map(openerOf).find((o) => o !== null) ?? null;
  });

  const complains = all.some((e) => (e.matches('[aria-invalid="true"]') || (e.matches('[role="alert"]') && !!words(e.textContent))) && shown(e));
  return { mark, requests, dialogs, complains, closed };
}

/** The site understood what was sent and did not accept it. Other errors can come from something else on the page. */
const NOT_ACCEPTED: ReadonlySet<number> = new Set([400, 409, 422]);

/**
 * A step was meant to change data, the page shows what was expected, and yet the site refused what was sent.
 * `certain`: nothing the step sent was accepted.
 */
export function refusedRequest(before: PageProbe | undefined, after: PageProbe | undefined): { certain: boolean; text: string } | undefined {
  if (!before || !after || after.complains || before.mark.document !== after.mark.document) return undefined;
  const good = (path: string) => after.requests.some((r) => r.path === path && r.status < 400);
  // What failed before the step too, such as a counter, has nothing to do with it; what worked at a second try is no problem.
  const bad = after.requests.filter((r) => r.status >= 400 && !good(r.path) && !before.requests.some((b) => b.path === r.path && b.status >= 400));
  const it = bad.find((r) => NOT_ACCEPTED.has(r.status)) ?? bad[0];
  if (!it) return undefined;
  const certain = NOT_ACCEPTED.has(it.status) && bad.length === after.requests.length;
  return { certain, text: `the page shows the expected state, but the site refused the request it sent (${it.path} answered ${it.status})${certain ? '' : ', which may or may not matter'}` };
}

/** A dialog that opened since `before` and should hold the focus. */
export function openedDialog(before: PageProbe | undefined, after: PageProbe | undefined): PageProbe['dialogs'][number] | undefined {
  if (!before || !after) return undefined;
  const count = (p: PageProbe, name: string) => p.dialogs.filter((d) => d.name === name).length;
  const fresh = after.dialogs.filter((d) => d.needsFocus && (before.mark.document !== after.mark.document || count(after, d.name) > count(before, d.name)));
  // A correctly focused dialog must not hide another newly opened dialog
  // whose focus was never moved inside it.
  return fresh.find((d) => !d.focused) ?? fresh[0];
}
