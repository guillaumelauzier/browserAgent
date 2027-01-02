import type { InspectPageAction, ListTabsAction } from '../shared/types/actions';
import type { PageInspection, TabInfo } from '../shared/types/results';
import type { PagePart, Plan, TaskEvidence, TaskRecord, TaskReport, TaskScope, TaskSpec } from './types';
import { formatFastPathAnswer } from './readOnly';
import { hostOf } from './scope';

/**
 * Page-read tasks (#144): the current tab is read directly and the answer is
 * built from what was read. The model never chooses actions for them, so it
 * cannot click, navigate, explore or ask about page elements.
 */

/** Parts that the browser's own tab record answers, with no access to the page. */
const TAB_PARTS: readonly PagePart[] = ['title', 'url'];

/** Whether the request is answered from the tab record alone (title, address). */
export function tabInfoOnly(scope: TaskScope): boolean {
  const parts = pageParts(scope);
  return scope.answer === 'format' && !!parts.length && parts.every((p) => TAB_PARTS.includes(p));
}

/** The parts about the current page (all but the tab list). */
export const pageParts = (scope: TaskScope): PagePart[] => (scope.parts ?? []).filter((p) => p !== 'tabs');
/** Whether the tab list is asked for. */
export const wantsTabs = (scope: TaskScope): boolean => !!scope.parts?.includes('tabs');
/** Whether the request needs a read of the page (or the tab record): not a tab list alone. */
export const readsPage = (scope: TaskScope): boolean => !wantsTabs(scope) || pageParts(scope).length > 0 || scope.answer === 'model';

/** Visible text extraction (#144): the whole rendered text up to this size, no model involved. */
export const VISIBLE_TEXT_CHARS = 50_000;

/** The single read of a page-read task. */
export function pageReadAction(scope: TaskScope): InspectPageAction {
  if (tabInfoOnly(scope)) return { type: 'inspectPage', include: [] };
  const named = pageParts(scope).filter((p): p is Exclude<PagePart, 'title' | 'url' | 'tabs'> => !TAB_PARTS.includes(p));
  if (scope.answer === 'format') {
    return { type: 'inspectPage', include: named, ...(named.includes('links') && { maxLinks: 100 }), ...(named.includes('text') && { maxTextLength: VISIBLE_TEXT_CHARS }) };
  }
  // A question or summary about "this page": its main content, not the navigation around it; links only when asked.
  const include: InspectPageAction['include'] = ['meta', 'headings', 'text', ...(named.includes('links') ? (['links'] as const) : [])];
  return { type: 'inspectPage', include, maxTextLength: 6_000, ...(named.includes('links') && { maxLinks: 60 }), mainOnly: !named.includes('links') };
}

const PART_LABEL: Record<PagePart, string> = { title: 'title', url: 'address', headings: 'headings', links: 'links', meta: 'metadata', text: 'visible text', tabs: 'open tabs' };

export function describeRead(scope: TaskScope): string {
  if (tabInfoOnly(scope)) return `Read the ${pageParts(scope).map((p) => PART_LABEL[p]).join(' and ')} of the current tab from the browser (read-only)`;
  if (scope.answer === 'format') return `Read the ${pageParts(scope).map((p) => PART_LABEL[p]).join(', ')} of the current page (read-only)`;
  return 'Read the current page (main content) and answer from it (read-only)';
}

export function pageReadSpec(instruction: string): TaskSpec {
  return {
    goal: instruction.trim(),
    inputs: {},
    constraints: ['Read-only: only the current tab is read; nothing is clicked, typed, submitted or navigated.'],
    successCriteria: ['The requested information is reported from a read of the page the task started on.'],
    readOnly: true,
  };
}

const LIST_TABS: ListTabsAction = { type: 'listTabs' };

export function pageReadPlan(scope: TaskScope): Plan {
  const steps: Plan['steps'] = [];
  if (wantsTabs(scope)) steps.push({ id: `s${steps.length + 1}`, kind: 'subgoal', description: 'List the tabs this task may use, from the browser (read-only)', idempotent: true, direct: LIST_TABS });
  if (readsPage(scope)) steps.push({ id: `s${steps.length + 1}`, kind: 'subgoal', description: describeRead(scope), idempotent: true, direct: pageReadAction(scope) });
  return { steps, revision: 1 };
}

/** The parts a read covers: the tab record gives title and address; an inspection also what it included. */
export function partsCovered(evidence: readonly TaskEvidence[]): Set<PagePart> {
  const out = new Set<PagePart>();
  for (const e of evidence) if (e.sameDocument) for (const p of e.parts) out.add(p);
  return out;
}

