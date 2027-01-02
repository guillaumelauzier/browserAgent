import { walkElements } from '../dom/DOMInspector';

/** How long the page is watched after a reading. Bounded, so an open page costs nothing while the agent is idle. */
const WATCH_MS = 5_000;
/** Changes closer together than this are one occasion (a single redraw can arrive in several parts). */
const APART_MS = 100;
/** So many separate occasions make a habit: a clock, a feed, an animation. */
const HABIT = 3;
/** Records looked at per delivery. A page that changes more than this is counted well enough by the first ones. */
const MAX_RECORDS = 200;

const CHANGES = { subtree: true, childList: true, attributes: true, characterData: true } as const;

/** Observes the document and its open shadow roots, which a document's own observer does not see into. */
export function observeAll(observer: MutationObserver, doc: Document): void {
  observer.observe(doc, CHANGES);
  for (const el of walkElements(doc)) if (el.shadowRoot) observer.observe(el.shadowRoot, CHANGES);
}

/** The kind of place a change was made in: its element and two around it, by tag, role and class. Every row of one table is the same kind. */
export function placeOf(n: Node): string {
  const parts: string[] = [];
  let el: Element | null = n instanceof Element ? n : n instanceof ShadowRoot ? n.host : n.parentElement;
  for (let i = 0; el && i < 3; i++, el = el.parentElement) parts.push(`${el.localName}|${el.getAttribute('role') ?? ''}|${el.getAttribute('class') ?? ''}`);
  return parts.join('<');
}

/** Counts on how many separate occasions each kind of place changed. */
export class Occasions {
  private readonly seen = new Map<string, { times: number; last: number }>();

  add(records: readonly MutationRecord[], now: number): void {
    for (const r of records.slice(0, MAX_RECORDS)) {
      const key = placeOf(r.target);
      const s = this.seen.get(key);
      if (!s) this.seen.set(key, { times: 1, last: now });
      else if (now - s.last >= APART_MS) Object.assign(s, { times: s.times + 1, last: now });
    }
  }

  habits(): string[] {
    return [...this.seen].filter(([, s]) => s.times >= HABIT).map(([k]) => k);
  }
}

/**
 * What the page changes by itself (#540). It is watched for a moment after each reading, which is while the next step
 * is being decided, and not during an action. A change of the same kind during an action is then no proof of it.
 */
export class ActivityWatch {
  private observer: MutationObserver | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private occasions = new Occasions();
  private readonly known = new Set<string>();

  constructor(private readonly doc: Document) {}

  start(): void {
    this.stop();
    this.occasions = new Occasions();
    this.observer = new MutationObserver((records) => this.occasions.add(records, Date.now()));
    observeAll(this.observer, this.doc);
    this.timer = setTimeout(() => this.stop(), WATCH_MS);
  }

  /** Ends the watch. What it learned stays for this document. */
  stop(): void {
    if (!this.observer) return;
    clearTimeout(this.timer);
    this.observer.disconnect();
    this.observer = undefined;
    for (const k of this.occasions.habits()) this.known.add(k);
  }

  habits(): ReadonlySet<string> {
    return this.known;
  }
}
