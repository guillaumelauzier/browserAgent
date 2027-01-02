import type { ClickAtAction, ElementTarget, PageAction, WaitCondition } from '../../shared/types/actions';
import { AgentError, toActionError, type PageChangeSummary } from '../../shared/types/results';
import { measurePage } from '../../qa/visual/measure';
import type { ContentRequest, ContentResponseMap, Envelope, PageInfo, PerformResult } from '../../shared/types/messages';
import { LIMITS, TIMEOUTS } from '../../shared/constants';
import { pollUntil, sleep, withTimeout } from '../../shared/util/timeout';
import { accessibleName, collapse } from '../dom/accessibility';
import { queryAllDeep, renderedTextOf } from '../dom/deepDom';
import { applicationGuardCheck, inspectNativeApplications } from '../dom/nativeApplication';
import { accountText } from '../dom/accountText';
import { DOMInspector, FRAME_TOKEN_KEY, RefRegistry, isVisible } from '../dom/DOMInspector';
import { ElementLocator } from '../dom/ElementLocator';
import { ClickController } from '../interaction/ClickController';
import { FormController } from '../interaction/FormController';
import { keyDown, keyUp } from '../interaction/keyboard';
import { ScrollController } from '../interaction/ScrollController';
import { readValue, TypingController } from '../interaction/TypingController';
import { PageObservations } from '../observation/PageObservations';
import { ActivityWatch } from '../observation/ActivityWatch';
import { deepActiveElement, PageStateObserver } from '../observation/PageStateObserver';
import { verifyClick, verifyScroll, verifyState, verifyTyping } from '../verification/BrowserActionVerifier';
import { ChatPage } from './chat/ChatPage';
import { inspectDocument } from '../dom/pageInspection';
import { BUILD_INFO } from '../../shared/buildInfo';
import { detectChallenge } from '../dom/challenge';

export interface PageControllerOptions {
  settleQuietMs?: number;
  settleMaxMs?: number;
  /** How long after an entry a field is read again. */
  valueSettleMs?: number;
  /** Research chat pages (#174): called once when an armed reply has settled. */
  onChatSettled?: () => void;
}

/** A field is read again after this long: some pages put the old value back once they have looked at the new one (#540). */
const VALUE_SETTLE_MS = 150;

/** The longest one read waits for a change (#346); the caller asks again for more. */
const MAX_CHANGE_WAIT_MS = 1_000;

/**
 * Content-script side of the browser controller. Composes DOM inspection,
 * targeting, interaction, observation and verification for one document.
 */
export class PageController {
  readonly inspector: DOMInspector;
  readonly locator: ElementLocator;
  private readonly clicker = new ClickController();
  private readonly typer = new TypingController();
  private readonly scroller: ScrollController;
  private readonly forms: FormController;
  private readonly observer: PageStateObserver;
  /** The observation shared by deterministic reads (#346). */
  private readonly observations: PageObservations;
  private readonly activity: ActivityWatch;
  private unloading = false;
  private readonly unloadWaiters = new Set<() => void>();
  private readonly settleQuietMs: number;
  private readonly settleMaxMs: number;
  private readonly valueSettleMs: number;
  private readonly onChatSettled: (() => void) | undefined;
  private chatPage: ChatPage | null = null;

  constructor(
    private readonly doc: Document = document,
    opts: PageControllerOptions = {},
  ) {
    this.inspector = new DOMInspector(new RefRegistry(), doc);
    this.locator = new ElementLocator(this.inspector, doc);
    this.scroller = new ScrollController(doc);
    this.forms = new FormController(this.clicker);
    this.observer = new PageStateObserver(doc);
    this.observations = new PageObservations(this.inspector, doc);
    this.activity = new ActivityWatch(doc);
    this.settleQuietMs = opts.settleQuietMs ?? TIMEOUTS.settle;
    this.settleMaxMs = opts.settleMaxMs ?? TIMEOUTS.settleMax;
    this.valueSettleMs = opts.valueSettleMs ?? VALUE_SETTLE_MS;
    this.onChatSettled = opts.onChatSettled;
    const onUnload = () => {
      this.unloading = true;
      for (const w of this.unloadWaiters) w();
    };
    doc.defaultView?.addEventListener('beforeunload', onUnload);
    doc.defaultView?.addEventListener('pagehide', onUnload);
    // Embedded frames: remember the tokens the parent's content script posts
    // here (only from the parent window), so the background can tell which
    // <iframe> element this document is drawn in.
    const win = doc.defaultView;
    if (win && win.parent && win.parent !== win) {
      win.addEventListener('message', (e: MessageEvent) => {
        if (e.source !== win.parent) return;
        const t = (e.data as Record<string, unknown> | null)?.[FRAME_TOKEN_KEY];
        if (typeof t === 'string' && /^[0-9a-f]{32}$/.test(t) && this.parentTokens.size < 8) this.parentTokens.add(t);
      });
    }
  }

