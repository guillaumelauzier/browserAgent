/**
 * Snapshot delta (PERF-08, #174; spec §8 of docs/PERFORMANCE-ARCHITECTURE.md).
 *
 * A decision that continues the previous decision's conversation (same document,
 * see ActionSelector) does not resend the page it already sent. It sends one of:
 * - `unchanged`: the listed elements, headings and frames are exactly as sent before;
 * - `delta`: the listed elements that are new or changed, and the refs no longer listed;
 * - `full`: the whole view, as a stateless decision would get it.
 *
 * The view compared is what the prompt LISTS (the PERF-07 ranked list, rendered line by line),
 * not the raw snapshot, so a delta is exactly the difference between two listings.
 *
 * Only within one document: a different `documentId` or address, or no earlier view, is always
 * `full`. So is a change of more than `MAX_CHANGED_SHARE` of the listing, or a delta that would
 * not be shorter than the full view.
 *
 * Security: this only chooses what the prompt shows. Refs are validated at dispatch against the
 * controller's own resolution (#168: stale and hidden refusals), so a ref from an earlier message
 * is never revived by a delta: if its element is gone, the click is refused as before.
 */

/** What the prompt lists for one page, in listing order (sanitised later, with the rest of the untrusted block). */
export interface DomView {
  /** `PageSnapshot.documentId`: refs are only valid within one document. */
  documentId: string;
  /** `PageSnapshot.generation` when known (diagnostics only: the comparison is on the listing itself). */
  generation?: number;
  url: string;
  title: string;
  /** Headings line, frame lines and the "+N more" line: compared as text. */
  extra: string[];
  /** Listed element refs in order, and each one's rendered line. */
  refs: string[];
  lines: ReadonlyMap<string, string>;
}

export type DomDelta =
  | { kind: 'unchanged' }
  | { kind: 'delta'; added: string[]; changed: string[]; removed: string[]; extra?: string[] }
  | { kind: 'full'; reason: 'first' | 'new_document' | 'address' | 'title' | 'large_change' | 'not_shorter' };

/** Above this share of changed, added or removed lines, the full view is sent instead of a delta. */
export const MAX_CHANGED_SHARE = 0.4;

const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Builds a view from rendered element lines (`[ref] role "name" …`), in listing order. */
export function domView(o: { documentId: string; generation?: number; url: string; title: string; elementLines: readonly string[]; extra: readonly string[] }): DomView {
  const refs: string[] = [];
  const lines = new Map<string, string>();
  for (const line of o.elementLines) {
    const ref = /^\[([^\]]+)\]/.exec(line)?.[1];
    if (!ref || lines.has(ref)) continue;
    refs.push(ref);
    lines.set(ref, line);
  }
  return { documentId: o.documentId, ...(o.generation !== undefined && { generation: o.generation }), url: o.url, title: o.title, extra: [...o.extra], refs, lines };
}

/** What changed between the view sent last and the next one (see the module comment for the rules). */
export function diffView(prev: DomView | undefined, next: DomView): DomDelta {
  if (!prev) return { kind: 'full', reason: 'first' };
  if (prev.documentId !== next.documentId) return { kind: 'full', reason: 'new_document' };
  if (prev.url !== next.url) return { kind: 'full', reason: 'address' };
  if (prev.title !== next.title) return { kind: 'full', reason: 'title' };
  const added: string[] = [];
  const changed: string[] = [];
  for (const ref of next.refs) {
    const line = next.lines.get(ref)!;
    const before = prev.lines.get(ref);
    if (before === undefined) added.push(line);
    else if (before !== line) changed.push(line);
  }
  const removed = prev.refs.filter((r) => !next.lines.has(r));
  const extraSame = same(prev.extra, next.extra);
  if (!added.length && !changed.length && !removed.length && extraSame) return { kind: 'unchanged' };
  const total = Math.max(prev.refs.length, next.refs.length, 1);
  if ((added.length + changed.length + removed.length) / total > MAX_CHANGED_SHARE) return { kind: 'full', reason: 'large_change' };
  const delta: DomDelta = { kind: 'delta', added, changed, removed, ...(!extraSame && { extra: next.extra }) };
  const deltaChars = [...added, ...changed, ...removed, ...(extraSame ? [] : next.extra)].reduce((n, s) => n + s.length + 1, 0);
  const fullChars = [...next.lines.values(), ...next.extra].reduce((n, s) => n + s.length + 1, 0);
  return deltaChars < fullChars ? delta : { kind: 'full', reason: 'not_shorter' };
}

/** The page lines of an `unchanged` or `delta` message (inside the untrusted block, sanitised by the caller). */
export function renderDelta(view: DomView, d: Exclude<DomDelta, { kind: 'full' }>): string[] {
  const head = [`URL: ${view.url}`, `Title: ${view.title}`];
  if (d.kind === 'unchanged') return [...head, '(Unchanged since your last decision: same elements, refs and values as listed before.)'];
  return [
    ...head,
    '(Changes since your last decision; every other element is as listed before.)',
    ...(d.added.length ? ['New elements:', ...d.added] : []),
    ...(d.changed.length ? ['Changed elements (now):', ...d.changed] : []),
    ...(d.removed.length ? [`No longer listed (gone, or not relevant to this step; do not use these refs): ${d.removed.join(', ')}`] : []),
    ...(d.extra ? ['Now:', ...d.extra] : []),
  ];
}
