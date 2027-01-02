import { DEFAULT_INSPECT_PARTS, actionTarget, isPageAction, type BrowserAction, type ClickAtAction, type WaitForAction } from '../shared/types/actions';
import { AgentError, toActionError, type ActionResult, type FrameInfo, type ResolvedElement, type TabInfo, type Verification } from '../shared/types/results';
import type { ApprovalRequest, AuditEntry, Initiator, TimelineEntry, TimelinePhase } from '../shared/types/messages';
import type { Settings } from '../shared/types/settings';
import { TIMEOUTS } from '../shared/constants';
import { createLogger } from '../shared/logging/logger';
import { newId } from '../shared/util/id';
import { withTimeout } from '../shared/util/timeout';
import { hostnameOf, normalizeNavigableUrl, originOf } from '../shared/util/url';
import { classifyAction, framePolicy, manualOnlyLandingRefusal, manualOnlyNavigationRefusal, type PolicyDecision } from '../security/policy/SecurityPolicy';
import type { DomainProfile, RiskLevel } from '../security/policy/types';
import type { NavigationScope } from '../security/policy/navigationScope';
import type { ApprovalManager } from '../security/approval/ApprovalManager';
import { staleReason, type ApprovedContext, type CurrentContext } from '../security/approval/revalidation';
import { redactAction, redactActionForDisplay, redactNavigationUrl, redactUrlsInText, type AuditLog } from '../security/audit/AuditLog';
import { isChannelClosedError, type ContentPort } from './content-bridge/ContentBridge';
import type { NavigationPort } from './navigation/NavigationController';
import type { ScreenshotPort } from './screenshots/ScreenshotController';
import type { TabsPort } from './tabs/TabManager';
import { NOT_APPLICABLE, verifyNavigation } from './verification/BrowserActionVerifier';
import { describeTarget } from './dom/ElementLocator';
import { FrameReader } from './frames/FrameReader';
import { qualifyRef, splitRef } from './frames/frameRefs';
import type { FramePort, FrameTarget } from './content-bridge/ContentBridge';
import type { PointProbePort } from '../vision/PointProbe';
import type { ProjectRunRef } from '../projects/types';
import { regionDiff, type RegionSample } from '../vision/points';

const log = createLogger('browser-controller');

/** Pause before a wait asks the page that replaced the previous one. */
const WAIT_RETRY_MS = 100;
const WAIT_UNREADABLE_TRIES = 3;

/** One moment of an action at which a project run may refuse it (#344). */
export interface ActionScopeStep {
  /** page: before the page is contacted. approval: before the owner is asked. commit: just before it runs (counted). landed: after a page load. */
  phase: 'page' | 'approval' | 'commit' | 'landed';
  action: BrowserAction;
  tab?: TabInfo;
  /** Destination of navigate and openTab, as it will be opened. */
  url?: string;
  target?: ResolvedElement;
  frameUrl?: string;
  /** The policy judged the action consequential. */
  sensitive?: boolean;
  landed?: TabInfo;
  run?: ProjectRunRef;
}
/** Holds tabs of a project run to that run. It can only refuse; the domain policy and approvals apply as before. */
export interface ActionScopePort {
  check(step: ActionScopeStep): Promise<AgentError | undefined>;
}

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
  /** Receives the frames of each snapshot (the panel offers access to frames that lack it). */
  onFrames?: (tabId: number, frames: FrameInfo[]) => void;
  now?: () => number;
  /**
   * Pixel access for point clicks (clickAt): a zoomed preview for the approval
   * and before/after samples for verification. Optional: without it, point
   * clicks are approved without a preview and verified from the page only.
   */
  points?: PointProbePort;
  /** Injects into and checks access to a tab's frames (phase 4.3). Without it, frames are listed but not read. */
  framePort?: FramePort;
  /** Reads embedded frames into snapshots and remembers their documents (default: one over `content`). */
  frames?: FrameReader;
  /** Project runs (#344). Without it, no tab belongs to a run and work that names one is refused. */
  scope?: ActionScopePort;
}

