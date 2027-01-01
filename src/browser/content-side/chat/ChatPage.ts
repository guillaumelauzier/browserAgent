import { AgentError } from '../../../shared/types/results';
import { BUILD_INFO } from '../../../shared/buildInfo';
import { normalizePostedText, postedFingerprint, promptFingerprint } from '../../../research/loop/dispatch';
import { conversationIdentity, matchesChatWritePage, sameConversation } from '../../../research/loop/identity';
import type { ChatConfirmResult, ChatInsertResult, ChatInspection, ChatSubmitResult } from '../../../shared/types/messages';
import { sleep } from '../../../shared/util/timeout';
import { accessibleName, collapse } from '../../dom/accessibility';
import { isDisabled, isEditable, isVisible, sensitiveFieldKind } from '../../dom/DOMInspector';
import { detectChallenge, inChallengeWidget } from '../../dom/challenge';
import { ClickController } from '../../interaction/ClickController';
import { TypingController } from '../../interaction/TypingController';
import { composerText, geminiPostedText, isProseMirrorComposer, matchesComposerText } from './composerText';
import {
  ALERT_HINT_RE,
  CHALLENGE_TEXT_RE,
  CHAT_SIGNAL_BOUNDS as BOUNDS,
  CONFIRM_OPTION_RE,
  findConfirmationRequest,
  findContextExhaustion,
  findInterruption,
  isDraftLengthNotice,
  LIMIT_HINT_RE,
  LOGIN_NAME_RE,
  MAX_INSPECTED_REPLY_CHARS,
  PPLX_QUOTA_RE,
  SEND_NAME_RE,
  START_RESEARCH_NAME_RE,
  STOP_NAME_RE,
} from '../../../research/orchestration/adapters/notices';
import { CHAT_PROFILES, type ChatPlatform, type ChatProfile } from './profiles';

const MARKER_RE = /bia-[0-9a-f]{12}/g;
const MAX_REPLY_CHARS = MAX_INSPECTED_REPLY_CHARS;

const TURN_EXCLUDED = '[hidden], [aria-hidden="true"], aside, nav, [role="complementary"], [role="navigation"], [role="dialog"], dialog, pre, code';
const MAX_SEMANTIC_TURNS = 80;
const MAX_SEMANTIC_ANCESTORS = 8;
const SPEAKER = 'h1.sr-only,h2.sr-only,h3.sr-only,h4.sr-only,h5.sr-only,h6.sr-only,[role="heading"].sr-only,[role="heading"][aria-label],:is(section,[role="group"],[role="region"],[role="listitem"])[aria-label],[data-message-role],[data-author-role]';
const MESSAGE_EDITOR = 'aside, nav, [role="complementary"], [role="navigation"], [role="dialog"], dialog, textarea, input, [contenteditable="true"], iframe, [aria-busy="true"], [inert]';
const CODE_CONTAINER = 'pre, [data-testid="code-block"] code, [role="code"][aria-multiline="true"]';
const HIDDEN_PROVIDER_UI = '[hidden], [aria-hidden="true"], [inert]';
const PROVIDER_CONTROL_EXCLUDED = `${HIDDEN_PROVIDER_UI}, nav, aside, [role="navigation"], [role="complementary"], dialog, [role="dialog"], [role="alertdialog"], [role="search"]`;
const PROVIDER_SEND_NAME = /^(?:send(?: message| prompt| query)?|submit(?: message| prompt| query)?|envoyer|senden|absenden|enviar)$/i;

const providerVisible = (el: Element) => !el.closest(HIDDEN_PROVIDER_UI) && isVisible(el);

const CHAT_TURN = '[data-testid^="conversation-turn-"]';
const STREAMING_TURN = '[aria-busy="true"], [data-is-streaming="true"], [data-state="streaming"]';

/** Layout classes, accessibility state and inactive branches are independent of text content. */
function readable(el: Element): boolean {
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const view = el.ownerDocument.defaultView;
  for (let node: Element | null = el; node; node = node.parentElement) {
    const style = view?.getComputedStyle(node);
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse') return false;
  }
  return true;
}

function speakerRole(el: Element): 'user' | 'assistant' | undefined {
  const role = el.getAttribute('data-message-role') ?? el.getAttribute('data-author-role');
  if (role === 'assistant' || role === 'user') return role;
  const name = collapse(el.getAttribute('aria-label') ?? (el.matches('.sr-only') ? el.textContent : ''));
  if (/^(?:ChatGPT said|ChatGPT response|ChatGPT answer|Assistant response|Assistant message|ChatGPT a dit|ChatGPT hat gesagt)\s*:?$/i.test(name)) return 'assistant';
  if (/^(?:You said|Your message|User message|Vous avez dit|Du hast gesagt)\s*:?$/i.test(name)) return 'user';
  return undefined;
}
type SemanticTurn = { role: 'user' | 'assistant'; body: Element; wrapper: Element };
type SemanticTurns = { turns: SemanticTurn[]; userAnchors: number; assistantAnchors: number; state: 'not_applicable' | 'no_landmark' | 'no_controls' | 'ambiguous' | 'recognized' };


/** Provider-rendered history and notices can collapse whitespace. Composer verification uses plain text. */
const norm = collapse;

export interface ChatPageOptions {
  /** How long `submit` watches the page for proof that the message was sent. */
  submitConfirmMs?: number;
  /** Bounded time for the provider to enable Send after verified insertion. */
  sendReadyMs?: number;
  /**
   * Called once when an armed reply has settled (#174): nothing is being
   * written and the page has been quiet for the armed time. It only lets the
   * research loop read the page sooner; it never decides that a reply finished.
   */
  onSettled?: () => void;
}

/** An armed settle report lapses after this long (re-armed by the loop's next read). */
const SETTLE_ARM_MAX_MS = 30 * 60_000;

/**
 * Reads and operates one AI chat conversation page (Milestone 7). Runs in the
 * content script. It never navigates, never opens a new chat and never
 * touches anything but the composer and its Send button. A sign-in page,
 * CAPTCHA or error banner is reported to the background, which stops and
 * asks the user.
 */
export class ChatPage {
  private readonly typer = new TypingController();
  private inserting = false;
  private submitting = false;
  private coordinatorDraft?: { address: string; history: string };
  private readonly clicker = new ClickController();
  private lastMutation = Date.now();
  private observer: MutationObserver | null = null;
  /** The confirmation container the last inspection reported (Milestone 03, #33); only `confirm` uses it. */
  private confirmBox: Element | null = null;
  /** Ephemeral, refreshed before inspecting or operating the composer. Never persisted. */
  private layoutCounts?: Pick<NonNullable<ChatInspection['readDiagnostic']>, 'speakerLabels' | 'copyControls' | 'responseActions' | 'codeContainers'>;
  private semantic: SemanticTurns = { turns: [], userAnchors: 0, assistantAnchors: 0, state: 'not_applicable' };
  private settle: { platform: ChatPlatform; quietMs: number; until: number; timer?: ReturnType<typeof setTimeout> } | null = null;

  constructor(
    private readonly doc: Document = document,
    private readonly opts: ChatPageOptions = {},
  ) {}

