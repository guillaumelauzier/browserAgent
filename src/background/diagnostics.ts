/**
 * Browser self-test and diagnostics export (#144).
 *
 * The self-test answers "can this build read the page in front of me?" with
 * an ordered list of checks, each with a code and a short detail. It only
 * reads: tab records, permissions, a content-script ping, a page inspection
 * and a snapshot. It never navigates, clicks or types, and it always names the
 * tab it was given (never the agent's working tab).
 *
 * The export is an allow-list: build, settings switches, provider kind and
 * status, and for recent tasks their status, scope, counts, codes and report.
 * No instruction, goal, summary, log text, page title, URL path, variables or
 * element names. The result is also passed through redactValue as defense in
 * depth. Dependencies are injected; nothing here touches chrome.* directly.
 */
import type { ProviderStatusView } from '../agent/providers/ProviderHealth';
import type { TaskRecord } from '../agent/types';
import { checkPerfConsistency, summarizePerformance } from '../agent/perf/performanceSummary';
import type { BrowserAction } from '../shared/types/actions';
import type { ActionResult, PageInspection, PageSnapshot } from '../shared/types/results';
import type { Settings } from '../shared/types/settings';
import type { BuildInfo } from '../shared/buildInfo';
import { buildLabel } from '../shared/buildInfo';
import { decideScope } from '../agent/scope';
import { pageReadPlan } from '../agent/pageRead';
import { LIVE_TEST_READS } from '../agent/liveTests';
import { READ_ONLY_ACTION_TYPES } from '../agent/tools/browserTools';
import type { LogRecord } from '../shared/logging/logger';
import { originOnly, redactValue, withoutRefsAndPaths } from '../shared/privacy/redaction';
import { isRestrictedUrl, originPermissionPattern } from '../shared/util/url';
import type { ContentProbe } from '../browser/content-bridge/ContentBridge';
import { SELF_TEST_LABEL, type DiagnosticsFile, type SelfTestCheck, type SelfTestCheckId, type SelfTestResult } from '../shared/types/diagnostics';

export type { SelfTestCheck, SelfTestCheckId, SelfTestResult, DiagnosticsFile } from '../shared/types/diagnostics';
export { SELF_TEST_LABEL, SELF_TEST_ORDER } from '../shared/types/diagnostics';

/** The tab fields the self-test reads from the browser's tab record. */
export interface TabRecordView {
  id: number;
  url?: string;
  title?: string;
  status?: string;
}

export interface SelfTestDeps {
  build: BuildInfo;
  now?: () => number;
  /** chrome.tabs.get (undefined when the tab is gone). */
  getTab: (tabId: number) => Promise<TabRecordView | undefined>;
  /** chrome.permissions.contains for a match pattern. */
  hostAccess: (pattern: string) => Promise<boolean>;
  content: {
    ensureInjected: (tabId: number) => Promise<void>;
    probe: (tabId: number) => Promise<ContentProbe>;
  };
  /** Runs a read-only browser action (initiator: user). */
  executeAction: (action: BrowserAction) => Promise<ActionResult>;
  providerStatus: () => Promise<Pick<ProviderStatusView, 'configured' | 'kind' | 'status'>>;
}

export interface DiagnosticsDeps {
  build: BuildInfo;
  now?: () => number;
  getSettings: () => Promise<Settings>;
  providerStatus: () => Promise<ProviderStatusView>;
  listTasks: (limit: number) => Promise<TaskRecord[]>;
  recentLogs: () => readonly LogRecord[];
  userAgent?: string;
  lastSelfTest?: () => SelfTestResult | undefined;
  /** Research capacity (items 62, 63, 69): slot counts, permits, resource sample and wave timings; no IDs, names or links. */
  researchCapacity?: () => Promise<Record<string, unknown>>;
}

const errorParts = (e: unknown): { code: string; message: string } => {
  if (e && typeof e === 'object' && 'code' in e && typeof (e as { code: unknown }).code === 'string') {
    return { code: (e as { code: string }).code, message: String((e as { message?: unknown }).message ?? '') };
  }
  return { code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) };
};