export interface ExecuteOptions {
  initiator: Initiator;
  /** Cancel a pending approval or prevent dispatch. Once dispatched, still verify the action. */
  signal?: AbortSignal;
  /** Per-domain permission profiles of the calling work (a workflow run, M5 phase 5.4); they only tighten the policy. */
  domainProfiles?: readonly DomainProfile[];
  /** The calling agent task's navigation scope (#46 audit PI-1): new sites and exfiltration-shaped addresses need approval. */
  navigationScope?: NavigationScope;
  /** The approved project run this action belongs to (#344). It may then use only that run's tabs. */
  projectRun?: ProjectRunRef;
  /** Snapshots only (#346): the page may answer from the observation it holds for this scope, once checked (SnapshotOptions.reuse). */
  observation?: { scope: string; waitMs?: number };
  /** Private, owner-reviewed page capture at this exact address. */
  companyEvidenceAt?: string;
  /**
   * The action handles candidate data (#363): the timeline, the audit log and
   * the log keep what was done and where, never an answer or page content. The
   * caller still receives the full result, and policy and approvals are the same.
   */
  confidential?: boolean;
}

/**
 * Facade over the browser layer. Every action goes through the same pipeline:
 * validate → resolve tab → policy → (resolve target → policy) → approval →
 * execute with timeout → verify → audit → timeline. It never throws; failures
 * are returned as structured ActionResults.
 */
export class BrowserController {
  private readonly now: () => number;
  readonly frames: FrameReader;

  constructor(private readonly deps: BrowserControllerDeps) {
    this.now = deps.now ?? Date.now;
    this.frames = deps.frames ?? new FrameReader(deps.content, deps.framePort);
  }

