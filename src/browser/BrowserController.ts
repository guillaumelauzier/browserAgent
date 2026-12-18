import { actionTarget, isPageAction, type BrowserAction } from '../shared/types/actions';
import { AgentError, toActionError, type ActionResult, type ResolvedElement, type TabInfo, type Verification } from '../shared/types/results';
import type { ApprovalRequest, AuditEntry, Initiator, TimelineEntry, TimelinePhase } from '../shared/types/messages';
import type { Settings } from '../shared/types/settings';
import { TIMEOUTS } from '../shared/constants';
import { createLogger } from '../shared/logging/logger';
import { newId } from '../shared/util/id';
import { withTimeout } from '../shared/util/timeout';
import { hostnameOf, normalizeNavigableUrl, originOf } from '../shared/util/url';
import { classifyAction, type PolicyDecision } from '../security/policy/SecurityPolicy';
import type { RiskLevel } from '../security/policy/types';
import type { ApprovalManager } from '../security/approval/ApprovalManager';
import { staleReason, type ApprovedContext, type CurrentContext } from '../security/approval/revalidation';
import { redactAction, type AuditLog } from '../security/audit/AuditLog';
import { isChannelClosedError, type ContentPort } from './content-bridge/ContentBridge';
import type { NavigationPort } from './navigation/NavigationController';
import type { ScreenshotPort } from './screenshots/ScreenshotController';
import type { TabsPort } from './tabs/TabManager';
import { NOT_APPLICABLE, verifyNavigation } from './verification/BrowserActionVerifier';
import { describeTarget } from './dom/ElementLocator';

const log = createLogger('browser-controller');

export interface BrowserControllerDeps {
  tabs: TabsPort;
  navigation: NavigationPort;
  content: ContentPort;
  screenshots: ScreenshotPort;
  approvals: ApprovalManager;
  audit: AuditLog;
  getSettings: () => Promise<Settings>;
  /** Receives timeline events for the UI. */
  emit?: (entry: TimelineEntry) => void;
  now?: () => number;
}

export interface ExecuteOptions {
  initiator: Initiator;
}

/**
 * Facade over the browser layer. Every action goes through the same pipeline:
 * validate → resolve tab → policy → (resolve target → policy) → approval →
 * execute with timeout → verify → audit → timeline. It never throws; failures
 * are returned as structured ActionResults.
 */
export class BrowserController {
  private readonly now: () => number;

