import type { PageChangeSummary } from '../../shared/types/results';
import { sleep } from '../../shared/util/timeout';

const STATE_ATTRS = ['aria-expanded', 'aria-checked', 'aria-pressed', 'aria-selected', 'aria-hidden', 'open', 'class', 'value', 'disabled', 'hidden', 'style'];

function targetState(el: Element | undefined): string {
  if (!el) return '';
  const parts = STATE_ATTRS.map((a) => `${a}=${el.getAttribute(a) ?? ''}`);
  const anyEl = el as HTMLInputElement;
  if ('checked' in anyEl) parts.push(`checked=${String(anyEl.checked)}`);
  if ('value' in anyEl) parts.push(`v=${String(anyEl.value)}`);
  return parts.join('|');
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

  start(target?: Element): ObservationHandle {
    const win = this.doc.defaultView ?? window;
    const before = {
      url: this.doc.location?.href ?? '',
      title: this.doc.title,
      focus: this.doc.activeElement,
      scrollX: win.scrollX,
      scrollY: win.scrollY,
      target: targetState(target),
    };
    let mutationCount = 0;
    let addedNodes = 0;
    let removedNodes = 0;
    let attributeChanges = 0;
    let lastMutation = Date.now();
    const observer = new MutationObserver((records) => {
      lastMutation = Date.now();
      for (const r of records) {
        mutationCount++;
        addedNodes += r.addedNodes.length;
        removedNodes += r.removedNodes.length;
        if (r.type === 'attributes') attributeChanges++;
      }
    });
    observer.observe(this.doc, { subtree: true, childList: true, attributes: true, characterData: true });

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
      },
      stop: () => {
        if (stopped) return stopped;
        // Flush pending records.
        for (const r of observer.takeRecords()) {
          mutationCount++;
          addedNodes += r.addedNodes.length;
          removedNodes += r.removedNodes.length;
          if (r.type === 'attributes') attributeChanges++;
        }
        observer.disconnect();
        const url = this.doc.location?.href ?? '';
        stopped = {
          urlChanged: url !== before.url,
          url,
          titleChanged: this.doc.title !== before.title,
          mutationCount,
          addedNodes,
          removedNodes,
          attributeChanges,
          focusChanged: this.doc.activeElement !== before.focus && !(target && this.doc.activeElement && target.contains(this.doc.activeElement)),
          targetFocused: !!target && !!this.doc.activeElement && target.contains(this.doc.activeElement),
          scrollChanged: win.scrollX !== before.scrollX || win.scrollY !== before.scrollY,
          targetChanged: !!target && target.isConnected && targetState(target) !== before.target,
          targetDetached: !!target && !target.isConnected,
        };
        return stopped;
      },
    };
  }
}