  async executeAction(action: BrowserAction, opts: ExecuteOptions): Promise<ActionResult> {
    const executionId = newId('ex_');
    const started = this.now();
    let approvalWaitMs = 0;
    const settings = await this.deps.getSettings();
    let risk: RiskLevel = 'low';
    let tab: TabInfo | undefined;
    /** Set when the action targets an element inside an embedded frame. */
    let frame: (FrameTarget & { url: string }) | undefined;
    let target: ResolvedElement | undefined;
    const summary = summarize(opts.confidential ? concealed(action) : action);

    const finish = async (partial: Omit<ActionResult, 'action' | 'timestamp' | 'durationMs'>, outcome: AuditEntry['outcome']): Promise<ActionResult> => {
      const result: ActionResult = { ...partial, action, timestamp: started, durationMs: this.now() - started, approvalWaitMs };
      if (target && !result.target) result.target = target;
      const phase: TimelinePhase = outcome === 'success' ? 'completed' : outcome === 'failure' ? 'failed' : 'blocked';
      if (opts.confidential) this.timeline(executionId, phase, summary, opts.initiator, risk);
      else this.timeline(executionId, phase, summaryWithTarget(summary, result.target), opts.initiator, risk, result);
      await this.auditSafe({
        timestamp: started,
        executionId,
        initiator: opts.initiator,
        actionType: action.type,
        action: redactAction(opts.confidential ? concealed(action) : action),
        ...(originFor(action, tab, frame?.url) !== undefined && { origin: originFor(action, tab, frame?.url) }),
        risk,
        outcome,
        ...(result.success && { verification: result.verification.status }),
        ...(result.error && { errorCode: result.error.code }),
        ...(result.target && { targetSummary: opts.confidential ? result.target.role : `${result.target.role} "${result.target.name}"` }),
      });
      return result;
    };

    const fail = (err: unknown, outcome: AuditEntry['outcome'] = 'failure') =>
      finish({ success: false, error: toActionError(err), verification: NOT_APPLICABLE }, outcome);

    try {
      validate(action);
      const applicationAction = (action.type === 'snapshot' && action.applicationForms) || (action.type === 'click' && action.expectedApplication);
      if (applicationAction && (opts.initiator !== 'user' || !opts.confidential)) {
        throw new AgentError('POLICY_BLOCKED', 'Application review is available only in the owner’s private Applications panel.', false);
      }
    } catch (err) {
      return fail(err);
    }

    this.timeline(executionId, 'started', summary, opts.initiator, risk);

    try {
      const cancelled = () => new AgentError('APPROVAL_REJECTED', 'The caller stopped this action before it was performed.', false);
      if (opts.signal?.aborted) return await fail(cancelled(), 'rejected');
      // 0. Manual-only sites (LinkedIn) are never opened, whoever asks: refused
      //    before any tab is looked up, opened or navigated.
      if (action.type === 'navigate' || action.type === 'openTab') {
        const refusal = manualOnlyNavigationRefusal(normalizeNavigableUrl(action.url) ?? action.url);
        if (refusal) {
          risk = 'blocked';
          return await fail(new AgentError('POLICY_BLOCKED', refusal, false, { reasons: [refusal], manualOnly: true }), 'blocked');
        }
      }

      // 1. Resolve the tab the action applies to.
      if (action.type !== 'listTabs' && action.type !== 'openTab') {
        tab = await this.resolveTab(action);
      }

      // 2. Policy check without page access (domain, restricted pages, manual-only sites).
      const policyUrl = action.type === 'navigate' || action.type === 'openTab' ? normalizeNavigableUrl(action.url) ?? action.url : tab?.url;
      const ctx = { url: policyUrl, initiator: opts.initiator, mode: settings.executionMode, domainPolicy: settings.domainPolicy, ...(opts.domainProfiles?.length && { domainProfiles: opts.domainProfiles }), ...(opts.navigationScope && { navigationScope: opts.navigationScope }) };
      let decision = classifyAction(action, ctx);
      risk = decision.level;
      if (decision.level === 'blocked') {
        return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
      }

      // 2a. A project run (#344): out of scope is refused before the page is read or the owner is asked.
      const inScope = async (phase: ActionScopeStep['phase'], more: Partial<ActionScopeStep> = {}) => {
        if (!this.deps.scope && !opts.projectRun) return;
        const refusal = this.deps.scope
          ? await this.deps.scope.check({ phase, action, ...(tab && { tab }), ...((action.type === 'navigate' || action.type === 'openTab') && { url: policyUrl! }), ...(target && { target }), ...(frame && { frameUrl: frame.url }), sensitive: decision.level === 'sensitive', ...(opts.projectRun && { run: opts.projectRun }), ...more })
          : new AgentError('INVALID_STATE', 'Project runs are not available.', false);
        if (!refusal) return;
        risk = 'blocked';
        throw refusal;
      };
      await inScope('page');

      // 2b. Elements inside an embedded frame: the frame must still hold the
      // document its refs came from, and its own URL must pass the policy.
      const t = actionTarget(action);
      const frameId = t?.ref ? splitRef(t.ref).frameId : 0;
      if (frameId !== 0 && tab) {
        frame = await this.frameFor(tab.id, frameId);
        decision = classifyAction(action, { ...ctx, frameUrl: frame.url });
        risk = decision.level;
        if (decision.level === 'blocked') {
          return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
        }
      }

      // 3. Resolve the element read-only so policy can judge the concrete control.
      if (action.type === 'clickAt' && tab) {
        target = await this.deps.content.request(tab.id, { type: 'hitTest', x: action.x, y: action.y, expect: action.expect }, TIMEOUTS.action);
        decision = classifyAction(action, { ...ctx, target });
        risk = decision.level;
        if (decision.level === 'blocked') {
          return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
        }
      } else if (t && tab && isPageAction(action)) {
        target = await this.deps.content.request(tab.id, { type: 'resolve', target: localTarget(t) }, TIMEOUTS.action, frame);
        if (frame) target = { ...target, ref: qualifyRef(frame.frameId, target.ref) };
        decision = classifyAction(action, { ...ctx, ...(frame && { frameUrl: frame.url }), target });
        risk = decision.level;
        if (decision.level === 'blocked') {
          return await fail(new AgentError('POLICY_BLOCKED', decision.reasons.join(' '), false, { reasons: decision.reasons }), 'blocked');
        }
      }

      // 4. Human approval when required, then revalidation: the approval only
      //    covers the page and element that were shown (see revalidation.ts).
      if (decision.requiresApproval) {
        await inScope('approval');
        // A click on a known hidden or disabled target cannot reach activation.
        // Keep the content-side actionability check for changes after resolution.
        if (action.type === 'click' && target && (!target.visible || target.disabled === true)) {
          const reason = target.disabled === true ? 'The click target is disabled.' : 'The click target is hidden.';
          return await fail(new AgentError('TARGET_NOT_INTERACTABLE', reason, true));
        }
        const before: ApprovedContext = {
          ...(tab && { tab: { id: tab.id, url: tab.url } }),
          ...(target && { target }),
        };
        if (tab && target) {
          // For an element inside an embedded frame, the frame's own document.
          const info = await this.deps.content.request(tab.id, { type: 'pageInfo' }, TIMEOUTS.action, frame).catch(() => undefined);
          if (info?.documentId) before.documentId = info.documentId;
        }
        const approved = await this.awaitApproval(executionId, action, decision, tab, target, opts.initiator, settings.approvalTimeoutMs, frame?.url, opts.confidential ? summary : undefined, opts.signal);
        approvalWaitMs = approved.waitMs;
        if (!approved.approved) {
          if (approved.reason === 'cancelled' && opts.signal?.aborted) return await fail(cancelled(), 'rejected');
          return await fail(new AgentError('APPROVAL_REJECTED', approved.reason === 'timeout' ? 'Approval timed out; the action was not performed.' : 'The action was rejected.', false), 'rejected');
        }
        const stale = staleReason(action, before, await this.currentContext(before, frame));
        if (stale) {
          return await fail(new AgentError('APPROVAL_STALE', `Not performed: ${stale}. Ask again if it is still needed.`, false, { reason: stale }), 'blocked');
        }
        if (tab) tab = (await this.deps.tabs.get(tab.id).catch(() => undefined)) ?? tab;
      }

      // 5. Execute + verify. The project run is checked again: an approval can take minutes.
      if (opts.signal?.aborted) return await fail(cancelled(), 'rejected');
      await inScope('commit');
      if (opts.signal?.aborted) return await fail(cancelled(), 'rejected');
      const timeoutMs = action.timeoutMs ?? settings.defaultActionTimeoutMs;
      // A wait can outlive its page (waitAcrossNavigation): the page that replaced it is judged before it is read (reads never need approval, so only a block matters).
      const recheck = (now: TabInfo) => {
        tab = now;
        const d = classifyAction(action, { ...ctx, url: now.url });
        if (d.level === 'blocked') {
          risk = 'blocked';
          throw new AgentError('POLICY_BLOCKED', d.reasons.join(' '), false, { reasons: d.reasons });
        }
      };
      const out = await this.perform(action, tab, target, timeoutMs, settings, recheck, frame, opts.observation, opts.initiator === 'user' && opts.confidential ? opts.companyEvidenceAt : undefined);
      // 5b. A page load that ended on a manual-only site (a redirect, e.g.
      //     through lnkd.in): stop, report it, and return nothing of the page
      //     (not even its title). Later reads of the tab are blocked by policy.
      const landing = PAGE_LOADS.has(action.type) ? manualOnlyLandingRefusal(landedUrl(out.result)) : undefined;
      if (landing) {
        risk = 'blocked';
        return await fail(new AgentError('POLICY_BLOCKED', landing, false, { reasons: [landing], manualOnly: true }), 'blocked');
      }
      if (PAGE_LOADS.has(action.type)) await inScope('landed', { landed: out.result as TabInfo });
      return await finish({ success: true, verification: out.verification, ...(out.result !== undefined && { result: out.result }), ...(out.target && { target: out.target }), ...(decision.requiresApproval && { approved: true as const }) }, 'success');
    } catch (err) {
      log.warn('action failed', { type: action.type, error: opts.confidential ? toActionError(err).code : toActionError(err).message });
      return fail(err, risk === 'blocked' ? 'blocked' : 'failure');
    }
  }