  /** Tokens received from the parent window's content script (see DOMInspector.frameToken). */
  private readonly parentTokens = new Set<string>();

  pageInfo(): PageInfo {
    return { url: this.doc.location?.href ?? '', title: this.doc.title, readyState: this.doc.readyState, documentId: this.inspector.documentId };
  }

  async handle(req: ContentRequest): Promise<Envelope<unknown>> {
    try {
      return { ok: true, data: await this.dispatch(req) };
    } catch (err) {
      return { ok: false, error: toActionError(err) };
    }
  }

  private async dispatch(req: ContentRequest): Promise<ContentResponseMap[keyof ContentResponseMap]> {
    switch (req.type) {
      case 'ping':
        // The build lets the background replace a content script left by another build (#144).
        return { ...this.pageInfo(), build: BUILD_INFO.commit };
      case 'pageInfo':
        return this.pageInfo();
      case 'snapshot': {
        if (req.options.reuse?.waitMs) await this.untilUnload(this.observations.waitForChange(req.options, Math.min(req.options.reuse.waitMs, MAX_CHANGE_WAIT_MS)));
        const snapshot = this.observations.read(req.options);
        if (!snapshot.reused) this.activity.start();
        if (!req.options.applicationForms || snapshot.truncated || snapshot.challenge) return snapshot;
        const nativeApplications = await inspectNativeApplications(snapshot, (ref) => this.inspector.refs.get(ref));
        return { ...snapshot, nativeApplications };
      }
      case 'resolve':
        return this.locator.locate(req.target).description;
      case 'frameTokens':
        return [...this.parentTokens];
      case 'hitTest':
        return this.inspector.describe(this.hitAt(req.x, req.y, req.expect));
      case 'perform':
        return withTimeout(this.perform(req.action), req.timeoutMs, `${req.action.type} action`).finally(() => this.observations.clear());
      case 'extractText':
        return this.extractText(req.target, req.maxLength);
      case 'inspect':
        return inspectDocument(this.doc, req);
      case 'waitFor':
        return this.waitFor(req.condition, req.timeoutMs);
      case 'challengeCheck':
        return detectChallenge(this.doc) ?? null;
      case 'accountText':
        return accountText(this.doc, req.selector);
      case 'qaVisual':
        return measurePage(this.doc, req.options);
      case 'chatInspect':
        return this.chat().inspect(req.platform, req.settleMs);
      case 'chatInsert':
        return this.chat().insert(req.platform, req.text, req.expectedUrl);
      case 'chatSubmit':
        return this.chat().submit(req.platform, req.expected, req.expectedUrl);
      case 'chatConfirm':
        return this.chat().confirm(req.platform, req.expectedText, req.expectedUrl);
    }
  }

  /** The research-loop chat driver (Milestone 7), created on first use so it observes the page from then on. */
  private chat(): ChatPage {
    return (this.chatPage ??= new ChatPage(this.doc, this.onChatSettled ? { onSettled: this.onChatSettled } : {}));
  }

  /** Waits for the DOM to settle, returning early if the page starts unloading. */
  private async settle(handle: { settle(q: number, m: number): Promise<void> }): Promise<void> {
    if (this.unloading) return;
    await this.untilUnload(handle.settle(this.settleQuietMs, this.settleMaxMs));
  }