const short = (s: string) => {
  const t = withoutRefsAndPaths(s).replace(/\s+/g, ' ').trim();
  return t.length > 200 ? `${t.slice(0, 199)}…` : t;
};

/** Runs the read-only checks in order; checks that depend on a failed one are listed as skipped. */
export async function runSelfTest(d: SelfTestDeps, opts: { tabId?: number } = {}): Promise<SelfTestResult> {
  const now = d.now ?? Date.now;
  const at = now();
  const checks: SelfTestCheck[] = [];
  const blocked = new Map<SelfTestCheckId, SelfTestCheckId>();
  const block = (ids: SelfTestCheckId[], because: SelfTestCheckId) => {
    for (const id of ids) if (!blocked.has(id)) blocked.set(id, because);
  };
  const run = async (id: SelfTestCheckId, fn: () => Promise<Omit<SelfTestCheck, 'id' | 'ms'>>): Promise<SelfTestCheck> => {
    const because = blocked.get(id);
    if (because) {
      const c: SelfTestCheck = { id, ok: false, skipped: true, code: 'SKIPPED', detail: `Not run: "${SELF_TEST_LABEL[because]}" failed.`, ms: 0 };
      checks.push(c);
      return c;
    }
    const t0 = now();
    let r: Omit<SelfTestCheck, 'id' | 'ms'>;
    try {
      r = await fn();
    } catch (e) {
      const { code, message } = errorParts(e);
      r = { ok: false, code, detail: short(message) || code };
    }
    const c: SelfTestCheck = { id, ...r, detail: short(r.detail), ms: Math.max(0, now() - t0) };
    checks.push(c);
    return c;
  };
  const tabChecks: SelfTestCheckId[] = ['restricted', 'host_permission', 'content_script', 'tab_info', 'title', 'inspect', 'visible_text', 'snapshot'];

  await run('build', async () => ({ ok: true, detail: `Background worker runs ${buildLabel(d.build)}` }));

  // The decision a task makes first (#144): each live-test read must be planned as a direct read, answered without the
  // model. A build that would send "Read the current webpage title only. Do not click or navigate." to the model fails here.
  await run('routing', async () => routingCheck());

  let tab: TabRecordView | undefined;
  const active = await run('active_tab', async () => {
    if (opts.tabId === undefined) return { ok: false, code: 'TAB_NOT_FOUND', detail: 'No active tab in this window.' };
    tab = await d.getTab(opts.tabId).catch(() => undefined);
    if (!tab) return { ok: false, code: 'TAB_NOT_FOUND', detail: `Tab ${opts.tabId} no longer exists.` };
    return { ok: true, detail: `Tab ${tab.id} on ${originOnly(tab.url)}` };
  });
  if (!active.ok) block(tabChecks, 'active_tab');
  const tabId = opts.tabId!;

  const restricted = await run('restricted', async () =>
    isRestrictedUrl(tab?.url)
      ? { ok: false, code: 'RESTRICTED_PAGE', detail: `${originOnly(tab?.url)} pages cannot be automated by extensions.` }
      : { ok: true, detail: 'An ordinary web page.' },
  );
  if (!restricted.ok && !restricted.skipped) block(['host_permission', 'content_script', 'title', 'inspect', 'visible_text', 'snapshot'], 'restricted');

  await run('host_permission', async () => {
    const pattern = tab?.url ? originPermissionPattern(tab.url) : null;
    if (!pattern) return { ok: false, code: 'PERMISSION_REQUIRED', detail: 'The page has no web origin.' };
    const granted = await d.hostAccess(pattern).catch(() => false);
    return granted
      ? { ok: true, detail: `Access to ${originOnly(tab?.url)} granted.` }
      : { ok: false, code: 'NO_HOST_PERMISSION', detail: `No lasting access to ${originOnly(tab?.url)}; access given by opening the panel (activeTab) may still allow reading. Use "Allow" in the access banner.` };
  });

  const content = await run('content_script', async () => {
    await d.content.ensureInjected(tabId);
    const p = await d.content.probe(tabId);
    if (p.state !== 'ok') return { ok: false, code: 'CONTENT_SCRIPT_UNAVAILABLE', detail: p.state === 'timeout' ? 'The content script did not answer in time (the page may be busy).' : 'The content script does not answer.' };
    if (p.build !== d.build.commit) {
      return { ok: false, code: 'BUILD_MISMATCH', detail: `The page runs content script build ${p.build ?? 'unknown'}, the worker is ${d.build.commit}: reload the extension, then the tab.` };
    }
    return { ok: true, detail: `Answers; build ${p.build} matches.` };
  });
  if (!content.ok && !content.skipped && content.code !== 'BUILD_MISMATCH') block(['title', 'inspect', 'visible_text', 'snapshot'], 'content_script');

  await run('tab_info', async () => {
    const t = await d.getTab(tabId);
    if (!t) return { ok: false, code: 'TAB_NOT_FOUND', detail: 'The tab closed.' };
    const titleLen = (t.title ?? '').length;
    const hasUrl = !!t.url;
    return { ok: hasUrl, ...(!hasUrl && { code: 'PERMISSION_REQUIRED' }), detail: `Title ${titleLen ? `${titleLen} characters` : 'empty'}; address ${hasUrl ? 'readable' : 'not readable'}${t.status ? `; ${t.status}` : ''}.` };
  });

  // A title task answers from the browser's tab record; the page's own title must say the same (lengths only, no text).
  await run('title', async () => {
    const t = await d.getTab(tabId);
    if (!t) return { ok: false, code: 'TAB_NOT_FOUND', detail: 'The tab closed.' };
    const r = await d.executeAction({ type: 'inspectPage', include: [], tabId });
    if (!r.success) return failed(r);
    const page = ((r.result ?? {}) as Partial<PageInspection>).title ?? '';
    const browser = t.title ?? '';
    const same = page.replace(/\s+/g, ' ').trim() === browser.replace(/\s+/g, ' ').trim();
    // An untitled page shows its address as the tab title.
    const untitled = !page.trim() && !!browser && (browser === t.url || (t.url ?? '').includes(browser));
    if (same || untitled) return { ok: true, detail: page ? `Both report the same ${page.length}-character title.` : 'The page has no title; the browser shows its address.' };
    return { ok: false, code: 'TITLE_MISMATCH', detail: `The browser reports a ${browser.length}-character title, the page a ${page.length}-character one (the page may still be changing its title).` };
  });

  await run('inspect', async () => {
    const r = await d.executeAction({ type: 'inspectPage', include: ['meta', 'headings', 'links'], maxLinks: 20, maxTextLength: 0, tabId });
    if (!r.success) return failed(r);
    const p = (r.result ?? {}) as Partial<PageInspection>;
    return { ok: true, detail: `${p.headings?.length ?? 0} heading(s), ${p.links?.length ?? 0} link(s)${p.linksOmitted ? ` (+${p.linksOmitted} omitted)` : ''}; title ${p.title ? 'present' : 'empty'}.` };
  });

  // The same reads a page-read task makes, with no model (#144): visible text and the tab list.
  await run('visible_text', async () => {
    const r = await d.executeAction({ type: 'inspectPage', include: ['text'], maxTextLength: 50_000, tabId });
    if (!r.success) return failed(r);
    const p = (r.result ?? {}) as Partial<PageInspection>;
    const n = (p.text ?? '').length;
    return { ok: true, detail: `${n.toLocaleString('en')} characters of visible text${p.textTruncated ? ' (truncated at 50,000)' : ''}.` };
  });

  await run('tab_list', async () => {
    const r = await d.executeAction({ type: 'listTabs' });
    if (!r.success) return failed(r);
    const tabs = Array.isArray(r.result) ? r.result : [];
    return { ok: tabs.length > 0, ...(!tabs.length && { code: 'NO_TABS' }), detail: `${tabs.length} tab(s) listed.` };
  });

  await run('snapshot', async () => {
    const r = await d.executeAction({ type: 'snapshot', maxElements: 50, tabId });
    if (!r.success) return failed(r);
    const s = (r.result ?? {}) as Partial<PageSnapshot>;
    return { ok: true, detail: `${s.elements?.length ?? 0} interactive element(s)${s.truncated ? ` (+${s.truncated} more)` : ''}.` };
  });

  await run('provider', async () => {
    const s = await d.providerStatus();
    if (!s.configured) return { ok: false, code: 'PROVIDER_NOT_CONFIGURED', detail: 'No model provider configured.' };
    const ok = s.status === 'ready' || s.status === 'remote';
    return { ok, ...(!ok && { code: String(s.status).toUpperCase() }), detail: `${s.kind ?? 'unknown'}: ${s.status}` };
  });

  return { build: d.build, at, checks };
}