  /** Re-reads the tab, document and target an approval was given for. Never throws. */
  private async currentContext(before: ApprovedContext, frame?: FrameTarget): Promise<CurrentContext> {
    const now: CurrentContext = {};
    if (!before.tab) return now;
    const t = await this.deps.tabs.get(before.tab.id).catch(() => undefined);
    if (!t) return now;
    now.tab = t;
    if (!before.target) return now;
    const info = await this.deps.content.request(t.id, { type: 'pageInfo' }, TIMEOUTS.action, frame).catch(() => undefined);
    if (info?.documentId) now.documentId = info.documentId;
    try {
      const found = await this.deps.content.request(t.id, { type: 'resolve', target: { ref: splitRef(before.target.ref).local, noRebind: true } }, TIMEOUTS.action, frame);
      now.target = frame ? { ...found, ref: qualifyRef(frame.frameId, found.ref) } : found;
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
    frameUrl?: string,
    /** Kept in the timeline instead of the prompt's own text, which shows the owner the answer. */
    timelineSummary?: string,
    signal?: AbortSignal,
  ) {
    const origin = originFor(action, tab, frameUrl);
    const where = origin ? ` on ${hostnameOf(origin)}${frameUrl && tab?.url ? ` (in a frame of ${hostnameOf(originOf(tab.url))})` : ''}` : '';
    const req: Omit<ApprovalRequest, 'id' | 'createdAt' | 'expiresAt'> = {
      // The prompt shows the address without credentials (#13); execution keeps `action`.
      action: redactActionForDisplay(action),
      summary: `${summaryWithTarget(summarize(action), target)}${where}`,
      reasons: decision.reasons.length ? decision.reasons : ['Execution mode requires approval for this action.'],
      ...(origin !== undefined && { origin }),
      ...(target && { target }),
    };
    if (action.type === 'clickAt' && tab) {
      const preview = await this.pointPreview(tab, action);
      if (preview) req.preview = preview;
      else req.reasons = [...req.reasons, 'No preview of the point could be taken; check the page itself before approving.'];
    }
    const requestedAt = this.now();
    const { outcome } = this.deps.approvals.request(req, timeoutMs, signal);
    this.timeline(executionId, 'awaiting_approval', timelineSummary ?? req.summary, initiator, decision.level);
    const decisionResult = await outcome;
    return { ...decisionResult, waitMs: Math.max(0, this.now() - requestedAt) };
  }

  /**
   * The embedded frame a ref points into, checked against the document it
   * held when the snapshot was taken.
   */
  private async frameFor(tabId: number, frameId: number): Promise<FrameTarget & { url: string }> {
    const known = this.frames.known(tabId, frameId);
    if (!known) throw new AgentError('STALE_REF', `Frame f${frameId} is not in a recent reading of this tab. Choose from the current page.`, false);
    const info = await this.deps.content.request(tabId, { type: 'pageInfo' }, TIMEOUTS.action, { frameId, urlHint: known.url });
    if (info.documentId !== known.documentId) {
      throw new AgentError('STALE_REF', `The embedded frame f${frameId} changed since it was read (it navigated or reloaded). Choose from the current page.`, false);
    }
    return { frameId, urlHint: info.url, url: info.url };
  }

  private async perform(
    action: BrowserAction,
    tab: TabInfo | undefined,
    target: ResolvedElement | undefined,
    timeoutMs: number,
    settings: Settings,
    recheck: (now: TabInfo) => void,
    frame?: FrameTarget & { url: string },
    observation?: ExecuteOptions['observation'],
    companyEvidenceAt?: string,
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
        const after = action.type === 'reload' ? await navigation.reload(tab!.id, navTimeout, action.bypassCache === true) : await navigation[action.type](tab!.id, navTimeout);
        return { verification: verifyNavigation(action, tab, after), result: after };
      }
      case 'snapshot':
      {
        const options = { ...(action.viewportOnly !== undefined && { viewportOnly: action.viewportOnly }), ...(action.maxElements !== undefined && { maxElements: action.maxElements }), ...(action.includeHidden === true && { includeHidden: true }), ...(observation && { reuse: { scope: observation.scope } }) };
        // The page waits for its change; its frames are then read without waiting.
        const top = action.applicationForms ? { ...options, applicationForms: true } :
          observation?.waitMs ? { ...options, reuse: observation } : options;
        const snap = await this.frames.snapshot(tab!.id, () => content.request(tab!.id, { type: 'snapshot', options: top }, timeoutMs), options, framePolicy(settings.domainPolicy));
        this.deps.onFrames?.(tab!.id, snap.frames);
        return { verification: NOT_APPLICABLE, result: snap };
      }
      case 'extractText': {
        const res = await content.request(tab!.id, { type: 'extractText', ...(action.target && { target: localTarget(action.target) }), ...(action.maxLength !== undefined && { maxLength: action.maxLength }) }, timeoutMs, frame);
        return { verification: NOT_APPLICABLE, result: res };
      }
      case 'inspectPage': {
        if (companyEvidenceAt) {
          if (tab?.url !== companyEvidenceAt) throw new AgentError('APPROVAL_STALE', 'The company page changed. Select the open page again.', false);
          const result = await content.request(tab.id, { type: 'companyPage', expectedUrl: companyEvidenceAt }, timeoutMs);
          return { verification: NOT_APPLICABLE, result };
        }
        const include = action.include?.length ? [...new Set(action.include)] : DEFAULT_INSPECT_PARTS;
        const res = await content.request(tab!.id, { type: 'inspect', include, maxLinks: action.maxLinks ?? 100, maxTextLength: action.maxTextLength ?? 6_000, ...(action.mainOnly && { mainOnly: true }) }, timeoutMs);
        return { verification: NOT_APPLICABLE, result: res };
      }
      case 'waitFor':
        return this.waitAcrossNavigation(action, tab!, timeoutMs, recheck);
      case 'screenshot': {
        const shot = await withTimeout(screenshots.capture(tab!, { ...(action.format && { format: action.format }), ...(action.quality !== undefined && { quality: action.quality }) }), TIMEOUTS.screenshot, 'screenshot');
        return { verification: NOT_APPLICABLE, result: shot };
      }
      case 'clickAt': {
        await tabs.setWorkingTab(tab!.id);
        const before = await this.pointSample(tab!, action);
        // Not retried and not followed by navigation recovery: an uncertain point click is reported as such.
        const res = await content.request(tab!.id, { type: 'perform', action, timeoutMs }, timeoutMs);
        const after = before ? await this.pointSample(tab!, action) : undefined;
        return { verification: withPixelEvidence(res.verification, before, after), ...(res.target && { target: res.target }) };
      }
      case 'click':
      case 'type':
      case 'pressKey':
      case 'scroll':
      case 'select':
      case 'check': {
        // Act on exactly the element that was resolved (and possibly approved).
        // noRebind: policy and approval judged this element; a re-rendered copy of it is not acted on without them (#144).
        const pinned = target && 'target' in action && action.target ? { ...action, target: { ref: splitRef(target.ref).local, noRebind: true } } : action;
        await tabs.setWorkingTab(tab!.id);
        try {
          const res = await content.request(tab!.id, { type: 'perform', action: pinned, timeoutMs }, timeoutMs, frame);
          const local = res.target && target?.reboundFrom && !res.target.reboundFrom ? { ...res.target, reboundFrom: target.reboundFrom } : res.target;
          const done = local && frame ? { ...local, ref: qualifyRef(frame.frameId, local.ref) } : local;
          return { verification: res.verification, ...(res.result !== undefined && { result: res.result }), ...(done && { target: done }) };
        } catch (err) {
          if (frame && (isChannelClosedError(err) || (err instanceof AgentError && err.code === 'CONTENT_SCRIPT_UNAVAILABLE'))) {
            // The frame unloaded before answering: it navigated, or was removed.
            const now = await content.request(tab!.id, { type: 'pageInfo' }, TIMEOUTS.action, frame).catch(() => undefined);
            if (!now) return { verification: { status: 'verified', evidence: ['the embedded frame unloaded (navigated away or removed)'] } };
            const before = this.frames.known(tab!.id, frame.frameId);
            if (before && now.documentId !== before.documentId) return { verification: { status: 'verified', evidence: [`the embedded frame navigated to ${now.url}`] } };
            throw err;
          }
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

  /**
   * Waits for a condition, also when the page is replaced meanwhile (a click
   * is reported as soon as the old page starts to unload, so a wait that
   * follows it can still reach the old document, whose channel then closes
   * without an answer). The new page is asked with the time that is left,
   * after `recheck` allowed its address: the first policy decision was about
   * the old one. A wait changes nothing on the page, so asking again is safe.
   */
  private async waitAcrossNavigation(action: WaitForAction, first: TabInfo, timeoutMs: number, recheck: (now: TabInfo) => void): Promise<{ verification: Verification; result: { satisfied: true; elapsedMs: number } }> {
    const started = Date.now();
    let unreadable = 0;
    for (let left = timeoutMs; ; left = timeoutMs - (Date.now() - started)) {
      try {
        const res = await this.deps.content.request(first.id, { type: 'waitFor', condition: action.condition, timeoutMs: left }, left);
        const elapsedMs = Math.max(res.elapsedMs, Date.now() - started);
        return { verification: { status: 'verified', evidence: [`${action.condition.kind} condition satisfied after ${elapsedMs} ms`] }, result: { ...res, elapsedMs } };
      } catch (err) {
        const closed = isChannelClosedError(err);
        if (!closed && !(err instanceof AgentError && err.code === 'CONTENT_SCRIPT_UNAVAILABLE' && err.retryable)) throw err;
        const now = await this.deps.tabs.get(first.id);
        // A loaded page where the content script still cannot run (an error page) will not answer later either.
        if (!closed && now.status === 'complete' && ++unreadable >= WAIT_UNREADABLE_TRIES) throw err;
        if (Date.now() - started + WAIT_RETRY_MS >= timeoutMs) throw new AgentError('TIMEOUT', `waitFor ${action.condition.kind} timed out after ${timeoutMs} ms (the page was still changing)`, true);
        await new Promise((r) => setTimeout(r, WAIT_RETRY_MS));
        recheck(await this.deps.tabs.get(first.id));
      }
    }
  }

  private async pointPreview(tab: TabInfo, a: ClickAtAction): Promise<string | undefined> {
    if (!this.deps.points) return undefined;
    try {
      return await withTimeout(this.deps.points.preview(tab, { x: a.x, y: a.y }, viewOf(a)), TIMEOUTS.screenshot, 'point preview');
    } catch (err) {
      log.warn('point preview failed', { error: toActionError(err).message });
      return undefined;
    }
  }

  private async pointSample(tab: TabInfo, a: ClickAtAction): Promise<RegionSample | undefined> {
    if (!this.deps.points) return undefined;
    try {
      // The tab may have changed state since it was resolved (e.g. became active).
      const current = await this.deps.tabs.get(tab.id);
      return await withTimeout(this.deps.points.sample(current, { x: a.x, y: a.y }, viewOf(a)), TIMEOUTS.screenshot, 'point sample');
    } catch (err) {
      log.warn('point sample failed', { error: toActionError(err).message });
      return undefined;
    }
  }

  private timeline(executionId: string, phase: TimelinePhase, summary: string, initiator: Initiator, risk: RiskLevel, result?: ActionResult): void {
    if (!this.deps.emit) return;
    const entry: TimelineEntry = { id: newId('tl_'), executionId, timestamp: this.now(), phase, summary, initiator, risk };
    if (result) {
      const display = forDisplay(withoutAgentImage(result, initiator));
      // The task filters the inventory for its own answer. The activity feed
      // must never receive the unfiltered inventory first.
      if (result.action.type === 'listTabs') delete display.result;
      entry.result = display;
    }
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

/** Actions after which the tab holds a newly loaded page. */
const PAGE_LOADS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'openTab', 'back', 'forward', 'reload']);

function landedUrl(result: unknown): string | undefined {
  const url = (result as { url?: unknown } | undefined)?.url;
  return typeof url === 'string' ? url : undefined;
}

function validate(action: BrowserAction): void {
  if (!action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') {
    throw new AgentError('INVALID_ACTION', 'Action must be an object with a type.');
  }
  switch (action.type) {
    case 'navigate':
    case 'openTab':
      if (!normalizeNavigableUrl(action.url ?? '')) throw new AgentError('INVALID_ACTION', `"${redactNavigationUrl(String(action.url))}" is not a valid http(s) URL.`);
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
    case 'clickAt': {
      const e = action.expect;
      const nums = [action.x, action.y, e?.scrollX, e?.scrollY, e?.viewportWidth, e?.viewportHeight];
      if (!e || typeof e.documentId !== 'string' || !nums.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        throw new AgentError('INVALID_ACTION', 'clickAt requires finite x, y and the view it was chosen in.');
      }
      if (action.x < 0 || action.y < 0 || action.x >= e.viewportWidth || action.y >= e.viewportHeight) {
        throw new AgentError('INVALID_ACTION', `The point (${action.x}, ${action.y}) is outside the viewport.`);
      }
      if (typeof action.description !== 'string' || !action.description.trim() || action.description.length > 200) {
        throw new AgentError('INVALID_ACTION', 'clickAt requires a short description (1–200 characters) of what is clicked.');
      }
      break;
    }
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

/** A target as the content script of its own frame knows it (local ref). */
function localTarget<T extends { ref?: string }>(t: T): T {
  return t.ref ? { ...t, ref: splitRef(t.ref).local } : t;
}

function originFor(action: BrowserAction, tab: TabInfo | undefined, frameUrl?: string): string | undefined {
  if (frameUrl) return originOf(frameUrl);
  if (action.type === 'navigate' || action.type === 'openTab') return originOf(normalizeNavigableUrl(action.url) ?? undefined);
  return originOf(tab?.url);
}

/** The action without the answer it carries. The length of typed text stays. */
function concealed(a: BrowserAction): BrowserAction {
  if (a.type === 'type') return { ...a, text: '•'.repeat(a.text.length) };
  return a.type === 'select' ? { ...a, value: '[hidden]' } : a;
}

export function summarize(a: BrowserAction): string {
  switch (a.type) {
    case 'navigate':
      return `Navigate to ${redactNavigationUrl(a.url)}`;
    case 'openTab':
      return `Open tab ${redactNavigationUrl(a.url)}`;
    case 'click':
      return `Click ${describeTarget(a.target)}`;
    case 'clickAt':
      return `Click at (${a.x}, ${a.y}): ${a.description}`;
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
    case 'inspectPage':
      return `Inspect page (${(a.include?.length ? a.include : DEFAULT_INSPECT_PARTS).join(', ')}; read-only)`;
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

function viewOf(a: ClickAtAction) {
  return { width: a.expect.viewportWidth, height: a.expect.viewportHeight };
}

/**
 * Adds the pixel comparison to a point click's verification. The page's own
 * changes come first; pixels only upgrade "no observable change" (e.g. a
 * canvas that repaints without touching the DOM). A missing sample is stated.
 */
export function withPixelEvidence(v: Verification, before: RegionSample | undefined, after: RegionSample | undefined): Verification {
  if (!before || !after) return { ...v, evidence: [...v.evidence, 'pixels around the point could not be compared'] };
  const d = regionDiff(before, after);
  const pct = Math.round(d.fraction * 100);
  if (!d.changed) return { ...v, evidence: [...v.evidence, `pixels around the point did not change (${pct}% differ)`] };
  const evidence = [...v.evidence.filter((e) => v.status !== 'no_observable_change' || !e.startsWith('click dispatched')), `pixels around the point changed (${pct}% differ)`];
  return { status: v.status === 'no_observable_change' ? 'verified' : v.status, evidence };
}

function summaryWithTarget(summary: string, t: ResolvedElement | undefined): string {
  if (!t) return summary;
  if (summary.startsWith('Click at (')) return `${summary} [hits ${t.role} "${t.name || t.text || t.tag}"]`;
  const verb = summary.split(' ')[0];
  if (summary.startsWith('Click') || summary.startsWith('Check') || summary.startsWith('Uncheck')) return `${verb} ${t.role} "${t.name || t.text || t.tag}"`;
  return summary;
}

/**
 * The timeline is shown in the side panel: its copy of a result carries no
 * URL credentials or token parameters, in the action, the error or the
 * verification evidence (#13). The caller's result is not changed.
 */
function forDisplay(result: ActionResult): ActionResult {
  const out: ActionResult = { ...result, action: redactActionForDisplay(result.action), verification: { ...result.verification, evidence: result.verification.evidence.map(redactUrlsInText) } };
  if (result.error) out.error = { ...result.error, message: redactUrlsInText(result.error.message) };
  const r = result.result as { url?: unknown } | undefined;
  if (r && typeof r === 'object' && !Array.isArray(r) && typeof r.url === 'string') out.result = { ...r, url: redactUrlsInText(r.url) };
  return out;
}

/**
 * The timeline (kept in memory for the side panel) does not hold the agent's
 * raw screenshots: they are unmasked, and only their masked version is meant
 * to leave the capture step. Screenshots the user takes keep their image.
 */
function withoutAgentImage(result: ActionResult, initiator: Initiator): ActionResult {
  if (initiator === 'user' || result.action.type !== 'screenshot' || !result.result || typeof result.result !== 'object') return result;
  const { dataUrl: _omit, ...rest } = result.result as { dataUrl?: string };
  return { ...result, result: { ...rest, imageOmitted: true } };
}