  constructor(private readonly deps: BrowserControllerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async executeAction(action: BrowserAction, opts: ExecuteOptions): Promise<ActionResult> {
    const executionId = newId('ex_');
    const started = this.now();
    const settings = await this.deps.getSettings();
    let risk: RiskLevel = 'low';
    let tab: TabInfo | undefined;
    let target: ResolvedElement | undefined;
    const summary = summarize(action);

    const finish = async (partial: Omit<ActionResult, 'action' | 'timestamp' | 'durationMs'>, outcome: AuditEntry['outcome']): Promise<ActionResult> => {
      const result: ActionResult = { ...partial, action, timestamp: started, durationMs: this.now() - started };
      if (target && !result.target) result.target = target;
      const phase: TimelinePhase = outcome === 'success' ? 'completed' : outcome === 'failure' ? 'failed' : 'blocked';
      this.timeline(executionId, phase, summaryWithTarget(summary, result.target), opts.initiator, risk, result);
      await this.auditSafe({
        timestamp: started,
        executionId,
        initiator: opts.initiator,
        actionType: action.type,
        action: redactAction(action),
        ...(originFor(action, tab) !== undefined && { origin: originFor(action, tab) }),
        risk,
        outcome,
        ...(result.success && { verification: result.verification.status }),
        ...(result.error && { errorCode: result.error.code }),
        ...(result.target && { targetSummary: `${result.target.role} "${result.target.name}"` }),
      });
      return result;
    };

    const fail = (err: unknown, outcome: AuditEntry['outcome'] = 'failure') =>
      finish({ success: false, error: toActionError(err), verification: NOT_APPLICABLE }, outcome);

    try {
      validate(action);
    } catch (err) {
      return fail(err);
    }

    this.timeline(executionId, 'started', summary, opts.initiator, risk);

    try {
      // 1. Resolve the tab the action applies to.
      if (action.type !== 'listTabs' && action.type !== 'openTab') {
        tab = await this.resolveTab(action);
      }

      // 2. Policy check without page access (domain, restricted pages, manual-only sites).
      const policyUrl = action.type === 'navigate' || action.type === 'openTab' ? normalizeNavigableUrl(action.url) ?? action.url : tab?.url;
      const ctx = { url: policyUrl, initiator: opts.initiator, mode: settings.executionMode, domainPolicy: settings.domainPolicy };
      let decision = classifyAction(action, ctx);
      risk = decision.level;
      if (decision.level === 'blocked') {
        return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
      }

      // 3. Resolve the element read-only so policy can judge the concrete control.
      const t = actionTarget(action);
      if (t && tab && isPageAction(action)) {
        target = await this.deps.content.request(tab.id, { type: 'resolve', target: t }, TIMEOUTS.action);
        decision = classifyAction(action, { ...ctx, target });
        risk = decision.level;
        if (decision.level === 'blocked') {
          return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
        }
      }

      // 4. Human approval when required, then revalidation: the approval only
      //    covers the page and element that were shown (see revalidation.ts).
      if (decision.requiresApproval) {
        const before: ApprovedContext = {
          ...(tab && { tab: { id: tab.id, url: tab.url } }),
          ...(target && { target }),
        };
        if (tab && target) {
          const info = await this.deps.content.request(tab.id, { type: 'pageInfo' }, TIMEOUTS.action).catch(() => undefined);
          if (info?.documentId) before.documentId = info.documentId;
        }
        const approved = await this.awaitApproval(executionId, action, decision, tab, target, opts.initiator, settings.approvalTimeoutMs);
        if (!approved.approved) {
          return await fail(new AgentError('APPROVAL_REJECTED', approved.reason === 'timeout' ? 'Approval timed out; the action was not performed.' : 'The action was rejected.', false), 'rejected');
        }
        const stale = staleReason(action, before, await this.currentContext(before));
        if (stale) {
          return await fail(new AgentError('APPROVAL_STALE', `Not performed: ${stale}. Ask again if it is still needed.`, false, { reason: stale }), 'blocked');
        }
        if (tab) tab = (await this.deps.tabs.get(tab.id).catch(() => undefined)) ?? tab;
      }

      // 5. Execute + verify.
      const timeoutMs = action.timeoutMs ?? settings.defaultActionTimeoutMs;
      const out = await this.perform(action, tab, target, timeoutMs);
      return await finish({ success: true, verification: out.verification, ...(out.result !== undefined && { result: out.result }), ...(out.target && { target: out.target }) }, 'success');
    } catch (err) {
      log.warn('action failed', { type: action.type, error: toActionError(err).message });
      return fail(err);
    }
  }

  /** Re-reads the tab, document and target an approval was given for. Never throws. */
  private async currentContext(before: ApprovedContext): Promise<CurrentContext> {
    const now: CurrentContext = {};
    if (!before.tab) return now;
    const t = await this.deps.tabs.get(before.tab.id).catch(() => undefined);
    if (!t) return now;
    now.tab = t;
    if (!before.target) return now;
    const info = await this.deps.content.request(t.id, { type: 'pageInfo' }, TIMEOUTS.action).catch(() => undefined);
    if (info?.documentId) now.documentId = info.documentId;
    try {
      now.target = await this.deps.content.request(t.id, { type: 'resolve', target: { ref: before.target.ref } }, TIMEOUTS.action);
    } catch (err) {
      now.targetError = toActionError(err).message;
    }
    return now;
  }

  private async resolveTab(action: BrowserAction): Promise<TabInfo> {
    const id = action.tabId ?? (await this.deps.tabs.getWorkingTabId());
    if (id !== undefined) return this.deps.tabs.get(id);
    const active = await this.deps.tabs.getActive();
    if (!active) throw new AgentError('TAB_NOT_FOUND', 'No tab to operate on.');
    return active;
  }

  private async awaitApproval(
    executionId: string,
    action: BrowserAction,
    decision: PolicyDecision,
    tab: TabInfo | undefined,
    target: ResolvedElement | undefined,
    initiator: Initiator,
    timeoutMs: number,
  ) {
    const origin = originFor(action, tab);
    const req: Omit<ApprovalRequest, 'id' | 'createdAt' | 'expiresAt'> = {
      action,
      summary: `${summaryWithTarget(summarize(action), target)}${origin ? ` on ${hostnameOf(origin)}` : ''}`,
      reasons: decision.reasons.length ? decision.reasons : ['Execution mode requires approval for this action.'],
      ...(origin !== undefined && { origin }),
      ...(target && { target }),
    };
    const { outcome } = this.deps.approvals.request(req, timeoutMs);
    this.timeline(executionId, 'awaiting_approval', req.summary, initiator, decision.level);
    return outcome;
  }

  private async perform(
    action: BrowserAction,
    tab: TabInfo | undefined,
    target: ResolvedElement | undefined,
    timeoutMs: number,
  ): Promise<{ verification: Verification; result?: unknown; target?: ResolvedElement }> {
    const { tabs, navigation, content, screenshots } = this.deps;
    const navTimeout = action.timeoutMs ?? TIMEOUTS.navigation;
    switch (action.type) {
      case 'listTabs':
        return { verification: NOT_APPLICABLE, result: await tabs.list() };
      case 'openTab': {
        const url = normalizeNavigableUrl(action.url)!;
        const opened = await tabs.open(url, action.active !== false);
        const loaded = await navigation.waitForLoad(opened.id, navTimeout);
        return { verification: verifyNavigation(action, undefined, loaded, url), result: loaded };
      }
      case 'closeTab':
        await tabs.close(tab!.id);
        return { verification: { status: 'verified', evidence: [`tab ${tab!.id} closed`] } };
      case 'switchTab': {
        const t = await tabs.activate(tab!.id);
        return { verification: t.active ? { status: 'verified', evidence: [`tab ${t.id} is active`] } : { status: 'failed', evidence: ['tab did not become active'] }, result: t };
      }
      case 'navigate': {
        const url = normalizeNavigableUrl(action.url)!;
        await tabs.setWorkingTab(tab!.id);
        const after = await navigation.navigate(tab!.id, url, navTimeout);
        return { verification: verifyNavigation(action, tab, after, url), result: after };
      }
      case 'back':
      case 'forward':
      case 'reload': {
        const after = await navigation[action.type](tab!.id, navTimeout);
        return { verification: verifyNavigation(action, tab, after), result: after };
      }
      case 'snapshot':
        return { verification: NOT_APPLICABLE, result: await content.request(tab!.id, { type: 'snapshot', options: { ...(action.viewportOnly !== undefined && { viewportOnly: action.viewportOnly }), ...(action.maxElements !== undefined && { maxElements: action.maxElements }) } }, timeoutMs) };
      case 'extractText': {
        const res = await content.request(tab!.id, { type: 'extractText', ...(action.target && { target: action.target }), ...(action.maxLength !== undefined && { maxLength: action.maxLength }) }, timeoutMs);
        return { verification: NOT_APPLICABLE, result: res };
      }
      case 'waitFor': {
        const res = await content.request(tab!.id, { type: 'waitFor', condition: action.condition, timeoutMs }, timeoutMs);
        return { verification: { status: 'verified', evidence: [`${action.condition.kind} condition satisfied after ${res.elapsedMs} ms`] }, result: res };
      }
      case 'screenshot': {
        const shot = await withTimeout(screenshots.capture(tab!, { ...(action.format && { format: action.format }), ...(action.quality !== undefined && { quality: action.quality }) }), TIMEOUTS.screenshot, 'screenshot');
        return { verification: NOT_APPLICABLE, result: shot };
      }
      case 'click':
      case 'type':
      case 'pressKey':
      case 'scroll':
      case 'select':
      case 'check': {
        // Act on exactly the element that was resolved (and possibly approved).
        const pinned = target && 'target' in action && action.target ? { ...action, target: { ref: target.ref } } : action;
        await tabs.setWorkingTab(tab!.id);
        try {
          const res = await content.request(tab!.id, { type: 'perform', action: pinned, timeoutMs }, timeoutMs);
          return { verification: res.verification, ...(res.result !== undefined && { result: res.result }), ...(res.target && { target: res.target }) };
        } catch (err) {
          // The page navigated away before the content script could answer.
          if (isChannelClosedError(err) || (err instanceof AgentError && err.code === 'CONTENT_SCRIPT_UNAVAILABLE')) {
            const after = await tabs.get(tab!.id).catch(() => undefined);
            if (after && (after.url !== tab!.url || after.status === 'loading')) {
              return { verification: { status: 'verified', evidence: [`page navigated to ${after.url}`] } };
            }
          }
          throw err;
        }
      }
    }
  }

  private timeline(executionId: string, phase: TimelinePhase, summary: string, initiator: Initiator, risk: RiskLevel, result?: ActionResult): void {
    if (!this.deps.emit) return;
    const entry: TimelineEntry = { id: newId('tl_'), executionId, timestamp: this.now(), phase, summary, initiator, risk };
    if (result) entry.result = result;
    try {
      this.deps.emit(entry);
    } catch (err) {
      log.warn('timeline emit failed', { error: String(err) });
    }
  }

  private async auditSafe(entry: AuditEntry): Promise<void> {
    try {
      await this.deps.audit.append(entry);
    } catch (err) {
      // Auditing must not break execution, but it must be visible.
      log.error('audit append failed', { error: String(err) });
    }
  }
}

function validate(action: BrowserAction): void {
  if (!action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') {
    throw new AgentError('INVALID_ACTION', 'Action must be an object with a type.');
  }
  switch (action.type) {
    case 'navigate':
    case 'openTab':
      if (!normalizeNavigableUrl(action.url ?? '')) throw new AgentError('INVALID_ACTION', `"${action.url}" is not a valid http(s) URL.`);
      break;
    case 'type':
      if (typeof action.text !== 'string') throw new AgentError('INVALID_ACTION', 'type requires text.');
      break;
    case 'pressKey':
      if (!action.key) throw new AgentError('INVALID_ACTION', 'pressKey requires a key.');
      break;
    case 'select':
      if (typeof action.value !== 'string') throw new AgentError('INVALID_ACTION', 'select requires a value.');
      break;
    case 'scroll':
      if (!action.target && action.direction && !['up', 'down', 'left', 'right', 'top', 'bottom'].includes(action.direction)) {
        throw new AgentError('INVALID_ACTION', `Unknown scroll direction ${action.direction}.`);
      }
      break;
    default:
      break;
  }
  const requiresTarget = action.type === 'click' || action.type === 'type' || action.type === 'select' || action.type === 'check';
  if (requiresTarget && (!action.target || typeof action.target !== 'object')) {
    throw new AgentError('INVALID_ACTION', `${action.type} requires a target.`);
  }
  if (action.timeoutMs !== undefined && (!Number.isFinite(action.timeoutMs) || action.timeoutMs <= 0 || action.timeoutMs > 300_000)) {
    throw new AgentError('INVALID_ACTION', 'timeoutMs must be between 1 and 300000.');
  }
}

function originFor(action: BrowserAction, tab: TabInfo | undefined): string | undefined {
  if (action.type === 'navigate' || action.type === 'openTab') return originOf(normalizeNavigableUrl(action.url) ?? undefined);
  return originOf(tab?.url);
}

export function summarize(a: BrowserAction): string {
  switch (a.type) {
    case 'navigate':
      return `Navigate to ${a.url}`;
    case 'openTab':
      return `Open tab ${a.url}`;
    case 'click':
      return `Click ${describeTarget(a.target)}`;
    case 'type':
      return `Type ${a.text.length} chars into ${describeTarget(a.target)}${a.pressEnter ? ' and press Enter' : ''}`;
    case 'pressKey':
      return `Press ${a.key}${a.target ? ` on ${describeTarget(a.target)}` : ''}`;
    case 'scroll':
      return a.target ? `Scroll to ${describeTarget(a.target)}` : `Scroll ${a.direction ?? 'down'}`;
    case 'select':
      return `Select "${a.value}" in ${describeTarget(a.target)}`;
    case 'check':
      return `${a.checked ? 'Check' : 'Uncheck'} ${describeTarget(a.target)}`;
    case 'extractText':
      return a.target ? `Read text of ${describeTarget(a.target)}` : 'Read page text';
    case 'waitFor':
      return `Wait for ${a.condition.kind}`;
    case 'snapshot':
      return 'Inspect page';
    case 'screenshot':
      return 'Capture screenshot';
    case 'listTabs':
      return 'List tabs';
    case 'closeTab':
      return 'Close tab';
    case 'switchTab':
      return 'Switch tab';
    case 'back':
      return 'Go back';
    case 'forward':
      return 'Go forward';
    case 'reload':
      return 'Reload page';
  }
}

function summaryWithTarget(summary: string, t: ResolvedElement | undefined): string {
  if (!t) return summary;
  const verb = summary.split(' ')[0];
  if (summary.startsWith('Click') || summary.startsWith('Check') || summary.startsWith('Uncheck')) return `${verb} ${t.role} "${t.name || t.text || t.tag}"`;
  return summary;
}