/** The open tabs, as the browser reports them (#144): title, address (credentials and tokens removed), and the active one. */
/** The answer of a page read that names its parts, formatted from the read (no model). */
export function formatPageRead(scope: TaskScope, p: PageInspection | undefined, tabs?: TabInfo[], scopedTabs?: string): string {
  // A scoped tab list (tabScope.ts) is formatted from the filtered tabs only, with the IDs the owner asked for.
  const tabList = wantsTabs(scope) ? (scope.tabFilter && scopedTabs !== undefined ? scopedTabs : formatFastPathAnswer('tabs', tabs)) : '';
  if (!p) return tabList;
  const parts = pageParts(scope);
  const lines: string[] = [];
  if (parts.includes('title')) lines.push(`Title: ${p.title || '(the page has no title)'}`);
  if (parts.includes('url')) lines.push(`Address: ${p.url}`);
  const sections = (['headings', 'links', 'meta', 'text'] as const).filter((k) => parts.includes(k));
  if (!lines.length && sections.length) lines.push(`Page: ${p.title || '(untitled)'}`);
  const body = sections.map((k) => formatFastPathAnswer(k, p).split('\n').slice(2).join('\n').trim()).filter(Boolean);
  return [lines.join('\n'), ...body, tabList].filter(Boolean).join('\n\n');
}