  private async untilUnload(wait: Promise<void>): Promise<void> {
    let release: () => void = () => {};
    const unload = new Promise<void>((r) => {
      release = r;
      this.unloadWaiters.add(r);
    });
    await Promise.race([wait, unload]);
    this.unloadWaiters.delete(release);
  }

  async perform(action: PageAction): Promise<PerformResult> {
    this.activity.stop();
    switch (action.type) {
      case 'click': {
        const { element, description } = this.locator.locate(action.target);
        let beforeActivate: (() => void) | undefined;
        if (action.expectedApplication) {
          const check = await applicationGuardCheck(element, action.expectedApplication);
          if (detectChallenge(this.doc)?.blocking || !check()) {
            throw new AgentError('APPROVAL_STALE', 'The reviewed form or its destination changed. Review it again.', false);
          }
          beforeActivate = () => {
            if (!check()) throw new AgentError('INVALID_STATE', 'The form changed during the click sequence. Check its status before trying again.', false);
          };
        }
        const wasNamed = accessibleName(element);
        let became: string | undefined;
        const clickOptions = {
          beforeActivate: () => {
            beforeActivate?.();
            const name = accessibleName(element);
            if (name !== wasNamed) became = name;
          },
        };
        if (action.noWait) {
          const at = Date.now();
          this.clicker.click(element, clickOptions);
          return { target: description, result: { at }, verification: { status: 'not_applicable', evidence: ['clicked; its effect was not waited for'] } };
        }
        const obs = this.observer.start(element, this.activity.habits());
        try {
          this.clicker.click(element, clickOptions);
        } catch (error) {
          obs.stop();
          throw error;
        }
        await this.settle(obs);
        const changes = obs.stop();
        const verification = verifyClick(changes, { navigating: this.unloading, targetEditable: description.editable });
        if (became !== undefined) verification.evidence.push(`the control changed to "${became.slice(0, LIMITS.elementTextLength)}" while it was pressed`);
        return { target: description, verification, changes };
      }
      case 'type': {
        const { element, description } = this.locator.locate(action.target);
        const watch = this.watchSubmits();
        const outcome = this.typer.type(element, action.text, { clear: action.clear !== false });
        if (!action.pressEnter) {
          await sleep(this.valueSettleMs);
          if (outcome.element.isConnected) outcome.value = readValue(outcome.element);
        }
        const implicit = watch.stop();
        let verification = withImplicitSubmit(verifyTyping(outcome.expected ?? action.text, outcome.value, outcome.mode), implicit, 'typing');
        let changes: PageChangeSummary | undefined;
        if (action.pressEnter) {
          const obs = this.observer.start(outcome.element, this.activity.habits());
          this.pressKey(outcome.element, 'Enter');
          await this.settle(obs);
          changes = obs.stop();
          const after = verifyClick(changes, { navigating: this.unloading });
          verification = { status: verification.status, evidence: [...verification.evidence, ...after.evidence.map((e) => `after Enter: ${e}`)] };
        }
        const result: PerformResult = { target: description, result: { valueLength: outcome.value.length, ...(implicit && { formSubmitted: true }) }, verification };
        if (changes) result.changes = changes;
        return result;
      }
      case 'pressKey': {
        const located = action.target ? this.locator.locate(action.target) : undefined;
        const el = located?.element ?? deepActiveElement(this.doc) ?? this.doc.body;
        const obs = this.observer.start(el, this.activity.habits());
        this.pressKey(el, action.key);
        await this.settle(obs);
        const changes = obs.stop();
        const v = verifyClick(changes, { navigating: this.unloading });
        const result: PerformResult = { verification: v.status === 'verified' ? v : { status: 'no_observable_change', evidence: [`${action.key} dispatched; no visible reaction`] }, changes };
        if (located) result.target = located.description;
        return result;
      }
      case 'scroll': {
        if (action.target) {
          const { element, description } = this.locator.locate(action.target);
          // With a direction: the list or panel it is in, once it is in view (#540).
          const inside = action.direction && (element === this.scroller.scrollerOf(element) || description.inViewport) ? this.scroller.scrollerOf(element) : null;
          if (inside) {
            const out = this.scroller.scroll(action.direction!, action.amount, inside);
            return { target: description, result: out, verification: verifyScroll(out.before, out.after, out.atBoundary) };
          }
          const out = this.scroller.scrollIntoView(element);
          const inView = this.inspector.describe(element).inViewport;
          return {
            target: description,
            result: out,
            verification: inView ? { status: 'verified', evidence: ['element is now in the viewport'] } : { status: 'failed', evidence: ['element is still outside the viewport'] },
          };
        }
        const out = this.scroller.scroll(action.direction ?? 'down', action.amount);
        return { result: out, verification: verifyScroll(out.before, out.after, out.atBoundary) };
      }
      case 'select': {
        const { element, description } = this.locator.locate(action.target);
        const watch = this.watchSubmits();
        let selection: ReturnType<FormController['select']>;
        let implicit: boolean;
        try {
          selection = this.forms.select(element, action.value);
          if (selection.changed && selection.verified) {
            await sleep(this.valueSettleMs);
            selection = { ...selection, ...this.forms.selected(element as HTMLSelectElement, selection.value, selection.label) };
          }
        } finally {
          implicit = watch.stop();
        }
        const { verified: matched, ...out } = selection;
        const verification: PerformResult['verification'] = matched ? { status: 'verified', evidence: [out.changed ? `selected "${out.label}"` : `"${out.label}" was already selected (nothing changed)`] } : { status: 'failed', evidence: [`selection is "${out.label}"`] };
        return { target: description, result: implicit ? { ...out, formSubmitted: true } : out, verification: withImplicitSubmit(verification, implicit, 'the change') };
      }
      case 'clickAt': {
        const hit = this.hitAt(action.x, action.y, action.expect);
        const obs = this.observer.start(hit, this.activity.habits());
        this.clicker.clickAt(hit, { x: action.x, y: action.y });
        await this.settle(obs);
        const changes = obs.stop();
        return { target: this.inspector.describe(hit), verification: verifyClick(changes, { navigating: this.unloading }), changes };
      }
      case 'check': {
        const { element, description } = this.locator.locate(action.target);
        const watch = this.watchSubmits();
        const out = this.forms.setChecked(element, action.checked);
        if (out.clicked) {
          await sleep(this.valueSettleMs);
          out.checked = this.forms.checked(element);
        }
        const implicit = watch.stop();
        return { target: description, result: implicit ? { ...out, formSubmitted: true } : out, verification: withImplicitSubmit(verifyState('checked', action.checked, out.checked), implicit, 'the change') };
      }
    }
  }