/** Every live-test read (01–07) planned as direct reads only, with no model call; failures name the tests, not their words. */
export function routingCheck(): Omit<SelfTestCheck, 'id' | 'ms'> {
  const tab = { id: 1, url: 'https://example.test/', title: 'Self-test' };
  const wrong: string[] = [];
  for (const t of LIVE_TEST_READS) {
    const scope = decideScope({ instruction: t.instruction, tab });
    const direct = scope.mode === 'page_read' && pageReadPlan(scope).steps.every((s) => s.kind === 'subgoal' && !!s.direct && READ_ONLY_ACTION_TYPES.has(s.direct.type));
    const parts = new Set(scope.parts ?? []);
    if (!direct || scope.answer !== 'format' || !t.parts.every((p) => parts.has(p))) wrong.push(`${t.id} (${scope.mode}${scope.answer ? `, ${scope.answer}` : ''})`);
  }
  return wrong.length
    ? { ok: false, code: 'ROUTED_TO_MODEL', detail: `Live test(s) ${wrong.join(', ')} would not run as a direct read: this build would call the model.` }
    : { ok: true, detail: `${LIVE_TEST_READS.length}/${LIVE_TEST_READS.length} live-test reads (01–07) run directly: 0 model calls, read-only actions only.` };
}

function failed(r: ActionResult): Omit<SelfTestCheck, 'id' | 'ms'> {
  const code = r.error?.code ?? 'INTERNAL';
  return { ok: false, code, detail: r.error?.message ?? code };
}

