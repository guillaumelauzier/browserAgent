/**
 * Journey checks on one reading of the page. Element, title and url checks are the workflow engine's own; this adds
 * visible text, drawing areas and a third answer: `unknown`, when the reading cannot settle the check. Unknown is never a pass, and
 * never blamed on the site.
 */
import { scrubSecrets } from '../../security/credentials';
import type { ElementTarget } from '../../shared/types/actions';
import { baselineTargets, describeCheck, describeTarget, evaluateChecks, matching, type PageView } from '../../workflows/checks';
import type { CanvasReading, CanvasSeen } from './canvas';
import { asStepChecks, isCanvasCheck, isTextCheck } from './schema';
import type { CanvasCheck, JourneyCheck, NeverCheck } from './types';

export interface JourneyView extends PageView {
  /** Visible text of the top page. */
  text?: string;
  textTruncated?: boolean;
  canvas?: CanvasReading;
}

export type Verdict = { state: 'met' } | { state: 'unmet' | 'unknown'; expected: string; actual: string };

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Report text: addresses without query or fragment, no token-shaped strings, bounded. */
export function clean(text: string): string {
  const noQuery = text.replace(/\bhttps?:\/\/[^\s"'<>`]+/gi, (u) => u.replace(/[?#].*$/, '').replace(/^(https?:\/\/)[^/@]*@/i, '$1'));
  const out = scrubSecrets(noQuery);
  return out.length > 300 ? `${out.slice(0, 299)}…` : out;
}

export function describeJourneyCheck(c: JourneyCheck): string {
  if (isCanvasCheck(c)) return clean(`the canvas${c.name ? ` "${c.name}"` : ''} ${c.blank ? 'is blank' : 'shows a drawing'}`);
  if (!isTextCheck(c)) return clean(describeCheck(c));
  return clean(c.absent ? `the page does not show "${c.contains}"` : c.count !== undefined ? `the page shows "${c.contains}" ${c.count} time(s)` : `the page shows "${c.contains}"`);
}

export function describeNever(c: NeverCheck): string {
  return clean(c.kind === 'text' ? `the text "${c.contains}" is shown` : `${describeTarget(c.target)} is shown`);
}

export const needsText = (checks: readonly JourneyCheck[]): boolean => checks.some(isTextCheck);
export const needsCanvas = (checks: readonly JourneyCheck[]): boolean => checks.some(isCanvasCheck);

function occurrences(text: string, wanted: string): number {
  const w = norm(wanted);
  return w ? norm(text).split(w).length - 1 : 0;
}

/**
 * How often a text shows that must not. "NaN" inside "retournant" is another word: a match that begins in the middle of
 * a word and is written in other capitals does not count. "totalNaN", "12NaN" and "loadError" do.
 */
function forbidden(text: string, wanted: string): number {
  const w = wanted.replace(/\s+/g, ' ').trim();
  if (!w) return 0;
  const t = text.replace(/\s+/g, ' ');
  const inside = (m: RegExpMatchArray): boolean => {
    const before = t.slice(Math.max(0, m.index! - 2), m.index);
    return /\p{L}$/u.test(before) && /^\p{L}/u.test(m[0]) && !(/\p{Ll}$/u.test(before) && /^\p{Lu}/u.test(m[0]));
  };
  return [...t.matchAll(new RegExp(w.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'giu'))].filter((m) => m[0] === w || !inside(m)).length;
}

const SHOWS: Record<CanvasSeen['pixels'], string> = {
  drawn: 'it shows more than one colour',
  uniform: 'it is blank: every pixel has the same colour',
  empty: 'it is blank: it has no width or height',
  unreadable: 'its pixels cannot be read, because it is too large or holds content from another site',
};

function drawing(c: CanvasCheck, seen: CanvasReading | undefined): Verdict {
  const expected = describeJourneyCheck(c);
  const unknown = (actual: string): Verdict => ({ state: 'unknown', expected, actual });
  if (!seen) return unknown('the canvas could not be read');
  if (seen.hidden) return unknown('the page was in the background, where pages stop drawing');
  const { name } = c;
  const those = name === undefined ? seen.canvases : seen.canvases.filter((x) => norm(x.name) === norm(name));
  if (those.length > 1 || (seen.more && name === undefined)) return unknown(`${those.length} such canvases are visible, so it is not clear which one is meant`);
  const it = those[0];
  if (!it) return seen.frames || seen.more ? unknown('it was not found, and not every part of the page can be read') : { state: 'unmet', expected, actual: 'no such canvas is visible' };
  if (it.pixels === 'unreadable') return unknown(SHOWS.unreadable);
  if (it.pixels === 'uniform' && c.context === 'webgl') return unknown('it reads as one colour, which is common for a WebGL canvas that shows something; a person has to look');
  return (it.pixels === 'drawn') === !c.blank ? { state: 'met' } : { state: 'unmet', expected, actual: SHOWS[it.pixels] };
}

function one(c: JourneyCheck, view: JourneyView, before: ReadonlyMap<string, number>): Verdict {
  if (isCanvasCheck(c)) return drawing(c, view.canvas);
  const expected = describeJourneyCheck(c);
  if (isTextCheck(c)) {
    if (view.text === undefined) return { state: 'unknown', expected, actual: 'the page text could not be read' };
    const n = c.absent ? forbidden(view.text, c.contains) : occurrences(view.text, c.contains);
    const cut = view.textTruncated === true;
    if (c.absent) return n ? { state: 'unmet', expected, actual: `it is shown ${n} time(s)` } : cut ? { state: 'unknown', expected, actual: 'the page has more text than one reading covers' } : { state: 'met' };
    if (c.count !== undefined) {
      if (n === c.count && !cut) return { state: 'met' };
      return { state: cut && n <= c.count ? 'unknown' : 'unmet', expected, actual: cut ? `at least ${n} are shown; the page has more text than one reading covers` : `it is shown ${n} time(s)` };
    }
    return n ? { state: 'met' } : { state: cut ? 'unknown' : 'unmet', expected, actual: cut ? 'it is not in the part of the page that was read' : 'it is not on the page' };
  }
  const r = evaluateChecks([c], view, before);
  if (r.ok) return { state: 'met' };
  const actual = clean(r.failed.replace(`expected ${describeCheck(c)}, but `, ''));
  let unknown = false;
  if (c.kind === 'url') unknown = view.url === undefined;
  else if (c.kind === 'title') unknown = view.snapshot === undefined && view.title === undefined;
  else if (!view.snapshot || (c.added !== undefined && !before.has(JSON.stringify(c.target)))) unknown = true;
  // Elements left out of the snapshot: none found, or not countable, proves nothing. Seeing one that must be absent does.
  else if (c.disabled !== undefined && matching(view.snapshot, c.target).length === 1 && matching(view.snapshot, c.target)[0]?.disabled === undefined) unknown = true;
  else if (view.snapshot.truncated) unknown = c.absent ? matching(view.snapshot, c.target).length === 0 : c.count !== undefined || c.added !== undefined || matching(view.snapshot, c.target).length === 0;
  return { state: unknown ? 'unknown' : 'unmet', expected, actual };
}

/** The first check that is contradicted; otherwise the first that could not be settled; otherwise met. */
export function evaluate(checks: readonly JourneyCheck[], view: JourneyView, before: ReadonlyMap<string, number> = new Map()): Verdict {
  let unknown: Verdict | undefined;
  for (const c of checks) {
    const v = one(c, view, before);
    if (v.state === 'unmet') return v;
    if (v.state === 'unknown') unknown ??= v;
  }
  return unknown ?? { state: 'met' };
}

/** Controls that should be there and are not. */
export function missingTargets(checks: readonly JourneyCheck[], view: JourneyView): ElementTarget[] {
  return checks.flatMap((c) => (c.kind === 'element' && !c.absent && c.added === undefined && c.count !== 0 && view.snapshot && !matching(view.snapshot, c.target).length ? [c.target] : []));
}

/** The first thing that must never show and does. */
export function firstNever(never: readonly NeverCheck[], view: JourneyView): NeverCheck | undefined {
  return never.find((c) => (c.kind === 'text' ? view.text !== undefined && forbidden(view.text, c.contains) > 0 : matching(view.snapshot, c.target).length > 0));
}

/** Matches just before an action, for `added` checks. Nothing is counted on a reading that left elements out. */
export function countBefore(checks: readonly JourneyCheck[], view: JourneyView): Map<string, number> {
  const targets: ElementTarget[] = view.snapshot && !view.snapshot.truncated ? baselineTargets(asStepChecks(checks)) : [];
  return new Map(targets.map((t) => [JSON.stringify(t), matching(view.snapshot, t).length]));
}
