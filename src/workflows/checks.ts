/**
 * Typed step checks (PERF-12): preconditions and postconditions of workflow action steps, evaluated on a fresh
 * DOM snapshot and the tab record. Deterministic: no model, no screenshot. An independent oracle for the step:
 * what the controller reported is not used here, only what the page shows now.
 *
 * Elements are matched by description (role and accessible name, or text, label, placeholder), never by a snapshot
 * ref, and only visible elements count. A state check needs exactly one match (strictness, as in Playwright's
 * locators): two matches are a failure, never "the first one".
 */
import type { ElementTarget } from '../shared/types/actions';
import type { PageSnapshot, ResolvedElement } from '../shared/types/results';
import { sameDestination } from '../agent/orchestrator/planAdvance';
import type { StepCheck } from './types';

export interface PageView {
  url?: string;
  title?: string;
  snapshot?: PageSnapshot;
}

export type CheckOutcome = { ok: true } | { ok: false; failed: string; unknown?: true };

const norm = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Whether a visible element fits the description. Role is compared exactly; texts after whitespace and case folding. */
export function matchesTarget(el: ResolvedElement, t: ElementTarget): boolean {
  if (!el.visible) return false;
  if (t.role && norm(el.role) !== norm(t.role)) return false;
  if (t.name !== undefined && norm(el.name) !== norm(t.name)) return false;
  if (t.text !== undefined && norm(el.text ?? el.name) !== norm(t.text)) return false;
  if (t.label !== undefined && norm(el.name) !== norm(t.label)) return false;
  if (t.placeholder !== undefined && norm(el.placeholder) !== norm(t.placeholder)) return false;
  // A CSS selector cannot be checked against a snapshot: such a target never matches here.
  if (t.selector !== undefined) return false;
  return t.role !== undefined || t.name !== undefined || t.text !== undefined || t.label !== undefined || t.placeholder !== undefined;
}

export function matching(snapshot: PageSnapshot | undefined, t: ElementTarget): ResolvedElement[] {
  return snapshot ? snapshot.elements.filter((e) => matchesTarget(e, t)) : [];
}

/** Whether the checks need the page's elements (otherwise the tab record is enough). */
export function needsSnapshot(checks: readonly StepCheck[]): boolean {
  return checks.some((c) => c.kind === 'element' || c.kind === 'title');
}

/** Element checks that compare with the count just before the action. */
export function baselineTargets(checks: readonly StepCheck[] | undefined): ElementTarget[] {
  return (checks ?? []).flatMap((c) => (c.kind === 'element' && c.added !== undefined ? [c.target] : []));
}

export function describeTarget(t: ElementTarget): string {
  const what = t.name ?? t.text ?? t.label ?? t.placeholder ?? t.selector ?? '';
  return [t.role, what && `"${what}"`].filter(Boolean).join(' ') || 'the element';
}

export function describeCheck(c: StepCheck): string {
  switch (c.kind) {
    case 'url':
      return c.equals !== undefined ? `the tab is at ${c.equals}` : `the tab is on ${c.host}`;
    case 'title':
      return `the page title contains "${c.contains}"`;
    case 'element': {
      const t = describeTarget(c.target);
      if (c.absent) return `no visible ${t}`;
      if (c.count !== undefined) return `${c.count} visible ${t}`;
      if (c.added !== undefined) return `${c.added} new visible ${t}`;
      const states = [c.value !== undefined && `value "${c.value}"`, c.checked !== undefined && (c.checked ? 'checked' : 'not checked'), c.expanded !== undefined && (c.expanded ? 'expanded' : 'collapsed'), c.disabled !== undefined && (c.disabled ? 'disabled' : 'enabled')].filter(Boolean);
      return states.length ? `${t} is ${states.join(', ')}` : `one visible ${t}`;
    }
  }
}

function sameDestinationText(url: string | undefined, target: string): boolean {
  try {
    return sameDestination(url, new URL(target));
  } catch {
    return false;
  }
}

function hostOf(url: string | undefined): string | undefined {
  try {
    return url ? new URL(url).hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Evaluates checks whose templates are already rendered. `before` holds, for `added` checks, the number of matches
 * just before the action, keyed by `JSON.stringify(target)`. Returns the first failure, described for the owner
 * (what was expected and what the page shows); no page text beyond the element's own name and value.
 */
export function evaluateChecks(checks: readonly StepCheck[], page: PageView, before: ReadonlyMap<string, number> = new Map()): CheckOutcome {
  for (const c of checks) {
    const fail = (seen: string, unknown = false): CheckOutcome => ({
      ok: false, failed: `expected ${describeCheck(c)}, but ${seen}`, ...(unknown && { unknown: true }),
    });
    switch (c.kind) {
      case 'url': {
        if (c.equals !== undefined && !sameDestinationText(page.url, c.equals)) return fail(`the tab is at ${page.url ?? 'an unknown address'}`);
        if (c.host !== undefined && hostOf(page.url) !== c.host.toLowerCase()) return fail(`the tab is on ${hostOf(page.url) ?? 'an unknown host'}`);
        break;
      }
      case 'title': {
        const title = page.snapshot?.title ?? page.title;
        if (!norm(title).includes(norm(c.contains))) return fail(`the title is "${title ?? ''}"`);
        break;
      }
      case 'element': {
        if (!page.snapshot) return fail('the page could not be read', true);
        const found = matching(page.snapshot, c.target);
        if (c.absent) {
          if (found.length) return fail(`${found.length} are visible`);
        }
        // A partial reading cannot establish a count, absence or a unique state target.
        if (page.snapshot.truncated) return fail('the page has more elements than one snapshot lists, so they could not be counted', true);
        if (c.absent) break;
        if (c.count !== undefined) {
          if (found.length !== c.count) return fail(`${found.length} are visible`);
          break;
        }
        if (c.added !== undefined) {
          const was = before.get(JSON.stringify(c.target));
          if (was === undefined) return fail('there was no count from before the action', true);
          if (found.length - was !== c.added) return fail(`${found.length - was} appeared (before ${was}, after ${found.length})`);
          break;
        }
        if (found.length !== 1) return fail(found.length ? `${found.length} match (ambiguous)` : 'none is visible', found.length > 1);
        const el = found[0]!;
        // A password, code or payment field's value is never written to the run log.
        if (c.value !== undefined) {
          if (el.value === undefined || el.valueTruncated) return fail('its complete value is not known', true);
          if (el.value.trim() !== c.value.trim()) return fail(el.sensitiveField ? 'its value is different' : `its value is "${el.value}"`);
        }
        if (c.checked !== undefined && el.checked !== c.checked) return fail(el.checked === undefined ? 'it has no checked state' : `it is ${el.checked ? 'checked' : 'not checked'}`, el.checked === undefined);
        if (c.disabled !== undefined && el.disabled !== c.disabled) return fail(el.disabled === undefined ? 'its disabled state is not known' : `it is ${el.disabled ? 'disabled' : 'enabled'}`, el.disabled === undefined);
        if (c.expanded !== undefined && el.expanded !== c.expanded) return fail(el.expanded === undefined ? 'it has no expanded state' : `it is ${el.expanded ? 'expanded' : 'collapsed'}`, el.expanded === undefined);
        break;
      }
    }
  }
  return { ok: true };
}