/* ---------------- Export ---------------- */

const ACTION_PREFIXES = [
  'Navigate to', 'Open tab', 'Click at', 'Click', 'Type', 'Press', 'Scroll to', 'Scroll', 'Select', 'Check', 'Uncheck',
  'Read text of', 'Read page text', 'Inspect page', 'Wait for', 'Capture screenshot', 'List tabs', 'Close tab', 'Switch tab',
  'Go back', 'Go forward', 'Reload page',
];

/**
 * The kind of action an 'action' log entry describes, from a fixed list of
 * the controller's summary prefixes ("Click", "Inspect page"); 'other' for
 * anything else. Never more of the text (it names elements and addresses).
 */
export function actionTypeOf(text: string): string {
  for (const p of ACTION_PREFIXES) if (text === p || text.startsWith(`${p} `) || text.startsWith(`${p}(`)) return p;
  return 'other';
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const PHASES: ReadonlySet<string> = new Set(['planning', 'inference', 'answer']);
const OUTCOMES: ReadonlySet<string> = new Set(['ok', 'retry', 'timeout', 'error', 'aborted', 'in_flight']);
const RETRY_KINDS: ReadonlySet<string> = new Set(['correction', 'reasoning_budget']);
/** The finish reasons providers normalise to (CompletionResponse.finishReason); anything else is left out. */
const FINISH_REASONS: ReadonlySet<string> = new Set(['stop', 'tool_calls', 'length', 'content_filter', 'unknown']);

/**
 * #245: the task's timing and request counts as the Performance section shows
 * them, with the codes of any broken invariant. Numbers and fixed codes only
 * (no label text, model name, purpose, URL or page content).
 */
function perfView(t: TaskRecord, now: number) {
  const s = summarizePerformance(t, now);
  const round = (o: object) => Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'number' && Number.isFinite(v)).map(([k, v]) => [k, Math.round((v as number) * 100) / 100]));
  return { timing: round(s.timing), attempts: round(s.attempts), retries: s.retries, timeouts: s.timeouts, violations: checkPerfConsistency(s).map((v) => v.code) };
}