  /** Starts watching the page so `quietMs` can tell whether a reply is still being written. */
  private watch(): void {
    if (this.observer || !this.doc.documentElement) return;
    // Quiet time counts from when the page is first watched, never from before (#174).
    this.lastMutation = Date.now();
    this.observer = new MutationObserver(() => {
      this.lastMutation = Date.now();
      if (this.settle) this.scheduleSettle(this.settle.quietMs);
    });
    this.observer.observe(this.doc.documentElement, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-busy', 'aria-hidden', 'hidden', 'inert', 'class', 'style', 'data-state', 'data-is-streaming', 'data-message-author-role', 'data-turn'] });
  }

  /** Arms (or re-arms) a single settle report for the reply being waited for. */
  private armSettle(platform: ChatPlatform, quietMs: number): void {
    if (!this.opts.onSettled || !(quietMs > 0)) return;
    const quiet = Math.min(Math.max(quietMs, 250), 60_000);
    const fresh = !this.settle;
    this.settle = { ...(this.settle ?? {}), platform, quietMs: quiet, until: Date.now() + SETTLE_ARM_MAX_MS };
    if (fresh) this.scheduleSettle(Math.max(0, quiet - (Date.now() - this.lastMutation)));
  }

  private scheduleSettle(ms: number): void {
    const s = this.settle;
    if (!s) return;
    if (s.timer !== undefined) clearTimeout(s.timer);
    s.timer = setTimeout(() => this.checkSettle(), ms);
  }

  private checkSettle(): void {
    const s = this.settle;
    if (!s) return;
    s.timer = undefined;
    if (Date.now() > s.until) {
      this.settle = null;
      return;
    }
    const quietFor = Date.now() - this.lastMutation;
    if (quietFor < s.quietMs) return this.scheduleSettle(s.quietMs - quietFor);
    // Still writing (a spinner without DOM changes): look again later.
    if (this.stopButton(CHAT_PROFILES[s.platform])) return this.scheduleSettle(s.quietMs);
    this.settle = null;
    try {
      this.opts.onSettled?.();
    } catch {
      /* the extension context may be gone */
    }
  }

  private first(selectors: string[], allowed: (el: Element) => boolean = () => true): Element | undefined {
    for (const s of selectors) {
      let els: Element[];
      try {
        els = Array.from(this.doc.querySelectorAll(s));
      } catch {
        continue;
      }
      const el = els.find((e) => isVisible(e) && allowed(e));
      if (el) return el;
    }
    return undefined;
  }

  private all(selectors: string[]): Element[] {
    for (const s of selectors) {
      try {
        const els = Array.from(this.doc.querySelectorAll(s));
        // Nested matches (a message wrapper containing a matching child) count once.
        const top = els.filter((e) => !els.some((o) => o !== e && o.contains(e)));
        if (top.length) return top;
      } catch {
        /* invalid selector on this engine */
      }
    }
    return [];
  }

  /**
   * Combine the primary role markers and alternate, explicitly role-labelled
   * conversation turns in DOM order. Mixed layouts can occur in one history.
   * Prefer the inner primary message when both describe the same turn.
   */
  private explicitMessages(p: ChatProfile, role: 'user' | 'assistant'): Element[] {
    if (p.researcher) {
      const selectors = [...(role === 'user' ? p.userMessages : p.assistantMessages), ...(p.turnMessages?.[role] ?? [])];
      const opposite = role === 'user' ? p.assistantMessages : [...p.userMessages, ...(p.turnMessages?.user ?? [])];
      const visible = Array.from(this.doc.querySelectorAll(selectors.join(','))).filter((el) =>
        providerVisible(el) && !el.closest(TURN_EXCLUDED) && !el.parentElement?.closest(opposite.join(',')));
      return visible.filter((el) => !visible.some((other) => other !== el && other.contains(el)));
    }
    const coordinator = p === CHAT_PROFILES.chatgpt;
    const eligible = (el: Element) => !coordinator || (readable(el) && !el.closest(TURN_EXCLUDED + ', textarea, input, [contenteditable="true"], iframe') &&
      !el.parentElement?.closest('[data-message-author-role]') &&
      (!el.closest('[data-turn="user"], [data-turn="assistant"]') || el.closest('[data-turn="user"], [data-turn="assistant"]')?.getAttribute('data-turn') === role));
    const primary = this.all(role === 'user' ? p.userMessages : p.assistantMessages).filter(eligible);
    const alternate = p.turnMessages?.[role];
    if (!alternate) return primary;
    const turns = this.all(alternate).filter((turn) => eligible(turn) &&
      !turn.closest('[hidden], [aria-hidden="true"], aside, nav, [role="complementary"], [role="navigation"], [role="dialog"]') &&
      !(coordinator && [...turn.querySelectorAll('[data-message-author-role]')].some(body =>
        readable(body) && body.getAttribute('data-message-author-role') !== role && !body.closest('pre, code'))) &&
      // A quoted/example query inside a Perplexity answer is not a user turn.
      !(p === CHAT_PROFILES.perplexity && role === 'user' && p.assistantMessages.some(s => !!turn.closest(s))) &&
      !primary.some((message) => turn.contains(message) || message.contains(turn)));
    return [...primary, ...turns].sort((a, b) =>
      a === b ? 0 : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  }

  /**
   * Recover a single transcript from provider speaker labels and turn
   * controls. Older registered turns can retain their explicit role when
   * newer turns use this layout. Position checks the order of independently
   * identified authors.
   */
  private semanticTurns(p: ChatProfile, explicit: ReadonlyMap<Element, SemanticTurn['role']>): SemanticTurns {
    const result: SemanticTurns = { turns: [], userAnchors: 0, assistantAnchors: 0, state: 'not_applicable' };
    const a = p.semanticActions;
    if (!a) return result;
    this.layoutCounts = undefined;
    const mains = Array.from(this.doc.querySelectorAll('main, [role="main"]')).filter((m) => !m.closest(TURN_EXCLUDED));
    const outer = mains.filter((m) => !mains.some((other) => other !== m && other.contains(m)));
    if (outer.length !== 1) return { ...result, state: 'no_landmark' };
    const main = outer[0]!;
    // A provider may reveal a real turn toolbar only on hover; opacity:0
    // is not a reason to discard read-only role evidence. Detached, collapsed,
    // aria-hidden or display/visibility-hidden controls are still excluded.
    const mounted = (el: Element) => {
      if (el.closest(TURN_EXCLUDED)) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
        if (node === main) break;
      }
      return true;
    };
    // Prefer provider IDs and labelled controls. Some button variants expose
    // their names through aria-labelledby or a screen-reader-only span.
    const names = new Map<string, RegExp>([
      [a.good, /^(?:good response|good answer|like response|thumbs up|helpful|like|give positive feedback|positive feedback|upvote response|bonne réponse|gute antwort)$/i],
      [a.bad, /^(?:bad response|bad answer|dislike response|thumbs down|not helpful|dislike|give negative feedback|negative feedback|downvote response|mauvaise réponse|schlechte antwort)$/i],
      [a.copy, /^copy(?: message| response)?$/i], [a.edit, /^edit (?:message|prompt)$/i],
      [a.audio, /^read aloud$/i], [a.regenerate, /^(?:regenerate|retry) response$/i], [a.responseCopy, /^copy response$/i],
    ]);
    const buttons = Array.from(main.querySelectorAll('button, [role="button"]')).filter(el => !el.closest(TURN_EXCLUDED));
    if (buttons.length > 1000) return { ...result, state: 'ambiguous' };
    const cache = new Map<string, Element[]>();
    const labels = buttons.map(el => accessibleName(el) || collapse(el.getAttribute('data-tooltip') ?? el.getAttribute('data-tooltip-content')));
    const controls = (root: Element, selector: string) => {
      let matches = cache.get(selector);
      if (!matches) {
        const name = names.get(selector);
        matches = buttons.filter((el, i) => (el.matches(selector) || name?.test(labels[i]!)) && mounted(el));
        cache.set(selector, matches);
      }
      return root === main ? matches : matches.filter(el => root.contains(el));
    };
    const edits = controls(main, a.edit);
    // Rating controls and response-specific controls can coexist in one
    // history. Match complete pairs locally, never across turn boundaries.
    const goods = controls(main, a.good);
    const bads = controls(main, a.bad);
    const copies = controls(main, a.copy);
    const responseCopies = controls(main, a.responseCopy);
    const audio = controls(main, a.audio);
    const regenerate = controls(main, a.regenerate);
    // This layout exposes speaker names to assistive technology but omits
    // articles, markdown classes and rating buttons. Resolve each speaker
    // inside its own turn, independently of user-provided prompt content.
    const speakers = Array.from(main.querySelectorAll(SPEAKER)).filter(el =>
      !el.closest(TURN_EXCLUDED + ', [contenteditable="true"], form, [inert]') && speakerRole(el) && mounted(el));
    const responseActions = buttons.filter((el, i) =>
      /^(?:share response|share answer|more response actions|response options|copy answer|copy assistant message)$/i.test(labels[i]!) && mounted(el));
    const anchors = [...edits, ...goods, ...bads, ...responseCopies, ...audio, ...regenerate];
    result.userAnchors = edits.length;
    result.assistantAnchors = Math.max(goods.length, responseCopies.length);
    this.layoutCounts = { speakerLabels: speakers.length, copyControls: copies.length,
      responseActions: responseActions.length, codeContainers: main.querySelectorAll(CODE_CONTAINER).length };
    if (!anchors.length && !speakers.length && !responseActions.length && !explicit.size) return { ...result, state: 'no_controls' };
    const ambiguous = (): SemanticTurns => ({ ...result, turns: [], state: 'ambiguous' });
    // Copy response is also Copy. All other roles must use distinct elements.
    if (speakers.length > MAX_SEMANTIC_TURNS || explicit.size > MAX_SEMANTIC_TURNS ||
        (!edits.length && !speakers.length && !explicit.size) || goods.length !== bads.length ||
        edits.length + result.assistantAnchors > MAX_SEMANTIC_TURNS ||
        new Set(anchors).size !== anchors.length ||
        copies.some(el => anchors.includes(el) && !responseCopies.includes(el))) return ambiguous();
    // Include visible control-only/attachment siblings, not only text.
    const meaningful = (el: Element) => readable(el) && (!!collapse(el.textContent) || !!el.matches('pre, img, canvas, video, iframe, button, [role="button"], [contenteditable="true"], textarea, input') ||
      !!el.querySelector('pre, img, canvas, video, iframe, button, [role="button"], [contenteditable="true"], textarea, input'));
    const rawText = (el: Element) => Array.from(el.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && !!collapse(node.textContent));
    const turns: SemanticTurn[] = [];
    // A speaker marker must be the leading accessibility heading or the
    // label of the turn itself. A heading in prose, example, sidebar or
    // quoted message cannot confer authorship on a surrounding block.
    const authorAt = (wrapper: Element) => {
      const markers = speakers.filter(el => wrapper.contains(el));
      if (markers.length !== 1) return undefined;
      const marker = markers[0]!;
      if (marker !== wrapper && (wrapper.firstElementChild !== marker || !marker.matches('.sr-only,[role="heading"]'))) return undefined;
      return speakerRole(marker);
    };
    const paired = (wrapper: Element, role: SemanticTurn['role']): SemanticTurn | undefined => {
      if (wrapper.closest(TURN_EXCLUDED) || wrapper.matches(MESSAGE_EDITOR) || rawText(wrapper) || !mounted(wrapper)) return;
      const declared = wrapper.getAttribute('data-turn');
      if ((declared === 'user' || declared === 'assistant') && declared !== role) return;
      const speaker = authorAt(wrapper);
      if (speakers.some(el => wrapper.contains(el)) && speaker !== role) return;
      let children = Array.from(wrapper.children).filter(el => meaningful(el) && !speakers.includes(el));
      const labelled = [...explicit.keys()].filter(el => wrapper.contains(el));
      if (labelled.length > 1 || labelled.some(el => explicit.get(el) !== role)) return;
      if (wrapper.matches(CHAT_TURN) && children.length === 1 &&
          ![...anchors, ...responseActions].some(el => children[0]!.contains(el))) {
        const content = children[0]!;
        const body = labelled[0] ?? (speaker === role ? content : undefined);
        if (body && (body === wrapper || content.contains(body)) && mounted(body) &&
            !content.matches(MESSAGE_EDITOR) && !content.querySelector(MESSAGE_EDITOR) && collapse(body.textContent)) {
          return { role, body, wrapper };
        }
      }
      // Layout-only wrappers are common around the body + action row. Never
      // cross a text node, nested author, editable region or auxiliary pane.
      for (let depth = 0; children.length === 1 && depth < MAX_SEMANTIC_ANCESTORS; depth++) {
        const child = children[0]!;
        if (rawText(child) || child.matches(MESSAGE_EDITOR) || child.closest(TURN_EXCLUDED) || !mounted(child)) return;
        children = Array.from(child.children).filter(meaningful);
      }
      if (children.length !== 2) return;
      const [body, bar] = children as [Element, Element];
      if (!mounted(body) || !collapse(body.textContent) || body.matches(MESSAGE_EDITOR) || body.querySelector(MESSAGE_EDITOR) ||
          body.querySelector('[hidden], [aria-hidden="true"] pre, [aria-hidden="true"] code, pre[aria-hidden="true"], code[aria-hidden="true"]') ||
          bar.matches(MESSAGE_EDITOR) || bar.querySelector(MESSAGE_EDITOR + ', pre, code') ||
          body.querySelector('[data-testid="copy-turn-action-button"]') ||
          anchors.some(el => body.contains(el)) || responseActions.some(el => body.contains(el))) return;
      const actions = (xs: Element[]) => xs.filter(el => bar.contains(el));
      const copy = actions(copies);
      const edit = actions(edits);
      const special = actions(responseActions);
      const assistantActionsWithoutCopy = role === 'assistant' && copy.length === 0 && special.length >= 2 &&
        new Set(special.map(el => accessibleName(el).toLowerCase())).size >= 2;
      if ((!assistantActionsWithoutCopy && copy.length !== 1) || (copy[0] && copy[0] === edit[0]) || actions(goods).length !== actions(bads).length ||
          actions(goods).length > 1 || actions(audio).length > 1 || actions(regenerate).length > 1) return;
      if (role === 'user') {
        if ((!speaker && edit.length !== 1) || special.length || actions(anchors).length !== edit.length) return;
      } else {
        if (edit.length || (speaker !== 'assistant' && !actions(goods).length &&
          !(actions(responseCopies).length && (actions(audio).length || actions(regenerate).length)) &&
          !special.some(el => el !== copy[0]))) return;
      }
      return { role, body, wrapper };
    };
    if (speakers.length || responseActions.length || explicit.size) {
      // Only one linear transcript is allowed. Check every sibling, even
      // when the latest user message has no answer or an unknown tail.
      const seed = edits[0] ?? speakers[0] ?? explicit.keys().next().value;
      for (let depth = 0, branch: Element | null | undefined = seed; branch && branch !== main && depth < MAX_SEMANTIC_ANCESTORS; depth++, branch = branch.parentElement) {
        const list = branch.parentElement;
        if (!list || rawText(list) || !edits.every(el => list.contains(el))) continue;
        const wrappers = Array.from(list.children).filter(meaningful);
        if (!wrappers.length || wrappers.length > MAX_SEMANTIC_TURNS || !wrappers.some(wrapper => wrapper.contains(seed!))) continue;
        const candidates = wrappers.map((wrapper, i) => paired(wrapper, i % 2 ? 'assistant' : 'user'));
        if (!candidates.every((t): t is SemanticTurn => !!t)) continue;
        if ([...anchors, ...speakers, ...responseActions].some(el => !list.contains(el))) return ambiguous();
        turns.push(...candidates);
        break;
      }
      if (!turns.length) return ambiguous();
    }
    if (!turns.length) {
      const matched = new Set<Element>();
      for (const anchor of [...edits, ...goods, ...responseCopies]) {
        if (matched.has(anchor)) continue; // already counted with the ratings
        if (turns.length >= MAX_SEMANTIC_TURNS) return ambiguous();
        const role = edits.includes(anchor) ? 'user' : 'assistant';
        let toolbar: Element | undefined;
        let ancestor = anchor.parentElement;
        for (let depth = 0; ancestor && ancestor !== main && depth < MAX_SEMANTIC_ANCESTORS; depth++, ancestor = ancestor.parentElement) {
          const edit = controls(ancestor, a.edit).length;
          const good = controls(ancestor, a.good).length;
          const bad = controls(ancestor, a.bad).length;
          const copy = controls(ancestor, a.copy).length;
          const response = controls(ancestor, a.responseCopy).length;
          const read = controls(ancestor, a.audio).length;
          const retry = controls(ancestor, a.regenerate).length;
          if (edit > 1 || good > 1 || bad > 1 || copy > 1 || read > 1 || retry > 1 ||
              (role === 'user' ? good || bad || response || read || retry : edit)) break;
          // A partial rating pair is never repaired with another action.
          const assistantPair = good || bad ? good === 1 && bad === 1 : response === 1 && !!(read || retry);
          if (copy === 1 && (role === 'user' ? edit === 1 : assistantPair)) {
            if (!ancestor.querySelector('pre, textarea, input, [contenteditable="true"]')) toolbar = ancestor;
            break;
          }
        }
        if (!toolbar) return ambiguous();
        for (const action of anchors) if (toolbar.contains(action)) matched.add(action);

        // Find exactly one substantive body immediately before the action
        // cluster, allowing only empty layout wrappers. Do not climb through
        // other meaningful content or the main landmark.
        let branch = toolbar;
        let turn: SemanticTurn | undefined;
        for (let depth = 0; depth < MAX_SEMANTIC_ANCESTORS; depth++) {
          const wrapper = branch.parentElement;
          if (!wrapper || wrapper === main || wrapper.closest(TURN_EXCLUDED) || rawText(wrapper)) break;
          const siblings = Array.from(wrapper.children);
          const idx = siblings.indexOf(branch);
          const before = siblings.slice(0, idx).filter(meaningful);
          const after = siblings.slice(idx + 1).filter(meaningful);
          if (after.length || before.length > 1) break;
          if (before.length === 1) {
            const body = before[0]!;
            // No auxiliary pane, embedded editor, or another turn's controls.
            if (!collapse(body.textContent) || body.closest(TURN_EXCLUDED) || body.querySelector('[hidden] pre, [aria-hidden="true"] pre, pre[hidden], pre[aria-hidden="true"], aside, nav, [role="complementary"], [role="navigation"], [role="dialog"], dialog, textarea, input, [contenteditable="true"], iframe') ||
                anchors.some((other) => body.contains(other)) ||
                anchors.some((other) => wrapper.contains(other) && !toolbar!.contains(other))) break;
            turn = { role, body, wrapper };
            break;
          }
          branch = wrapper;
        }
        if (!turn) return ambiguous();
        turns.push(turn);
      }

      if (matched.size !== anchors.length) return ambiguous();
    }
    result.assistantAnchors = turns.filter(t => t.role === 'assistant').length;
    turns.sort((x, y) => precedes(x.wrapper, y.wrapper) ? -1 : 1);
    // All detected turns must be siblings belonging to one conversation
    // list. Reject a hidden/virtualized fragment with a skipped or unlabelled
    // substantive sibling, duplicated controls, or nonalternating roles.
    const list = turns[0]?.wrapper.parentElement;
    if (!list || rawText(list) || turns.some((t, i) => t.wrapper.parentElement !== list || t.role !== (i % 2 ? 'assistant' : 'user'))) return ambiguous();
    const wrappers = Array.from(list.children).filter(meaningful);
    if (wrappers.length !== turns.length || wrappers.some((wrapper, i) => wrapper !== turns[i]?.wrapper)) return ambiguous();

    // The recognized list cannot be an earlier transcript nested before a
    // newer, unrecognized answer. Only the single identified composer region
    // may follow it on the path to main (empty layout siblings are fine).
    let composerRegions = 0;
    for (let branch = list; branch !== main; ) {
      const parent = branch.parentElement;
      if (!parent || rawText(parent)) return ambiguous();
      const siblings = Array.from(parent.children);
      for (const after of siblings.slice(siblings.indexOf(branch) + 1).filter(meaningful)) {
        const containsComposer = p.composer.some((selector) => after.matches(selector) || !!after.querySelector(selector));
        if (!containsComposer || after.querySelector('pre') || anchors.some((anchor) => after.contains(anchor)) || ++composerRegions > 1) return ambiguous();
      }
      branch = parent;
    }
    return { ...result, turns, state: 'recognized' };
  }

  private conversationMessages(p: ChatProfile): { users: Element[]; assistants: Element[] } {
    const users = this.explicitMessages(p, 'user');
    const assistants = this.explicitMessages(p, 'assistant');
    const explicit = new Map<Element, SemanticTurn['role']>([
      ...users.map((el) => [el, 'user'] as const),
      ...assistants.map((el) => [el, 'assistant'] as const),
    ]);
    const wrappers = p === CHAT_PROFILES.chatgpt ? [...this.doc.querySelectorAll(CHAT_TURN)].filter(el => readable(el) && !el.closest(TURN_EXCLUDED) &&
      !el.parentElement?.closest('[data-message-author-role]')) : [];
    const knownWrapper = (el: Element) => [...explicit.keys()].some(message => el.contains(message) || message.contains(el));
    this.semantic = explicit.size && !wrappers.some(wrapper => !knownWrapper(wrapper))
      ? { turns: [], userAnchors: 0, assistantAnchors: 0, state: 'not_applicable' }
      : p.semanticActions ? this.semanticTurns(p, explicit) : { turns: [], userAnchors: 0, assistantAnchors: 0, state: 'not_applicable' };
    if ([...explicit].some(([message, role]) => !this.semantic.turns.some(t => t.wrapper.contains(message) && t.role === role))) {
      this.semantic.turns = [];
    }
    const unknownTail = wrappers.some(wrapper => !knownWrapper(wrapper) && assistants.every(message => !precedes(wrapper, message)));
    return this.semantic.turns.length
      ? { users: this.semantic.turns.filter((t) => t.role === 'user').map((t) => t.body), assistants: this.semantic.turns.filter((t) => t.role === 'assistant').map((t) => t.body) }
      : { users, assistants: unknownTail ? [] : assistants };
  }

  /**
   * Alternate wrappers may include auxiliary panels, action labels or tool
   * output. Only a unique explicitly recognized response body is eligible
   * for adoption or extraction; an ambiguous wrapper supplies no reply.
   */
  private replyRoot(p: ChatProfile, el: Element): Element | undefined {
    if (!p.turnMessages?.assistant.some((selector) => el.matches(selector)) ||
        p.assistantMessages.some((selector) => el.matches(selector))) return el;
    const parts = (p.responseBody ?? []).flatMap((selector) => Array.from(el.querySelectorAll(selector)));
    const outer = [...new Set(parts)].filter((part) =>
      !part.closest('[hidden], [aria-hidden="true"], aside, nav, [role="complementary"], [role="navigation"], [role="dialog"]') &&
      !parts.some((other) => other !== part && other.contains(part)));
    return outer.length === 1 ? outer[0] : undefined;
  }

  private buttonNamed(re: RegExp, p?: ChatProfile): HTMLElement | undefined {
    return Array.from(this.doc.querySelectorAll('button, [role="button"]')).find((b) => isVisible(b) && re.test(accessibleName(b)) && !(p && this.inMessage(b, p)) && !inChallengeWidget(b)) as HTMLElement | undefined;
  }

  /**
   * Whether an element sits inside a message of the conversation (an inline
   * edit box with its own Send, a quoted form in a reply). The semantic
   * fallbacks never pick those: only the page's own composer is typed into.
   */
  private inMessage(el: Element, p: ChatProfile): boolean {
    if (this.semantic.turns.some((t) => t.wrapper.isConnected && t.wrapper.contains(el))) return true;
    for (const s of [...p.userMessages, ...p.assistantMessages, ...(p.turnMessages?.user ?? []), ...(p.turnMessages?.assistant ?? [])]) {
      try {
        if (el.closest(s)) return true;
      } catch {
        /* invalid selector on this engine */
      }
    }
    return false;
  }

  private composer(p: ChatProfile): Element | undefined {
    if (p.researcher) {
      const eligible = (el: Element) =>
        providerVisible(el) && !el.closest(PROVIDER_CONTROL_EXCLUDED) && isEditable(el) && !isDisabled(el) &&
        el.getAttribute('aria-readonly') !== 'true' && !sensitiveFieldKind(el) && !this.inMessage(el, p) && !inChallengeWidget(el);
      const known = Array.from(this.doc.querySelectorAll(p.composer.join(','))).filter(eligible);
      if (known.length) return known.length === 1 ? known[0] : undefined;
      // Generic inputs only qualify inside a composer carrier with its own Send.
      // Body-wide textboxes can be search, inline editors, or account forms.
      const scoped = Array.from(this.doc.querySelectorAll('textarea,[role="textbox"][contenteditable="true"]'))
        .filter((el) => eligible(el) &&
          (!!el.closest(p.researcher!.composerScope) ||
            (p === CHAT_PROFILES.perplexity && !!el.closest('form') &&
              /^(?:ask (?:a follow-up|anything|perplexity)|follow-up question)\b/i.test(accessibleName(el)))) &&
          !!this.researcherSend(p, el));
      return scoped.length === 1 ? scoped[0] : undefined;
    }
    return this.first([...p.composer, '[role="textbox"][contenteditable="true"]', 'div[contenteditable="true"]', 'textarea'],
      (el) => isEditable(el) && !sensitiveFieldKind(el) && !this.inMessage(el, p) && !inChallengeWidget(el));
  }

  private researcherSend(p: ChatProfile, composer: Element): HTMLElement | undefined {
    // Providers can put the editor in a nested form and its Send in the
    // surrounding input area. Keep both within the same identified carrier.
    const scope = composer.closest(p.researcher!.composerScope) ?? composer.closest('form') ?? this.doc;
    const candidates = Array.from(scope.querySelectorAll<HTMLElement>(`${p.send.join(',')},button,[role="button"]`))
      .filter((el) => providerVisible(el) && !el.closest(PROVIDER_CONTROL_EXCLUDED) &&
        !this.inMessage(el, p) && !inChallengeWidget(el) &&
        !STOP_NAME_RE.test(accessibleName(el)) && (el.matches(p.send.join(',')) || PROVIDER_SEND_NAME.test(accessibleName(el))));
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private sendButton(p: ChatProfile, composer?: Element): HTMLElement | undefined {
    if (p.researcher) return composer && this.researcherSend(p, composer);
    return (this.first(p.send, (el) => !this.inMessage(el, p) && !inChallengeWidget(el) && !STOP_NAME_RE.test(accessibleName(el))) as HTMLElement | undefined) ?? this.buttonNamed(SEND_NAME_RE, p);
  }

  private stopButton(p: ChatProfile): Element | undefined {
    const stop = this.first(p.stop, (el) => !this.inMessage(el, p) && !inChallengeWidget(el) &&
      (!p.researcher || !el.closest(PROVIDER_CONTROL_EXCLUDED)));
    if (stop || !p.researcher) return stop ?? this.buttonNamed(STOP_NAME_RE, p);
    return this.first(['button, [role="button"]'], (el) => !el.closest(PROVIDER_CONTROL_EXCLUDED) &&
      !this.inMessage(el, p) && !inChallengeWidget(el) && STOP_NAME_RE.test(accessibleName(el)));
  }

  /**
   * Sign-in, challenge and error banners. The profile's sign-in markers mean
   * signed out even when a message box is shown (signed-out ChatGPT and
   * Perplexity still offer one); a bare "Log in" button counts only without
   * one. A banner naming a full conversation is an error, never a usage limit,
   * even when it says "limit" (the engine cools usage limits down; a full
   * conversation needs a rollover, #31).
   */
  private blocker(p: ChatProfile, composerFound: boolean, lastUser?: Element): ChatInspection['blocker'] {
    const captcha = { kind: 'captcha' as const, message: 'Human verification required: the site is showing a verification check (CAPTCHA). Complete it yourself; BrowserAgent never interacts with it.' };
    // The shared detector (#157) adds Turnstile, reCAPTCHA and hCaptcha widgets and interstitial pages; invisible markers never count.
    if (detectChallenge(this.doc)?.blocking) return captcha;
    if (p.researcher && this.first(['dialog[open]', '[role="dialog"]', '[role="alertdialog"]'], (el) =>
      providerVisible(el) && !this.inMessage(el, p) &&
      [accessibleName(el), ...Array.from(el.querySelectorAll('h1,h2,h3,[role="heading"]'))
        .filter(providerVisible).map((heading) => collapse(heading.textContent))]
        .some((label) => label.length <= 180 && CHALLENGE_TEXT_RE.test(label)))) return captcha;
    if (!composerFound && !p.researcher) {
      const text = collapse(this.doc.body?.textContent);
      // Some short interstitials expose only the response field or a localized notice.
      if (text.length < 3_000 && (this.doc.querySelector('input[name="cf-turnstile-response"]') || CHALLENGE_TEXT_RE.test(text))) return captcha;
    }
    if (p.researcher && !composerFound && !lastUser && this.first(['main p, main h1, body > p, body > h1, [role="alert"]'], (el) => {
      const notice = collapse(el.textContent);
      return providerVisible(el) && notice.length <= 180 && !this.inMessage(el, p) && CHALLENGE_TEXT_RE.test(notice) &&
        collapse(this.doc.body?.textContent).length < 800;
    })) return captcha;
    const signedOut = { kind: 'login' as const, message: 'You are signed out of this site. Sign in, then resume.' };
    if (this.first(p.login, (el) => !p.researcher || (providerVisible(el) && !this.inMessage(el, p)))) return signedOut;
    if (!composerFound && this.buttonNamed(LOGIN_NAME_RE)) return signedOut;
    if (p.researcher && this.first(['[role="alert"], [role="alertdialog"]'], (el) =>
      providerVisible(el) && !this.inMessage(el, p) &&
      /^(?:your (?:sign-in|session) (?:has )?expired|please sign in (?:again|to continue))\b/i.test(collapse(el.textContent)))) return signedOut;
    if (this.conflictingConversation(p)) {
      return { kind: 'error', message: '[PROVIDER_THREAD_CONFLICT] The selected conversation disagrees with the tab address. Open the assigned conversation again.' };
    }
    const current = (el: Element) => !p.researcher || (providerVisible(el) && this.currentProviderSignal(p, el, lastUser));
    const perplexityQuota = (text: string) => p === CHAT_PROFILES.perplexity && PPLX_QUOTA_RE.test(text);
    const err = this.first(p.errors, current) ?? Array.from(this.doc.querySelectorAll('[role="alert"]')).find((e) =>
      isVisible(e) && current(e) && (ALERT_HINT_RE.test(e.textContent ?? '') || perplexityQuota(collapse(e.textContent))));
    if (err) {
      const text = collapse(err.textContent).slice(0, 300) || 'The site shows an error.';
      return { kind: !isDraftLengthNotice(text) && !findContextExhaustion(text) && (LIMIT_HINT_RE.test(text) || perplexityQuota(text)) ? 'rate_limit' : 'error', message: text };
    }
    return undefined;
  }

  /**
   * Deep-research status, read only. A visible "Start research" button counts
   * as a plan waiting for approval even when the profile's markup changed;
   * it is reported, never clicked.
   */
  private currentProviderSignal(p: ChatProfile, el: Element, lastUser?: Element): boolean {
    if (el.closest(`${HIDDEN_PROVIDER_UI}, nav, aside, [role="navigation"], [role="complementary"], pre, code`)) return false;
    const { userMessages, assistantMessages, turnMessages, turn } = p;
    if (el.closest([...userMessages, ...(turnMessages?.user ?? [])].join(','))) return false;
    const owner = el.closest([...assistantMessages, ...(turn ?? [])].join(','));
    return !lastUser || !owner || owner.contains(lastUser) || precedes(lastUser, owner);
  }

  private conflictingConversation(p: ChatProfile): boolean {
    const url = this.doc.location.href;
    const identity = conversationIdentity(url);
    if (!p.researcher || !identity) return false;
    return Array.from(this.doc.querySelectorAll<HTMLAnchorElement>(p.researcher.selectedConversation)).some((el) =>
      providerVisible(el) && conversationIdentity(el.href)?.platform === identity.platform && !sameConversation(el.href, url));
  }

  private providerStreaming(p: ChatProfile, latest?: Element): boolean {
    if (!p.researcher || !latest) return false;
    const selector = p.researcher.streaming;
    const scope = latest.closest(p.turn?.join(',') || 'main') ?? latest;
    return !!scope.closest(selector) || [...scope.querySelectorAll(selector)].some((el) =>
      providerVisible(el) && (!p.researcher!.replyExtras || !el.closest(p.researcher!.replyExtras)));
  }

  private research(p: ChatProfile, lastUser?: Element): ChatInspection['research'] {
    const r = p.research;
    const text = (el: Element) => collapse(el.textContent).slice(0, 500);
    const current = (el: Element) => !p.researcher || (providerVisible(el) && this.currentProviderSignal(p, el, lastUser));
    // Gemini can display an unapproved plan while a newer question is still
    // waiting. Only a later visible exchange proves that the old plan is history.
    const activePlan = (el: Element) => current(el) || (p === CHAT_PROFILES.gemini && !!lastUser &&
      !!el.closest('model-response, .model-response-text') && !el.closest(TURN_EXCLUDED) && providerVisible(el) &&
      !this.first(p.assistantMessages, (res) => providerVisible(res) && precedes(lastUser, res)));
    const running = r && this.first(r.running, current);
    if (running) return { state: 'running', text: text(running) };
    const done = r && this.first(r.done, current);
    const plan = (r && this.first(r.plan, (el) => activePlan(el) &&
      (!done || el.getAttribute('data-state') === 'awaiting-approval' || [...el.querySelectorAll('button,[role="button"]')].some((button) =>
        providerVisible(button) && !isDisabled(button) && START_RESEARCH_NAME_RE.test(accessibleName(button)))))) ??
      this.first(['button, [role="button"]'], el => START_RESEARCH_NAME_RE.test(accessibleName(el)) && !inChallengeWidget(el) && activePlan(el) &&
        (!p.researcher || !isDisabled(el)));
    if (plan) {
      const card = plan.closest('model-response, [data-testid="answer"], deep-research-confirmation-widget, section') ?? plan;
      return { state: 'plan', text: text(card) };
    }
    if (done) return { state: 'done', text: text(done) };
    return undefined;
  }

  /** Read the actual user-message body, not the timestamp/actions/read-more
   * labels of the newer Perplexity bubble. A collapsed long message still has
   * its body in the DOM. Unexpected structure remains unread rather than
   * becoming positive Send evidence.
   */
  private userText(p: ChatProfile, el: Element): string {
    const textOf = (e: Element) => (e as HTMLElement).innerText ?? e.textContent ?? '';
    if (p === CHAT_PROFILES.gemini) {
      const body = el.querySelector('.query-text, [data-test-id="query-text"]') ?? el;
      return providerVisible(body) && !body.querySelector('textarea,input,[contenteditable="true"]') &&
        (body !== el || !el.querySelector('button,[role="button"]')) ? geminiPostedText(body) : '';
    }
    if (p !== CHAT_PROFILES.perplexity) return textOf(el);
    const bubble = el.closest('[class~="group/user-bubble"]');
    if (!bubble) return el.querySelector('textarea,input,[contenteditable="true"]') ? '' : textOf(el);
    const edit = bubble.querySelectorAll('button[aria-label="Edit query"]');
    const copy = bubble.querySelectorAll('button[aria-label="Copy query"]');
    if (edit.length !== 1 || copy.length !== 1 || bubble.children.length !== 2) return '';
    const actions = [...bubble.children].filter(c => c.contains(edit[0]!) && c.contains(copy[0]!));
    if (actions.length !== 1) return '';
    const content = [...bubble.children].find(c => c !== actions[0])!;
    if (content.querySelector('[contenteditable="true"],textarea,input')) return '';
    const toggles = content.querySelectorAll('[data-testid="toggle-query-expand-button"]');
    if (toggles.length > 1) return '';
    if (toggles.length === 1) {
      const toggle = toggles[0]!;
      const body = toggle.previousElementSibling;
      if (!body || toggle.nextElementSibling || toggle.parentElement?.children.length !== 2 ||
          content.querySelectorAll('button,[role="button"]').length !== 1 ||
          !toggle.querySelector('button,[role="button"]')) return '';
      return textOf(body);
    }
    if (content.querySelector('button,[role="button"]')) return '';
    return textOf(content);
  }

  inspect(platform: ChatPlatform, settleMs?: number): ChatInspection {
    this.watch();
    this.confirmBox = null;
    if (settleMs) this.armSettle(platform, settleMs);
    const p = CHAT_PROFILES[platform];
    const { users, assistants } = this.conversationMessages(p);
    const composer = this.composer(p);
    const send = this.sendButton(p, composer);
    const userTexts = users.map((u) => this.userText(p, u));
    const lastAssistant = assistants.at(-1);
    const previousUser = p.researcher ? userTexts.at(-2) : undefined;
    // Reply counts can change as older history loads while the latest question still waits.
    const latest = lastAssistant && !users.some((u) => lastAssistant.compareDocumentPosition(u) & Node.DOCUMENT_POSITION_FOLLOWING) ? lastAssistant : undefined;
    const root = latest ? this.replyRoot(p, latest) : undefined;
    const busy = platform === 'chatgpt' && this.coordinatorStreaming(latest);
    const lastText = root ? this.replyText(p, root) : '';
    const markers = [...new Set(userTexts.flatMap((t) => t.match(MARKER_RE) ?? []))];
    const out: ChatInspection = {
      url: this.doc.location?.href ?? '',
      title: this.doc.title,
      composer: { found: !!composer, length: composer ? composerText(composer).length : 0 },
      canSend: !!send && !isDisabled(send),
      generating: busy || !!this.stopButton(p) || this.providerStreaming(p, latest ?? users.at(-1)),
      userCount: users.length,
      assistantCount: assistants.length,
      lastUserText: norm(userTexts.at(-1) ?? '').slice(0, 500),
      ...(users.length && { lastUserFingerprint: postedFingerprint(userTexts.at(-1) ?? '') }),
      ...(previousUser?.trim() && { previousUserFingerprint: postedFingerprint(previousUser) }),
      markers,
      lastAssistantText: lastText.slice(0, MAX_REPLY_CHARS),
      quietMs: Date.now() - this.lastMutation,
    };
    const b = this.blocker(p, !!composer, users.at(-1));
    if (b) out.blocker = b;
    const research = this.research(p, users.at(-1));
    if (research) out.research = research;
    this.pageLabels(p, out);
    if (latest && root) {
      this.latestSignals(p, latest, assistants, lastText, out, root);
      const code = platform === 'chatgpt' ? visibleCodeContainers(root) : undefined;
      // The exact parser must never see a bounded prefix as a complete prompt.
      if (code && (code.length > BOUNDS.codeBlocks || code.some(pre => ((pre.querySelector('code') ?? pre).textContent?.length ?? 0) > BOUNDS.codeBlockChars) || lastText.length > MAX_REPLY_CHARS)) {
        out.interrupted = 'The coordinator reply is larger than the safe reading limit.';
      }
      const blocks = out.interrupted ? [] : codeBlocksOf(root);
      if (blocks.length) out.codeBlocks = blocks;
    }
    // No extra DOM scan on the successful/streaming fast path. Capture only
    // bounded counts, including unknown markers, so a rendering change can be
    // distinguished from an unloaded document without exporting its content.
    if (platform === 'chatgpt' && !out.generating && (!assistants.length || !lastText.trim())) {
      out.readDiagnostic = this.readDiagnostic();
    }
    return out;
  }

  private readDiagnostic(): NonNullable<ChatInspection['readDiagnostic']> {
    const count = (selector: string) => Math.min(9_999, this.doc.querySelectorAll(selector).length);
    const ready = this.doc.readyState;
    const visibility = this.doc.visibilityState;
    return {
      ready: ready === 'loading' || ready === 'interactive' || ready === 'complete' ? ready : 'unknown',
      visibility: visibility === 'visible' || visibility === 'hidden' ? visibility : 'unknown',
      buildCommit: BUILD_INFO.commit,
      main: count('main'),
      roleMain: count('[role="main"]'),
      articles: count('article, [role="article"]'),
      conversationTurns: count('[data-testid^="conversation-turn-"]'),
      legacyUser: count('[data-message-author-role="user"]'),
      legacyAssistant: count('[data-message-author-role="assistant"]'),
      alternateUser: count('[data-turn="user"]'),
      alternateAssistant: count('[data-turn="assistant"]'),
      markdown: count('.markdown'),
      pre: count('pre'),
      frames: count('iframe'),
      ...(this.semantic.state === 'ambiguous' && this.layoutCounts),
      semanticState: this.semantic.state,
      semanticUserAnchors: this.semantic.userAnchors,
      semanticAssistantAnchors: this.semantic.assistantAnchors,
    };
  }

  /**
   * The reply text of a response: the profile's reply body inside it when
   * one matches (no icon ligatures or action-button labels), otherwise the
   * whole response element.
   */
  private replyText(p: ChatProfile, el: Element): string {
    const textOf = (e: Element) => {
      const displayed = (e as HTMLElement).innerText;
      if (!p.researcher) return (displayed ?? e.textContent ?? '').trim();
      // Remove only auxiliary or hidden subtrees. Read from the live tree when
      // possible so the browser preserves displayed paragraph/line formatting.
      const noise = `${HIDDEN_PROVIDER_UI}${p.researcher.replyExtras ? `,${p.researcher.replyExtras}` : ''}`;
      if (displayed !== undefined && !e.querySelector(noise)) return displayed.trim();
      const originals = Array.from(e.querySelectorAll('*'));
      const omitted = originals.map((child, i) => {
        const style = this.doc.defaultView?.getComputedStyle(child);
        return child.matches(noise) || style?.display === 'none' || style?.visibility === 'hidden' ? i : -1;
      });
      if (!omitted.some((i) => i >= 0)) return (displayed ?? e.textContent ?? '').trim();
      const copy = e.cloneNode(true) as HTMLElement;
      const clones = Array.from(copy.querySelectorAll('*'));
      for (const i of omitted) if (i >= 0) clones[i]?.remove();
      return composerText(copy).trim();
    };
    const parts = this.replyBodies(p, el);
    return parts.length ? parts.map(textOf).filter(Boolean).join('\n\n') : textOf(el);
  }

  private replyBodies(p: ChatProfile, el: Element): Element[] {
    for (const s of p.responseBody ?? []) {
      let parts: Element[];
      try {
        parts = el.matches(s) ? [el] : Array.from(el.querySelectorAll(s));
      } catch {
        continue;
      }
      parts = parts.filter((e) => (p !== CHAT_PROFILES.chatgpt || readable(e)) &&
        (!p.researcher || (providerVisible(e) && !e.closest(p.researcher.replyExtras ?? HIDDEN_PROVIDER_UI))) &&
        !parts.some((o) => o !== e && o.contains(e)));
      if (parts.length) return parts;
    }
    return [];
  }

  /** Conversation title, model and mode labels, as shown (bounded). */
  private pageLabels(p: ChatProfile, out: ChatInspection): void {
    const label = (sels: string[] | undefined, max: number) => {
      const el = sels && this.first(sels);
      if (!el) return undefined;
      const t = collapse(el.textContent) || accessibleName(el);
      return t ? t.slice(0, max) : undefined;
    };
    const title = label(p.conversationTitle, BOUNDS.titleChars);
    if (title) out.conversationTitle = title;
    const model = label(p.model, BOUNDS.labelChars);
    if (model) out.modelLabel = model;
    const mode = label(p.mode, BOUNDS.labelChars);
    if (mode) out.modeLabel = mode;
  }

  /**
   * Suggestions, links, sources, a confirmation request and an interruption
   * notice of the LATEST response only (Milestone 03). An element counts when
   * it is inside the latest response, inside its exchange wrapper (the
   * profile's `turn`, when that wrapper holds no other response), or after
   * it in the page; anything before it belongs to an earlier reply and is
   * never read. Everything is bounded, links are https only.
   */
  private latestSignals(p: ChatProfile, last: Element, assistants: Element[], lastText: string, out: ChatInspection, root: Element): void {
    let scope: Element = last;
    for (const s of p.turn ?? []) {
      try {
        const t = last.closest(s);
        if (t && !assistants.some((a) => a !== last && t.contains(a))) {
          scope = t;
          break;
        }
      } catch {
        /* invalid selector on this engine */
      }
    }
    const attached = (el: Element) => scope.contains(el) || (!p.researcher || scope === last) && precedes(last, el) ||
      (!!p.researcher && scope.parentElement === el.parentElement && precedes(scope, el));
    // Every selector of the list counts (a chip list mixes buttons and role="button"), in page order, outermost only.
    const found = (sels: string[] | undefined, ok: (el: Element) => boolean) => {
      const hits = new Set<Element>();
      for (const s of sels ?? []) {
        try {
          for (const e of Array.from(this.doc.querySelectorAll(s))) if (isVisible(e) && ok(e)) hits.add(e);
        } catch {
          /* invalid selector on this engine */
        }
      }
      const els = [...hits].sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
      return els.filter((e) => !els.some((o) => o !== e && o.contains(e)));
    };

    const suggestions = [...new Set(found(p.suggestions, attached).map((e) => (collapse(e.textContent) || accessibleName(e)).slice(0, BOUNDS.suggestionChars)).filter(Boolean))].slice(0, BOUNDS.suggestions);
    if (suggestions.length) out.suggestions = suggestions;

    const bodies = p.researcher ? this.replyBodies(p, root) : [];
    const links = httpsLinks((bodies.length ? bodies : [root]).flatMap((body) => Array.from(body.querySelectorAll('a[href]'))).filter((a) =>
      !p.researcher || (providerVisible(a) && !a.closest(p.researcher.replyExtras ?? HIDDEN_PROVIDER_UI))), (a) => collapse(a.textContent) || accessibleName(a), BOUNDS.linkTextChars).map(({ href, label }) => ({ href, text: label }));
    if (links.length) out.links = links;
    const sourceEls = found(p.sources, attached).map((e) => (e.matches('a[href]') ? e : e.querySelector('a[href]'))).filter((e): e is Element => !!e);
    const sources = httpsLinks(sourceEls, (a) => collapse(a.getAttribute('title')) || accessibleName(a) || collapse(a.textContent), BOUNDS.linkTextChars).map(({ href, label }) => ({ href, title: label }));
    if (sources.length) out.sources = sources;

    const stopped = found(p.interrupted, attached)[0];
    const interrupted = stopped ? collapse(stopped.textContent).slice(0, BOUNDS.noticeChars) || 'The response was stopped.' : findInterruption(lastText);
    if (interrupted) out.interrupted = interrupted;

    const inDialog = (el: Element) => !!el.closest('[role="dialog"], [role="alertdialog"], dialog[open]');
    for (const box of found(p.confirmation?.container, (e) => attached(e) || inDialog(e))) {
      const buttons = (p.confirmation?.buttons ?? ['button', '[role="button"]']).flatMap((s) => {
        try {
          return Array.from(box.querySelectorAll(s));
        } catch {
          return [];
        }
      });
      const options = [...new Set(buttons.filter((b) => isVisible(b)).map((b) => accessibleName(b).slice(0, BOUNDS.optionChars)).filter((n) => CONFIRM_OPTION_RE.test(n)))].slice(0, BOUNDS.confirmationOptions);
      if (!options.length) continue;
      out.confirmation = { text: collapse(box.textContent).slice(0, BOUNDS.confirmationChars), options, via: 'buttons' };
      this.confirmBox = box;
      return;
    }
    // Text-level: only a finished reply whose last paragraph asks for a yes/no decision.
    if (!out.generating && !interrupted) {
      const asked = findConfirmationRequest(lastText);
      if (asked) out.confirmation = { ...asked, via: 'text' };
    }
  }

  /**
   * Presses the single affirmative answer button of the latest response's
   * confirmation container (Milestone 03, #33), only when a fresh inspection
   * still reports a button-level confirmation whose text is exactly
   * `expectedText`. Only an element inside that container is pressed (by
   * element, never by coordinates); never a suggestion, never a negative or
   * ambiguous answer, never in a user message. Then watches for the request to
   * go away: `answered`, else `unclear`. `refused` means nothing was pressed.
   */
  async confirm(platform: ChatPlatform, expectedText: string, expectedUrl?: string): Promise<ChatConfirmResult> {
    if (!this.matchesWriteBinding(platform, expectedUrl)) return { outcome: 'refused', reason: '[PROVIDER_THREAD_CHANGED] The assigned conversation is no longer open.' };
    const p = CHAT_PROFILES[platform];
    const ins = this.inspect(platform);
    if (ins.blocker) return { outcome: 'refused', reason: ins.blocker.message };
    if (ins.research?.state === 'plan') return { outcome: 'refused', reason: 'The research plan needs your approval.' };
    if (ins.research?.state === 'running') return { outcome: 'refused', reason: 'The provider is still researching.' };
    const box = this.confirmBox;
    if (!ins.confirmation || ins.confirmation.via !== 'buttons' || !box) return { outcome: 'refused', reason: 'The page no longer shows a confirmation with answer buttons.' };
    if (norm(ins.confirmation.text) !== norm(expectedText)) return { outcome: 'refused', reason: 'The confirmation on the page is not the one that was checked.' };
    if (ins.generating) return { outcome: 'refused', reason: 'A reply is being written.' };
    const buttons = (p.confirmation?.buttons ?? ['button', '[role="button"]']).flatMap((s) => {
      try {
        return Array.from(box.querySelectorAll(s));
      } catch {
        return [];
      }
    });
    const yes = [...new Set(buttons)].filter((b) => isVisible(b) && box.contains(b) && !this.inMessageUser(b, p) && !inChallengeWidget(b) && AFFIRMATIVE_RE.test(accessibleName(b)));
    if (yes.length !== 1) return { outcome: 'refused', reason: yes.length ? 'Several affirmative buttons: the answer is ambiguous.' : 'No affirmative answer button inside the confirmation.' };
    const button = yes[0] as HTMLElement;
    if (isDisabled(button)) return { outcome: 'refused', reason: 'The answer button is disabled.' };
    const option = accessibleName(button).slice(0, BOUNDS.optionChars);
    this.clicker.click(button);
    const until = Date.now() + (this.opts.submitConfirmMs ?? 8_000);
    for (;;) {
      if (!this.matchesWriteBinding(platform, expectedUrl)) return { outcome: 'unclear', option, reason: '[PROVIDER_THREAD_CHANGED] The tab changed after the answer was pressed.' };
      const now = this.inspect(platform);
      if (now.blocker) return { outcome: 'unclear', option, reason: now.blocker.message };
      if (!box.isConnected || !isVisible(box) || !now.confirmation || norm(now.confirmation.text) !== norm(expectedText)) return { outcome: 'answered', option };
      if (Date.now() >= until) return { outcome: 'unclear', option, reason: 'The button was pressed but the confirmation is still shown.' };
      await sleep(100);
    }
  }

  private coordinatorStreaming(latest: Element | undefined): boolean {
    return !!(latest && (latest.closest(STREAMING_TURN) || latest.querySelector(STREAMING_TURN))) ||
      [...this.doc.querySelectorAll(CHAT_TURN)].some(el => readable(el) && !el.closest(TURN_EXCLUDED) &&
        (!latest || el.contains(latest) || precedes(latest, el)) &&
        (el.matches(STREAMING_TURN) || [...el.querySelectorAll(STREAMING_TURN)].some(child => readable(child) && !child.closest(TURN_EXCLUDED))));
  }

  private writableComposer(p: ChatProfile, messages = p.semanticActions || p.researcher ? this.conversationMessages(p) : undefined): Element {
    const lastUser = messages?.users.at(-1);
    const lastAssistant = messages?.assistants.at(-1);
    const composer = this.composer(p);
    const blocker = this.blocker(p, !!composer, lastUser);
    if (blocker) throw new AgentError('INVALID_STATE', blocker.message);
    if (lastUser && (!lastAssistant || precedes(lastAssistant, lastUser)) && this.providerStreaming(p, lastUser)) {
      throw new AgentError('INVALID_STATE', '[PROVIDER_REPLY_STREAMING] This conversation is still generating a response. Wait for it to finish.');
    }
    const research = this.research(p, lastUser);
    if (research?.state === 'plan') {
      throw new AgentError('INVALID_STATE', 'A research plan needs your approval in this conversation.');
    }
    if (research?.state === 'running' || this.stopButton(p) ||
        (p === CHAT_PROFILES.chatgpt && this.coordinatorStreaming(lastAssistant)) ||
        (lastAssistant && (!lastUser || precedes(lastUser, lastAssistant)) && this.providerStreaming(p, lastAssistant))) {
      throw new AgentError('INVALID_STATE', 'This conversation is still generating a response. Wait for it to finish.');
    }
    if (!composer) throw new AgentError('TARGET_NOT_FOUND', p.researcher
      ? '[PROVIDER_COMPOSER_UNVERIFIED] A unique message box could not be verified. Close other editors or dialogs, then try again.'
      : 'The message box was not found on this page.');
    if (p === CHAT_PROFILES.perplexity) {
      // The inline size warning can be plain text outside the editor. Look
      // only at nearby sibling banners, never at the prompt or chat history.
      let child: Element = composer;
      for (let depth = 0; depth < 8 && child.parentElement && child.parentElement !== this.doc.body; depth++) {
        for (const sibling of child.parentElement.children) {
          if (sibling === child || sibling.childElementCount > 6) continue;
          const warning = sibling.textContent ?? '';
          if (warning.length <= 180 && /your query is [\d,]+ characters? over the limit/i.test(collapse(warning)) &&
              isVisible(sibling) && !this.inMessage(sibling, p)) {
            throw new AgentError('INVALID_STATE', 'Perplexity reports that the draft exceeds the query limit. Review the draft for duplicates before retrying.');
          }
        }
        child = child.parentElement;
      }
    }
    return composer;
  }

  /** Whether an element sits inside a user message (never pressed). */
  private inMessageUser(el: Element, p: ChatProfile): boolean {
    if (this.semantic.turns.some((t) => t.role === 'user' && t.wrapper.isConnected && t.wrapper.contains(el))) return true;
    return [...p.userMessages, ...(p.turnMessages?.user ?? [])].some((s) => {
      try {
        return !!el.closest(s);
      } catch {
        return false;
      }
    });
  }

  /** Puts the whole text in the composer and reads it back. Nothing is sent. */
  async insert(platform: ChatPlatform, text: string, expectedUrl?: string): Promise<ChatInsertResult> {
    // A worker timeout does not cancel the original content-side operation.
    if (this.inserting || this.submitting) throw new AgentError('INVALID_STATE', 'The previous composer operation is still being verified.');
    this.inserting = true;
    try {
      this.checkWriteBinding(platform, expectedUrl);
      return await this.prepareDraft(platform, text, expectedUrl);
    } finally {
      this.inserting = false;
    }
  }

  private matchesWriteBinding(platform: ChatPlatform, expectedUrl?: string): boolean {
    return expectedUrl === undefined || matchesChatWritePage(platform, this.doc.location.href, expectedUrl);
  }

  private checkWriteBinding(platform: ChatPlatform, expectedUrl?: string): void {
    if (!this.matchesWriteBinding(platform, expectedUrl)) {
      const code = platform === 'chatgpt' ? 'COORDINATOR_THREAD_CHANGED' : 'PROVIDER_THREAD_CHANGED';
      throw new AgentError('INVALID_STATE', `[${code}] The assigned conversation is no longer open. Reopen it before retrying.`);
    }
  }

  private async prepareDraft(platform: ChatPlatform, text: string, expectedUrl?: string): Promise<ChatInsertResult> {
    this.watch();
    const p = CHAT_PROFILES[platform];
    const history = platform === 'chatgpt' ? this.conversationMessages(p) : undefined;
    const composer = this.writableComposer(p, history);
    const expected = text.replace(/\r\n?/g, '\n').length;
    const url = this.doc.location?.href ?? '';
    const draft = history && { address: url, history: this.historySeal(p, history) };
    if (draft) this.coordinatorDraft = draft;
    const researcher = !!p.researcher;
    const read = () => {
      this.checkWriteBinding(platform, expectedUrl);
      const currentUrl = this.doc.location?.href ?? '';
      if (currentUrl !== url && !sameConversation(url, currentUrl)) throw new AgentError('INVALID_STATE', 'The conversation changed while preparing the prompt.');
      return this.writableComposer(p);
    };
    const reread = async () => {
      for (const delay of researcher ? [40, 100, 160] : []) {
        try {
          return read();
        } catch (error) {
          if (!(error instanceof AgentError) || error.code !== 'TARGET_NOT_FOUND') throw error;
        }
        await sleep(delay);
      }
      return read();
    };
    let current = composer;
    let method: ChatInsertResult['method'] = 'insertText';
    const lexical = platform === 'perplexity' && composer.matches('[data-lexical-editor="true"][contenteditable="true"]');
    if (!matchesComposerText(current, text)) {
      if (composerText(current) !== '') {
        throw new AgentError('INVALID_STATE', 'A different or duplicated draft is already in the message box. Review it before retrying. It was left unchanged.');
      }
      if (lexical) {
        // Lexical owns its selection and applies paste asynchronously. A
        // second write, even select-all + paste, can append the entire prompt.
        // Never follow a dispatched paste with native typing or another paste.
        if (!this.paste(current, text)) throw new AgentError('INVALID_STATE', 'The editor cannot receive a plain-text paste.');
        method = 'paste';
        const until = Date.now() + 1_000;
        do {
          await sleep(75);
          current = await reread();
        } while (composerText(current) === '' && Date.now() < until);
        if (!matchesComposerText(current, text)) {
          throw new AgentError('INVALID_STATE', 'Perplexity did not confirm the exact paste. Check the draft before retrying.');
        }
      } else {
        if (!researcher && isProseMirrorComposer(current) && text.includes('\n')) {
          const pasted = this.paste(current, text);
          if (pasted) {
            method = 'paste';
            // Re-read that operation before considering the native fallback.
            // An acknowledged paste or any changed draft permits no second write.
            const until = Date.now() + 1_000;
            do {
              await sleep(50);
              current = read();
            } while (composerText(current) === '' && Date.now() < until);
            if (!pasted.handled && composerText(current) === '') method = 'insertText';
          }
        }
        if (method === 'insertText' && !matchesComposerText(current, text)) {
          // A verified empty researcher input needs no preparatory delete.
          // Rich editors can still have a placeholder paragraph to replace.
          const clear = !researcher || (current.hasAttribute('contenteditable') && !!current.firstChild);
          this.typer.type(current, text, { clear, perCharacter: false });
          current = researcher ? await reread() : read();
          if (!researcher && !matchesComposerText(current, text) && this.paste(current, text)) {
            method = 'paste';
            await sleep(50);
            current = read();
          }
        }
      }
    }
    // Rich editors can replace the DOM after the input event even when Send is
    // already enabled. Sample again after that render, never retype a draft
    // that changes during the wait. The final submit still checks exact text.
    if (researcher || (isProseMirrorComposer(current) && matchesComposerText(current, text))) {
      await sleep(75);
      current = await reread();
    }
    // Reactive editors can render the text before they enable Send. Wait here,
    // BEFORE the engine's final stop/lease checkpoint, never inside submit.
    const deadline = Date.now() + (this.opts.sendReadyMs ?? 2_000);
    while (matchesComposerText(current, text)) {
      const send = this.sendButton(p, current);
      if ((send && !isDisabled(send)) || Date.now() >= deadline) break;
      await sleep(50);
      current = await reread();
    }
    const verified = matchesComposerText(current, text);
    if (draft) this.checkCoordinatorDraft(p, draft, this.conversationMessages(p));
    return { verified, method, length: composerText(current).length, expected };
  }

  private historySeal(p: ChatProfile, { users, assistants }: { users: Element[]; assistants: Element[] }): string {
    const lastUser = users.at(-1);
    const lastAssistant = assistants.at(-1);
    const body = lastAssistant && this.replyRoot(p, lastAssistant);
    return JSON.stringify([users.length, assistants.length, lastUser && postedFingerprint(this.userText(p, lastUser)),
      body && promptFingerprint(JSON.stringify([this.replyText(p, body), codeBlocksOf(body)]))]);
  }

  private checkCoordinatorDraft(p: ChatProfile, draft: { address: string; history: string }, history: { users: Element[]; assistants: Element[] }): void {
    const address = this.doc.location?.href ?? '';
    if ((draft.address !== address && !sameConversation(draft.address, address)) || draft.history !== this.historySeal(p, history)) {
      throw new AgentError('INVALID_STATE', '[COORDINATOR_HISTORY_CHANGED] The coordinator conversation changed while the draft was prepared. Review the latest exchange and the draft before retrying. Nothing was sent.');
    }
  }

  private paste(el: Element, text: string): { handled: boolean } | undefined {
    const view = el.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    if (!view || typeof view.DataTransfer !== 'function' || typeof view.ClipboardEvent !== 'function') return undefined;
    (el as HTMLElement).focus({ preventScroll: true });
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    sel?.removeAllRanges();
    sel?.addRange(range);
    const data = new view.DataTransfer();
    data.setData('text/plain', text);
    const event = new view.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    return { handled: !el.dispatchEvent(event) };
  }

  /**
   * Clicks Send, but only when the composer holds exactly `expected`, then
   * watches for the resulting user message. An emptied composer or a reply
   * indicator alone could follow a failed Send, so the outcome stays unclear.
   */
  async submit(platform: ChatPlatform, expected: string, expectedUrl?: string): Promise<ChatSubmitResult> {
    this.checkWriteBinding(platform, expectedUrl);
    if (this.submitting) {
      return { sent: 'unclear', evidence: [CHAT_PROFILES[platform].researcher ? '[PROVIDER_SEND_IN_FLIGHT] A previous Send is still being checked.' : 'A Send is already awaiting confirmation. Check the conversation before retrying.'],
        userCount: this.conversationMessages(CHAT_PROFILES[platform]).users.length };
    }
    if (this.inserting) throw new AgentError('INVALID_STATE', CHAT_PROFILES[platform].researcher ? '[PROVIDER_EDIT_IN_FLIGHT] Wait for the message box to finish updating.' : 'The composer edit is still being verified.');
    this.submitting = true;
    try {
      return await this.verifySubmit(platform, expected, expectedUrl);
    } finally {
      this.submitting = false;
    }
  }

  private async verifySubmit(platform: ChatPlatform, expected: string, expectedUrl?: string): Promise<ChatSubmitResult> {
    const p = CHAT_PROFILES[platform];
    this.watch();
    const history = this.conversationMessages(p);
    const composer = this.writableComposer(p, history);
    const draft = platform === 'chatgpt' ? this.coordinatorDraft : undefined;
    if (draft) this.checkCoordinatorDraft(p, draft, history);
    if (!expected || !matchesComposerText(composer, expected)) {
      // Lengths only: never report the prompt, draft or mismatched characters.
      throw new AgentError('INVALID_STATE', `The message box does not hold the exact prompt (read ${composerText(composer).length}, expected ${expected.replace(/\r\n?/g, '\n').length} characters). Nothing was sent.`);
    }
    if (platform === 'chatgpt' && !draft) {
      throw new AgentError('INVALID_STATE', '[COORDINATOR_DRAFT_UNVERIFIED] The prepared draft could not be verified in this page, which may have reloaded. Check the conversation and draft before retrying. Nothing was sent.');
    }
    const send = this.sendButton(p, composer);
    if (!send) throw new AgentError('TARGET_NOT_FOUND', p.researcher
      ? '[PROVIDER_SEND_UNVERIFIED] A unique Send button could not be verified in the message box. Check the conversation and draft.'
      : 'The Send button was not found.');
    if (isDisabled(send)) throw new AgentError('TARGET_NOT_INTERACTABLE', p.researcher
      ? '[PROVIDER_SEND_DISABLED] The Send button is disabled. Check for an active response or a warning beside the draft.'
      : 'The Send button is disabled.');
    const old = history.users;
    const before = old.length;
    const beforeText = old.at(-1) ? normalizePostedText(this.userText(p, old.at(-1)!)) : undefined;
    const url = this.doc.location.href;
    this.checkWriteBinding(platform, expectedUrl);
    if (platform === 'chatgpt') delete this.coordinatorDraft;
    try {
      this.clicker.click(send);
    } catch (error) {
      if (!p.researcher) throw error;
      return { sent: 'unclear', evidence: ['[PROVIDER_SEND_INTERRUPTED] Check the conversation before trying Send again.'], userCount: before };
    }
    const until = Date.now() + (this.opts.submitConfirmMs ?? 8_000);
    for (;;) {
      const { users } = this.conversationMessages(p);
      const latest = users.at(-1);
      if (p.researcher && this.doc.location.href !== url && !sameConversation(url, this.doc.location.href)) {
        return { sent: 'unclear', evidence: ['[PROVIDER_THREAD_CHANGED] The tab changed after Send. Check the original conversation before retrying.'], userCount: before };
      }
      const blocker = this.blocker(p, !!this.composer(p), latest);
      if (blocker) return { sent: 'unclear', evidence: [blocker.message], userCount: users.length };
      const observed = this.doc.location?.href ?? '';
      // A new ChatGPT chat receives its private conversation ID after Send.
      // Existing chats may update query/hash, but never switch conversation.
      if (platform === 'chatgpt' && url !== observed && !sameConversation(url, observed) &&
          (conversationIdentity(url) || conversationIdentity(observed)?.platform !== 'chatgpt' || new URL(url).origin !== new URL(observed).origin)) {
        return { sent: 'unclear', evidence: ['The coordinator address changed after Send.'], userCount: users.length };
      }
      const previous = users.at(-2);
      const matches = latest && users.length === before + 1 &&
        (previous ? normalizePostedText(this.userText(p, previous)) : undefined) === beforeText &&
        normalizePostedText(this.userText(p, latest)) === normalizePostedText(expected);
      if (matches) {
        return { sent: 'verified', evidence: ['the prompt appeared as a new user message'], userCount: users.length };
      }
      if (Date.now() >= until) return { sent: 'unclear', evidence: [p.researcher
        ? '[PROVIDER_SEND_UNCONFIRMED] The newest posted message and its preceding turn could not confirm Send. Check the conversation before retrying.'
        : 'Send was clicked but the prompt was not found in the conversation'], userCount: users.length };
      // The background tab's timers can be throttled. A rendered query should
      // wake the confirmation on DOM evidence, rather than waiting on polls.
      if (p.researcher || platform === 'chatgpt') await this.waitForSubmitMutation(until, !!p.researcher);
      else await sleep(100);
    }
  }

  private waitForSubmitMutation(until: number, researcher: boolean): Promise<void> {
    if (!this.doc.body || typeof MutationObserver !== 'function') return sleep(100);
    return new Promise<void>((resolve) => {
      const finish = () => {
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(finish);
      const timer = setTimeout(finish, Math.max(0, until - Date.now()));
      observer.observe(this.doc.body, { childList: true, subtree: true, characterData: true, attributes: true,
        ...(researcher && { attributeFilter: ['class', 'data-testid', 'data-test-id', 'aria-hidden', 'aria-label', 'hidden', 'inert', 'style'] }) });
    });
  }
}

const LABEL_BLOCKS = 'h1,h2,h3,h4,h5,h6,p,li,dt,dd,blockquote';
const precedes = (a: Node, b: Node) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

/**
 * Exact mode: the code blocks of the latest reply, outermost `<pre>` only, in
 * page order. `text` is the `<code>` element's textContent (what Copy copies:
 * no language header, no button labels, newlines kept). `before` is the text
 * of the paragraphs, headings and list items between the previous block and
 * this one, one per line, so the researcher label the coordinator wrote next
 * to each block can be read. Bounded (CHAT_SIGNAL_BOUNDS).
 */
export function codeBlocksOf(root: Element): NonNullable<ChatInspection['codeBlocks']> {
  const pres = visibleCodeContainers(root);
  const labels = Array.from(root.querySelectorAll(LABEL_BLOCKS)).filter((el) => readable(el) && !el.closest(CODE_CONTAINER) && !el.querySelector(CODE_CONTAINER) && !el.querySelector(LABEL_BLOCKS));
  const out: NonNullable<ChatInspection['codeBlocks']> = [];
  let prev: Element | undefined;
  for (const pre of pres.slice(0, BOUNDS.codeBlocks)) {
    const code = pre.querySelector('code') ?? pre;
    const lang = /(?:^|\s)(?:language|lang)-([\w+#.-]{1,40})/.exec(code.getAttribute('class') ?? '')?.[1];
    const before = labels
      .filter((el) => precedes(el, pre) && (!prev || precedes(prev, el)))
      .map((el) => collapse(el.textContent))
      .filter(Boolean)
      .join('\n')
      .slice(-BOUNDS.codeBlockBeforeChars);
    out.push({ text: (code.textContent ?? '').slice(0, BOUNDS.codeBlockChars), ...(lang && { lang }), ...(before && { before }) });
    prev = pre;
  }
  return out;
}

function visibleCodeContainers(root: Element): Element[] {
  return [...root.querySelectorAll(CODE_CONTAINER)].filter(pre => {
    const body = pre.querySelector('code') ?? pre;
    return !pre.parentElement?.closest(CODE_CONTAINER) && readable(pre) && readable(body);
  });
}

/** Affirmative answer labels `confirm` may press: the whole label, short (EN/FR/DE/ES). Mirrors AFFIRMATIVE_OPTION_RE in research/loop/confirmationPolicy.ts. */
const AFFIRMATIVE_RE = /^\s*(?:yes|yes,? (?:create|continue|proceed)(?: it)?|ok|okay|confirm|create|continue|proceed|approve|allow|go ahead|oui|confirmer|créer|continuer|ja|bestätigen|erstellen|fortfahren|sí|si|confirmar|crear|continuar)\s*[.!]?\s*$/iu;

/** `https:` links only (never javascript:, data: or http:), deduplicated by address and bounded. */
function httpsLinks(els: Element[], labelOf: (a: Element) => string, maxLabel: number): { href: string; label: string }[] {
  const out: { href: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const a of els) {
    if (out.length >= BOUNDS.links) break;
    const raw = (a as HTMLAnchorElement).href || a.getAttribute('href') || '';
    let u: URL;
    try {
      u = new URL(raw, a.ownerDocument.location?.href || undefined);
    } catch {
      continue;
    }
    if (u.protocol !== 'https:' || u.href.length > BOUNDS.hrefChars || seen.has(u.href)) continue;
    seen.add(u.href);
    out.push({ href: u.href, label: labelOf(a).slice(0, maxLabel) });
  }
  return out;
}