/** Element references and agent-internal wording never reach the user (#144). */
const REF = /\b(?:ref\s*=\s*)?(?:f\d+:)?e\d+\b/gi;
const URL_RE = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;
export function userFacingText(text: string): string {
  return text
    .replace(/\s*Take a new snapshot\.?/gi, '')
    .replace(REF, 'an element')
    .replace(/\(\s*"?an element"?\s*\)/g, '')
    .replace(URL_RE, (u) => hostOf(u))
    .replace(/\b(call|use)\s+(ask_user|give_up|step_done|inspect_page|extract_text|delegate_task)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Whether a text mentions an element reference (a question the user could not answer). */
export const mentionsRef = (text: string): boolean => /\b(?:f\d+:)?e\d+\b|\bref(erence)?s?\b|\belement id\b/i.test(text);

/**
 * Whether the words ask to check something ("Verify that…", "Confirm…", "Make sure…"). Such a request routed to a
 * generic page read (its predicate not understood) is reported as not evaluated, never as met.
 */
export function looksLikeAssertion(instruction: string): boolean {
  return /^(?:please\s+)?(?:(?:verify|confirm|assert|validate|check|ensure)\s+(?:that\s+)?|make\s+sure\s+(?:that\s+)?)/i.test(instruction.trim());
}

/**
 * The final report, computed from the task's records (#144): what was executed
 * and verified, whether everything stayed in scope, and whether the requested
 * result is backed by evidence. The model's own words are never the source.
 */
export function computeReport(task: TaskRecord, now: number): TaskReport {
  const refused = task.log.filter((e) => e.kind === 'result' && e.text.startsWith('REFUSED')).length;
  const blocked = (task.safety ?? []).filter((s) => s.kind !== 'document_changed');
  const changed = (task.safety ?? []).some((s) => s.kind === 'document_changed');
  const scope = task.scope;
  let objective: TaskReport['objective'];
  if (scope?.mode === 'page_read') {
    const covered = partsCovered(task.evidence ?? []);
    const want = scope.answer === 'format' ? scope.parts ?? [] : wantsTabs(scope) ? (['tabs'] as PagePart[]) : [];
    const missing = want.filter((p) => !covered.has(p));
    const read = (task.evidence ?? []).some((e) => e.sameDocument);
    const q = task.domQuery;
    const inv = task.tabInventory;
    if (!read || missing.length) objective = { status: 'not_met', detail: !read ? 'The page was not read.' : `Not read: ${missing.map((p) => PART_LABEL[p]).join(', ')}.` };
    // A scoped tab list: reading the tabs is not enough; the owner's filter must have been applied to them.
    else if (scope.tabFilter && !inv) objective = { status: 'not_met', detail: 'The tab filter in the request was not applied.' };
    // Fixed sentences and counts only (diagnostics export): the filter can name a private project (#44); the answer has it.
    else if (scope.tabFilter && inv?.status !== 'listed') objective = { status: 'not_met', detail: 'The tab filter in the request could not be applied, so no tab was listed (the answer says why).' };
    else if (scope.tabFilter && scope.answer === 'format' && !pageParts(scope).length)
      objective = { status: 'met', detail: `Filtered in code from the tabs this task may use: ${inv!.listed} tab(s) listed, ${inv!.excluded} left out (not shown).` };
    else if (scope.query === 'dom') {
      // #238: the outcome of the evaluation itself; a failed assertion completes the task but is never "met".
      const how = 'evaluated in code on one read of the page the task started on (no model)';
      if (!q) objective = { status: 'not_met', detail: 'The query was not evaluated.' };
      // Fixed sentences and counts only (diagnostics): the query and the matches are in the answer and `task.domQuery`.
      else if (q.outcome === 'failed') objective = { status: 'assertion_failed', detail: `The assertion does not hold: ${how}; ${q.total} visible match(es). The task completed; the assertion failed.` };
      else if (q.outcome === 'inconclusive') objective = { status: 'unverified', detail: `Not certain: ${how}, but the page does not settle it (an ambiguous target, a read cut short or no readable state).` };
      else objective = { status: 'met', detail: `${q.outcome === 'passed' ? 'The assertion holds' : 'Answered'}: ${how}; ${q.total} visible match(es).` };
    } else if (scope.answer === 'format' && looksLikeAssertion(task.instruction)) {
      // A predicate the code did not evaluate: the read succeeded, the check was not made. Never "met".
      objective = { status: 'unverified', detail: 'The page was read, but the requested check was not evaluated by code: it is not verified.' };
    } else if (scope.answer === 'format') objective = { status: 'met', detail: `Read from the ${tabInfoOnly(scope) ? "browser's tab record" : 'page'} the task started on.` };
    else if (task.complexity?.routeKind === 'find_text' && task.complexity.native?.outcome === 'executed') objective = { status: 'met', detail: 'The visible text read from the page the task started on was searched for the quoted text in code (no model).' };
    else objective = { status: 'unverified', detail: 'The page was read (verified); the answer was written by the model from that read.' };
  } else if (task.plan?.steps[0]?.kind === 'subgoal' && task.plan.steps[0].control) {
    const done = task.completed.includes(task.plan.steps[0].id) && task.status !== 'failed' && task.status !== 'stopped';
    objective = done
      ? { status: 'met', detail: 'The count or branch condition was evaluated on the page and the authorized outcome was verified.' }
      : { status: 'not_met', detail: 'The deterministic control-flow step did not finish.' };
  } else if (task.summarySource === 'already_done' && task.stats.actions === 0) {
    // #239: the one native type step found its field already holding exactly the requested text on the page.
    objective = { status: 'met', detail: 'The field already held exactly the requested text when read on the page; nothing was typed. Checked in code (no model).' };
  } else if (task.postconditions?.some((x) => x.status !== 'met')) {
    // The owner's own checks: one contradicted by the page fails the objective; one code could not settle leaves it
    // unverified, with what was expected and what was seen. Never "met".
    const failed = task.postconditions.filter((x) => x.status === 'not_met');
    const open = task.postconditions.filter((x) => x.status === 'unknown' || x.status === 'unsupported');
    objective = failed.length
      ? { status: 'assertion_failed', detail: `The page contradicts what was asked: ${failed.map((x) => `${x.clause}: ${x.detail}`).join('; ')}.` }
      : { status: 'unverified', detail: `Not verified by code: ${open.map((x) => `${x.clause} (${x.detail})`).join('; ')}.` };
  } else {
    objective = {
      status: 'unverified',
      detail:
        task.summarySource === 'log'
          ? 'Summary written from the verified action log (no model); every action was verified, but code does not judge the whole goal.'
          : task.summarySource === 'deterministic'
            ? 'Summary written by code from the step results checked on the page (no model); code does not judge the whole goal.'
            : `Reported by the model; the action results above are what was verified.${task.unconfirmed?.length ? ` ${task.unconfirmed.length} point(s) could not be confirmed on the page: the summary names them.` : ''}`,
    };
  }
  const identity: TaskReport['identity'] = changed ? 'changed' : (task.evidence ?? []).length ? 'same_document' : 'not_checked';
  return {
    objective,
    actions: { executed: task.stats.actions, verified: task.stats.verified, failed: task.stats.failed, refused },
    authorization: blocked.length
      ? { status: 'violation', scope: scope?.mode ?? 'unknown', detail: blocked.map((b) => b.detail).join(' ') }
      : { status: 'within_scope', scope: scope?.mode ?? 'unknown', detail: scope?.mode === 'page_read' ? 'Only the starting tab was read; nothing was changed or navigated.' : scope?.mode === 'read' ? 'Only read-only actions were executed.' : 'Actions stayed within the approvals and the security policy.' },
    identity,
    modelCalls: task.stats.modelCalls,
    durationMs: Math.max(0, (task.activeMs ?? 0) || now - task.createdAt),
  };
}
