import type { PageChangeSummary } from '../../shared/types/results';
import { sleep } from '../../shared/util/timeout';
import { composedContains } from '../dom/reachability';
import { Occasions, observeAll, placeOf } from './ActivityWatch';

const STATE_ATTRS = ['aria-expanded', 'aria-checked', 'aria-pressed', 'aria-selected', 'aria-hidden', 'open', 'class', 'value', 'disabled', 'hidden', 'style'];

function targetState(el: Element | undefined): string {
  if (!el) return '';
  const parts = STATE_ATTRS.map((a) => `${a}=${el.getAttribute(a) ?? ''}`);
  const anyEl = el as HTMLInputElement;
  if ('checked' in anyEl) parts.push(`checked=${String(anyEl.checked)}`);
  if ('value' in anyEl) parts.push(`v=${String(anyEl.value)}`);
  return parts.join('|');
}

/** The element with the focus, also inside open shadow roots, where the document only names the outermost component. */
export function deepActiveElement(doc: Document): Element | null {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

export interface ObservationHandle {
  /** Resolves once the DOM has been quiet for `quietMs` (or `maxMs` elapsed). */
  settle(quietMs: number, maxMs: number): Promise<void>;
  stop(): PageChangeSummary;
}

/**
 * Observes DOM mutations, URL/title/focus/scroll changes around an action, so
 * the verifier can tell whether the action had any observable effect.
 */
export class PageStateObserver {
  constructor(private readonly doc: Document = document) {}

  /** `habits`: the kinds of places the page is known to change by itself (ActivityWatch). Changes there are counted apart. */
  start(target?: Element, habits: ReadonlySet<string> = new Set()): ObservationHandle {
    const win = this.doc.defaultView ?? window;
    const before = {
      url: this.doc.location?.href ?? '',
      title: this.doc.title,
      focus: deepActiveElement(this.doc),
      scrollX: win.scrollX,
      scrollY: win.scrollY,
      target: targetState(target),
    };
    let lastMutation = Date.now();
    /** Never quiet until the time was up: what then changed again and again is the page's own activity. */
    let restless = false;
    const occasions = new Occasions();
    const places = new Map<string, { records: number; added: number; removed: number; attributes: number }>();
    const count = (records: MutationRecord[]) => {
      occasions.add(records, Date.now());
      for (const r of records) {
        const key = placeOf(r.target);
        let p = places.get(key);
        if (!p) places.set(key, (p = { records: 0, added: 0, removed: 0, attributes: 0 }));
        p.records++;
        p.added += r.addedNodes.length;
        p.removed += r.removedNodes.length;
        if (r.type === 'attributes') p.attributes++;
      }
    };
    const observer = new MutationObserver((records) => {
      lastMutation = Date.now();
      count(records);
    });
    observeAll(observer, this.doc);

    let stopped: PageChangeSummary | null = null;
    return {
      settle: async (quietMs, maxMs) => {
        const start = Date.now();
        // Always wait at least one quiet period so async handlers can run.
        await sleep(Math.min(quietMs, maxMs));
        while (Date.now() - start < maxMs && Date.now() - lastMutation < quietMs) {
          // Exactly until the page has been quiet long enough, so the wait ends as soon as it is.
          await sleep(Math.max(1, Math.min(lastMutation + quietMs, start + maxMs) - Date.now()));
        }
        restless = Date.now() - lastMutation < quietMs;
      },
      stop: () => {
        if (stopped) return stopped;
        // Flush pending records.
        count(observer.takeRecords());
        observer.disconnect();
        const own = new Set([...habits, ...(restless ? occasions.habits() : [])]);
        const sum = { records: 0, added: 0, removed: 0, attributes: 0 };
        let ownChanges = 0;
        let titleByItself = false;
        for (const [key, p] of places) {
          if (own.has(key)) {
            ownChanges += p.records;
            if (key.startsWith('title|')) titleByItself = true;
          } else for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += p[k];
        }
        const focus = deepActiveElement(this.doc);
        const focusInTarget = !!target && !!focus && composedContains(target, focus);
        const url = this.doc.location?.href ?? '';
        stopped = {
          urlChanged: url !== before.url,
          url,
          titleChanged: this.doc.title !== before.title && !titleByItself,
          mutationCount: sum.records,
          addedNodes: sum.added,
          removedNodes: sum.removed,
          attributeChanges: sum.attributes,
          ...(ownChanges > 0 && { ownChanges }),
          focusChanged: focus !== before.focus && !focusInTarget,
          targetFocused: focusInTarget,
          scrollChanged: win.scrollX !== before.scrollX || win.scrollY !== before.scrollY,
          targetChanged: !!target && target.isConnected && targetState(target) !== before.target,
          targetDetached: !!target && !target.isConnected,
        };
        return stopped;
      },
    };
  }
}
