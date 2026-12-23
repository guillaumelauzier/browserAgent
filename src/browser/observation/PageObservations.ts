import type { SnapshotOptions } from '../../shared/types/messages';
import type { PageSnapshot } from '../../shared/types/results';
import { sleep } from '../../shared/util/timeout';
import { readsUnchanged, type DOMInspector, type ScanReads } from '../dom/DOMInspector';

/** An observation is dropped after this long, used or not: page content is not kept in memory for later. */
const HOLD_MS = 10_000;
/** One per kind of snapshot (the usual one and the query one). */
const MAX_HELD = 2;
/** After a change, the page must be still this long before it is read, so a half-rendered state is not. */
const QUIET_MS = 50;
/** How often a wait looks for changes that send no mutation record (style, layout, a value set by a script). */
const CHECK_MS = 50;

/** One scan of this document, with what is needed to prove that it still shows the page. */
class Held {
  private readonly observer: MutationObserver;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly roots = new Set<ShadowRoot>();
  private mutatedAt: number | undefined;
  private wake: (() => void) | undefined;

  constructor(
    readonly key: string,
    readonly snapshot: PageSnapshot,
    private readonly reads: ScanReads,
    private readonly inspector: DOMInspector,
    private readonly doc: Document,
    drop: (h: Held) => void,
  ) {
    this.observer = new MutationObserver(() => this.mutated());
    const all = { subtree: true, childList: true, attributes: true, characterData: true };
    this.observer.observe(doc, all);
    // A document's observer does not see into shadow roots: each open one is observed on its own.
    for (const el of reads.listed.keys()) {
      if (!el.shadowRoot) continue;
      this.roots.add(el.shadowRoot);
      this.observer.observe(el.shadowRoot, all);
    }
    this.timer = setTimeout(() => drop(this), HOLD_MS);
  }

  private mutated(): void {
    this.mutatedAt = Date.now();
    this.wake?.();
  }

  /**
   * Whether a new scan would give the same snapshot, decided in one synchronous step. Any mutation says no. What
   * mutation records do not report is read again: address, title, scroll and window size, design mode, a shadow root
   * attached since, live form state, and the visibility, place and cursor the page's styles give.
   */
  current(): boolean {
    if (this.observer.takeRecords().length) this.mutated();
    if (this.mutatedAt !== undefined) return false;
    const s = this.snapshot;
    if (s.url !== (this.doc.location?.href ?? '') || s.title !== this.doc.title || this.doc.designMode === 'on') return false;
    const v = this.inspector.viewport();
    if ((Object.keys(v) as (keyof typeof v)[]).some((k) => v[k] !== s.viewport[k])) return false;
    for (const el of this.reads.listed.keys()) if (el.shadowRoot && !this.roots.has(el.shadowRoot)) return false;
    return readsUnchanged(this.reads);
  }

  /** The snapshot, with the frames as they are now. */
  answer(): PageSnapshot {
    return { ...this.snapshot, frames: this.snapshot.frames.length ? this.inspector.framesAmong(this.reads.listed.keys()) : [], reused: true };
  }

  /** Resolves when the page differs from this observation and has then been still for a moment, or after `ms`. */
  async changed(ms: number): Promise<void> {
    const end = Date.now() + ms;
    let since: number | undefined;
    for (let now = Date.now(); now < end; now = Date.now()) {
      if (since === undefined && !this.current()) since = now;
      let next = CHECK_MS;
      if (since !== undefined) {
        next = Math.max(since, this.mutatedAt ?? 0) + QUIET_MS - now;
        if (next <= 0) return;
      }
      const mutation = new Promise<void>((r) => (this.wake = since === undefined ? r : undefined));
      await Promise.race([sleep(Math.min(next, end - now)), mutation]);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.observer.disconnect();
    this.mutatedAt ??= Date.now();
    this.wake?.();
  }
}

/**
 * #346: one page observation shared by the reads that ask the same of it. It lives in the content script of its own
 * document, so tab, frame and document always match, and nothing is stored: a navigation, a new content script, an
 * action of ours or HOLD_MS ends it. A read is answered from it only when `Held.current` proves, at that moment, that
 * a new scan would say the same. Otherwise the page is scanned.
 */
export class PageObservations {
  private held: Held[] = [];

  constructor(
    private readonly inspector: DOMInspector,
    private readonly doc: Document,
  ) {}

  read(options: SnapshotOptions): PageSnapshot {
    const { reuse, ...rest } = options;
    if (!reuse) return this.inspector.snapshot(rest);
    const known = this.find(options);
    if (known?.current()) return known.answer();
    if (known) this.drop(known);
    const { snapshot, reads } = this.inspector.observe(rest);
    // In design mode every element is editable, which no record reports when it is switched off again.
    if (this.doc.designMode !== 'on') {
      this.held.push(new Held(keyOf(options), snapshot, reads, this.inspector, this.doc, (h) => this.drop(h)));
      if (this.held.length > MAX_HELD) this.drop(this.held[0]!);
    }
    return snapshot;
  }

  /** Waits for the page to differ from what `options` last read. With nothing held there is nothing to compare: returns at once. */
  async waitForChange(options: SnapshotOptions, ms: number): Promise<void> {
    await this.find(options)?.changed(ms);
  }

  /** Our own action is about to change, or changed, the page: the next read is always a new scan. */
  clear(): void {
    for (const h of [...this.held]) this.drop(h);
  }

  private find(options: SnapshotOptions): Held | undefined {
    const key = keyOf(options);
    return this.held.find((h) => h.key === key);
  }

  private drop(h: Held): void {
    h.dispose();
    this.held = this.held.filter((x) => x !== h);
  }
}

const keyOf = (o: SnapshotOptions) => JSON.stringify([o.reuse?.scope, o.viewportOnly === true, o.maxElements ?? null, o.includeHidden === true]);