  /**
   * The element at a viewport point, provided the page is still the view the
   * point was chosen in (same document, scroll position and viewport size).
   * Descends into open shadow roots. Refuses frames: their content belongs to
   * another document, reached by frame-qualified refs instead (phase 4.3).
   */
  hitAt(x: number, y: number, expect: ClickAtAction['expect']): Element {
    const win = this.doc.defaultView ?? window;
    const changed: string[] = [];
    if (expect.documentId !== this.inspector.documentId) changed.push('the page was reloaded or replaced');
    if (Math.abs(Math.round(win.scrollX) - expect.scrollX) > 1 || Math.abs(Math.round(win.scrollY) - expect.scrollY) > 1) changed.push('the page was scrolled');
    if (win.innerWidth !== expect.viewportWidth || win.innerHeight !== expect.viewportHeight) changed.push('the window was resized');
    if (changed.length) throw new AgentError('STALE_REF', `The page changed since the screenshot (${changed.join(', ')}). Look at the page again before clicking a point.`, false);
    if (!(x >= 0 && y >= 0 && x < win.innerWidth && y < win.innerHeight)) throw new AgentError('INVALID_ACTION', `The point (${x}, ${y}) is outside the visible page.`);
    let el = this.doc.elementFromPoint(x, y);
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (!el) throw new AgentError('TARGET_NOT_FOUND', `Nothing is at (${x}, ${y}).`);
    const tag = el.tagName.toLowerCase();
    if (tag === 'iframe' || tag === 'frame') throw new AgentError('TARGET_NOT_INTERACTABLE', 'The point is inside an embedded frame. Act on its elements by their refs (f…:e…) from the snapshot; point clicks inside frames are not supported.', false);
    return el;
  }