function taskView(t: TaskRecord, now: number) {
  const out: Record<string, unknown> = {
    id: t.id,
    status: t.status,
    mode: t.mode,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    stats: { ...t.stats },
  };
  if (t.build) out.build = t.build;
  if (t.scope) {
    out.scope = {
      mode: t.scope.mode,
      reason: noQuotes(t.scope.reason),
      parts: [...(t.scope.parts ?? [])],
      ...(t.scope.answer && { needsModel: t.scope.answer === 'model' }),
      tabIdPresent: t.scope.tabId !== undefined,
      ...(t.scope.origin && { originHost: originOnly(t.scope.origin.url) }),
    };
  }
  if (t.complexity) out.complexity = { complexity: t.complexity.complexity, taskClass: t.complexity.taskClass, source: t.complexity.source, rationale: noQuotes(t.complexity.rationale), ...(t.complexity.routeKind && { routeKind: t.complexity.routeKind }), readOnly: t.complexity.readOnly };
  if (t.stage) out.stage = t.stage.kind;
  if (t.metrics) {
    const m = t.metrics;
    out.metrics = {
      model: { ...m.model },
      tools: { ...m.tools },
      idleDecisions: m.idleDecisions,
      ...(num(m.truncatedPrompts) !== undefined && { truncatedPrompts: m.truncatedPrompts }),
      ...(num(m.firstActionMs) !== undefined && { firstActionMs: m.firstActionMs }),
      recent: m.recent.map((r) => ({
        at: r.at,
        ms: r.ms,
        ...(num(r.call) !== undefined && { call: r.call }),
        ...(r.phase && PHASES.has(r.phase) && { phase: r.phase }),
        ...(r.outcome && OUTCOMES.has(r.outcome) && { outcome: r.outcome }),
        ...(r.retryOf && RETRY_KINDS.has(r.retryOf) && { retryOf: r.retryOf }),
        ...(num(r.resends) !== undefined && { resends: r.resends }),
        ...(r.promptTokens !== undefined && { promptTokens: r.promptTokens }), ...(r.completionTokens !== undefined && { completionTokens: r.completionTokens }), ...(r.finish && FINISH_REASONS.has(r.finish) && { finish: r.finish }), ...(r.error && { error: r.error }),
      })),
    };
    out.perf = perfView(t, now);
  }
  if (t.report) {
    const r = t.report;
    out.report = {
      objective: { status: r.objective.status, detail: withoutRefsAndPaths(r.objective.detail) },
      actions: { ...r.actions },
      authorization: { status: r.authorization.status, scope: r.authorization.scope, detail: withoutRefsAndPaths(r.authorization.detail) },
      identity: r.identity,
      modelCalls: r.modelCalls,
      durationMs: r.durationMs,
    };
  }
  if (t.safety?.length) out.safety = t.safety.map((s) => ({ at: s.at, kind: s.kind, detail: withoutRefsAndPaths(s.detail) }));
  if (t.evidence?.length) out.evidence = t.evidence.map((e) => ({ at: e.at, kind: e.kind, parts: [...e.parts], sameDocument: e.sameDocument }));
  if (t.plan) out.plan = { steps: t.plan.steps.length, revision: t.plan.revision, completed: t.completed.length };
  // #238: a DOM query's evidence as counts and timings only: element names, option text and input values are page
  // content and never leave in an export.
  // A scoped tab list: status and counts only (the filter names origins and projects from the owner's words).
  if (t.tabInventory) out.tabInventory = { status: t.tabInventory.status, listed: t.tabInventory.listed, excluded: t.tabInventory.excluded };
  if (t.domQuery) {
    const q = t.domQuery;
    out.domQuery = { kind: q.kind, outcome: q.outcome, total: q.total, hidden: q.hidden, matches: q.matches.length, ...(q.options && { options: q.options.length }), ...(q.optionsTruncated && { optionsTruncated: true }), ...(q.selectionKept && { selectionKept: true }), complete: q.complete, readMs: q.readMs, evalMs: q.evalMs, modelCalls: q.modelCalls };
  }
  out.log = t.log.map((e) => ({
    at: e.at,
    kind: e.kind,
    ...(e.stepKey && { stepKey: e.stepKey }),
    ...(e.kind === 'action' && { actionType: actionTypeOf(e.text) }),
    ...(e.outcome && { success: e.outcome.success, verification: e.outcome.verification, ...(e.outcome.errorCode && { errorCode: e.outcome.errorCode }) }),
  }));
  return out;
}

/** A reason may quote the user's words: quoted text is dropped from the export. */
const noQuotes = (s: string) => withoutRefsAndPaths(s.replace(/"[^"]*"|“[^”]*”|«[^»]*»/g, '"…"')).slice(0, 160);

const pad = (n: number) => String(n).padStart(2, '0');

/** Major version of the browser, from a user agent string ("Chrome/131"). */
export function userAgentMajor(ua: string | undefined): string | undefined {
  const m = ua ? /\b(Chrome|Chromium|Edg|Firefox)\/(\d+)/.exec(ua) : null;
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** The diagnostics export: allow-listed fields only, then redacted again. */
export async function buildDiagnostics(d: DiagnosticsDeps): Promise<DiagnosticsFile> {
  const now = (d.now ?? Date.now)();
  const [settings, provider, tasks, capacity] = await Promise.all([
    d.getSettings().catch(() => undefined),
    d.providerStatus().catch(() => undefined),
    d.listTasks(10).catch(() => [] as TaskRecord[]),
    d.researchCapacity?.().catch(() => undefined),
  ]);
  const ua = userAgentMajor(d.userAgent);
  const last = d.lastSelfTest?.();
  const data = {
    format: 'bia-diagnostics',
    version: 1,
    build: { ...d.build },
    exportedAt: new Date(now).toISOString(),
    ...(ua && { userAgentMajor: ua }),
    settings: settings ? { executionMode: settings.executionMode, delegationEnabled: settings.agent.delegation?.enabled === true, localOnly: provider?.localOnly === true } : null,
    provider: provider
      ? {
          kind: provider.kind ?? null,
          status: provider.status,
          model: provider.model ?? null,
          origin: provider.baseUrl ? originOnly(provider.baseUrl) : null,
          localOnly: provider.localOnly,
          ...(provider.runtimeContext !== undefined && { runtimeContext: provider.runtimeContext }),
          ...(provider.contextLength !== undefined && { contextLength: provider.contextLength }),
        }
      : null,
    ...(last && { lastSelfTest: { at: last.at, build: last.build.commit, checks: last.checks.map((c) => ({ id: c.id, ok: c.ok, ...(c.skipped && { skipped: true }), ...(c.code && { code: c.code }), detail: withoutRefsAndPaths(c.detail), ms: c.ms })) } }),
    tasks: tasks.slice(0, 10).map((t) => taskView(t, now)),
    ...(capacity && { researchCapacity: capacity }),
    recentLogs: d.recentLogs().slice(-100).map((r) => ({ level: r.level, scope: r.scope, msg: withoutRefsAndPaths(r.msg) })),
  };
  const safe = redactValue(data);
  const t = new Date(now);
  return { name: `bia-diagnostics-${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}.json`, json: `${JSON.stringify(safe, null, 2)}\n` };
}

/** Keeps the last self-test in memory for the export (never persisted). */
export class Diagnostics {
  private last?: SelfTestResult;

  constructor(private readonly d: SelfTestDeps & Omit<DiagnosticsDeps, 'lastSelfTest' | 'providerStatus'> & { providerStatus: () => Promise<ProviderStatusView> }) {}

  async selfTest(opts: { tabId?: number }): Promise<SelfTestResult> {
    this.last = await runSelfTest(this.d, opts);
    return this.last;
  }

  export(): Promise<DiagnosticsFile> {
    return buildDiagnostics({ ...this.d, lastSelfTest: () => this.last });
  }
}