  /**
   * #239: notes whether the page submitted a form while a state-setting action ran (a select whose change handler
   * calls requestSubmit, a toggle that is really a submit button, a change handler that submits). The submit itself is
   * the page's: it is reported, never hidden, so the agent does not present the step as a plain field change.
   */
  private watchSubmits(): { stop(): boolean } {
    let submitted = false;
    const onSubmit = () => {
      submitted = true;
    };
    this.doc.addEventListener('submit', onSubmit, true);
    return {
      stop: () => {
        this.doc.removeEventListener('submit', onSubmit, true);
        return submitted;
      },
    };
  }

  private pressKey(el: Element, key: string): void {
    const proceed = keyDown(el, key);
    // Emulate implicit form submission, which untrusted key events do not trigger.
    if (proceed && key.toLowerCase() === 'enter' && el instanceof HTMLInputElement) {
      const form = el.form;
      if (form) {
        if (typeof form.requestSubmit === 'function') form.requestSubmit();
        else form.submit();
      }
    }
    keyUp(el, key);
  }

  extractText(target: ElementTarget | undefined, maxLength: number = LIMITS.extractTextLength): { text: string; truncated: boolean } {
    const limit = Math.max(1, Math.min(maxLength, 200_000));
    const el = target ? this.locator.locate(target).element : this.doc.body;
    if (!el) return { text: '', truncated: false };
    const raw = renderedTextOf(el as HTMLElement);
    // Keep line structure but trim runs of blank lines.
    const text = raw.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return { text: text.slice(0, limit), truncated: text.length > limit };
  }

  async waitFor(c: WaitCondition, timeoutMs: number): Promise<{ satisfied: true; elapsedMs: number }> {
    const start = Date.now();
    const label = `waitFor ${c.kind}`;
    switch (c.kind) {
      case 'selector':
        await pollUntil(
          () => {
            let el: Element | null;
            try {
              el = this.doc.querySelector(c.selector) ?? queryAllDeep(this.doc, c.selector)[0] ?? null;
            } catch {
              throw new AgentError('INVALID_ACTION', `Invalid CSS selector: ${c.selector}`);
            }
            const state = c.state ?? 'visible';
            if (state === 'detached') return el ? undefined : true;
            if (state === 'attached') return el ? true : undefined;
            return el && isVisible(el) ? true : undefined;
          },
          { timeoutMs, label },
        );
        break;
      case 'text': {
        const wanted = collapse(c.text).toLowerCase();
        await pollUntil(() => (collapse(this.doc.body ? renderedTextOf(this.doc.body) : '').toLowerCase().includes(wanted) ? true : undefined), { timeoutMs, label });
        break;
      }
      case 'urlIncludes':
        await pollUntil(() => ((this.doc.location?.href ?? '').includes(c.value) ? true : undefined), { timeoutMs, label });
        break;
      case 'loadComplete':
        await pollUntil(() => (this.doc.readyState === 'complete' ? true : undefined), { timeoutMs, label });
        break;
      case 'idle': {
        const quiet = c.quietMs ?? 500;
        let last = Date.now();
        const mo = new MutationObserver(() => {
          last = Date.now();
        });
        mo.observe(this.doc, { subtree: true, childList: true, attributes: true, characterData: true });
        try {
          await pollUntil(() => (Date.now() - last >= quiet ? true : undefined), { timeoutMs, label, intervalMs: 50 });
        } finally {
          mo.disconnect();
        }
        break;
      }
    }
    return { satisfied: true, elapsedMs: Date.now() - start };
  }
}

/** Adds the evidence that the page submitted a form during the action (#239); the status is left to the caller. */
function withImplicitSubmit(v: PerformResult['verification'], submitted: boolean, during: string): PerformResult['verification'] {
  return submitted ? { status: v.status, evidence: [...v.evidence, `the page submitted a form during ${during} (implicit submit)`] } : v;
}
