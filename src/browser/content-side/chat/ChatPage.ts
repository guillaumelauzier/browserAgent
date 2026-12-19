import { AgentError } from '../../../shared/types/results';
import type { ChatInsertResult, ChatInspection, ChatSubmitResult } from '../../../shared/types/messages';
import { sleep } from '../../../shared/util/timeout';
import { accessibleName, collapse } from '../../dom/accessibility';
import { isDisabled, isVisible } from '../../dom/DOMInspector';
import { ClickController } from '../../interaction/ClickController';
import { TypingController, readValue } from '../../interaction/TypingController';
import { CAPTCHA_SELECTORS, CHAT_PROFILES, type ChatPlatform, type ChatProfile } from './profiles';

const MARKER_RE = /bia-[0-9a-f]{12}/g;
const MAX_REPLY_CHARS = 1_000_000;

/** Same comparison on both sides: whitespace differences from rich editors do not count. */
const norm = (s: string) => collapse(s).replace(/\s+/g, ' ').trim();

export interface ChatPageOptions {
  /** How long `submit` watches the page for proof that the message was sent. */
  submitConfirmMs?: number;
}

/**
 * Reads and operates one AI chat conversation page (Milestone 7). Runs in the
 * content script. It never navigates, never opens a new chat and never
 * touches anything but the composer and its Send button. A sign-in page,
 * CAPTCHA or error banner is reported to the background, which stops and
 * asks the user.
 */
export class ChatPage {
  private readonly typer = new TypingController();
  private readonly clicker = new ClickController();
  private lastMutation = Date.now();
  private observer: MutationObserver | null = null;

  constructor(
    private readonly doc: Document = document,
    private readonly opts: ChatPageOptions = {},
  ) {}

  /** Starts watching the page so `quietMs` can tell whether a reply is still being written. */
  private watch(): void {
    if (this.observer || !this.doc.body) return;
    this.observer = new MutationObserver(() => {
      this.lastMutation = Date.now();
    });
    this.observer.observe(this.doc.body, { subtree: true, childList: true, characterData: true });
  }

  private first(selectors: string[], visibleOnly = true): Element | undefined {
    for (const s of selectors) {
      let els: Element[];
      try {
        els = Array.from(this.doc.querySelectorAll(s));
      } catch {
        continue;
      }
      const el = els.find((e) => !visibleOnly || isVisible(e));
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

  private buttonNamed(re: RegExp): HTMLElement | undefined {
    return Array.from(this.doc.querySelectorAll('button, [role="button"]')).find((b) => isVisible(b) && re.test(accessibleName(b))) as HTMLElement | undefined;
  }

  private composer(p: ChatProfile): Element | undefined {
    return this.first(p.composer) ?? this.first(['[role="textbox"][contenteditable="true"]', 'div[contenteditable="true"]', 'textarea']);
  }

  private sendButton(p: ChatProfile): HTMLElement | undefined {
    return (this.first(p.send) as HTMLElement | undefined) ?? this.buttonNamed(/^(send|submit)\b/i);
  }

  private stopButton(p: ChatProfile): Element | undefined {
    return this.first(p.stop) ?? this.buttonNamed(/^stop\b/i);
  }

  private blocker(p: ChatProfile, composerFound: boolean): ChatInspection['blocker'] {
    if (this.first(CAPTCHA_SELECTORS, false) || /^just a moment/i.test(this.doc.title)) return { kind: 'captcha', message: 'The site is showing a human-verification check (CAPTCHA). Complete it yourself, then resume.' };
    if (this.first(p.login) && !composerFound) return { kind: 'login', message: 'You are signed out of this site. Sign in, then resume.' };
    if (!composerFound && this.buttonNamed(/^(log ?in|sign ?in)$/i)) return { kind: 'login', message: 'You are signed out of this site. Sign in, then resume.' };
    const err = this.first(p.errors) ?? Array.from(this.doc.querySelectorAll('[role="alert"]')).find((e) => isVisible(e) && /error|went wrong|limit|try again|unusual activity/i.test(e.textContent ?? ''));
    if (err) {
      const text = collapse(err.textContent).slice(0, 300) || 'The site shows an error.';
      return { kind: /limit|too many/i.test(text) ? 'rate_limit' : 'error', message: text };
    }
    return undefined;
  }

  /**
   * Deep-research status, read only. A visible "Start research" button counts
   * as a plan waiting for approval even when the profile's markup changed;
   * it is reported, never clicked.
   */
  private research(p: ChatProfile): ChatInspection['research'] {
    const r = p.research;
    const text = (el: Element) => collapse(el.textContent).slice(0, 500);
    const plan = (r && this.first(r.plan)) ?? this.buttonNamed(/^start research$/i);
    if (plan) {
      const card = plan.closest('model-response, [data-testid="answer"], deep-research-confirmation-widget, section') ?? plan;
      return { state: 'plan', text: text(card) };
    }
    const running = r && this.first(r.running);
    if (running) return { state: 'running', text: text(running) };
    const done = r && this.first(r.done);
    if (done) return { state: 'done', text: text(done) };
    return undefined;
  }

  inspect(platform: ChatPlatform): ChatInspection {
    this.watch();
    const p = CHAT_PROFILES[platform];
    const composer = this.composer(p);
    const send = this.sendButton(p);
    const users = this.all(p.userMessages);
    const assistants = this.all(p.assistantMessages);
    const userTexts = users.map((u) => (u as HTMLElement).innerText ?? u.textContent ?? '');
    const lastAssistant = assistants.at(-1);
    const lastText = lastAssistant ? ((lastAssistant as HTMLElement).innerText ?? lastAssistant.textContent ?? '').trim() : '';
    const markers = [...new Set(userTexts.flatMap((t) => t.match(MARKER_RE) ?? []))];
    const out: ChatInspection = {
      url: this.doc.location?.href ?? '',
      title: this.doc.title,
      composer: { found: !!composer, length: composer ? readValue(composer).length : 0 },
      canSend: !!send && !isDisabled(send),
      generating: !!this.stopButton(p),
      userCount: users.length,
      assistantCount: assistants.length,
      lastUserText: norm(userTexts.at(-1) ?? '').slice(0, 500),
      markers,
      lastAssistantText: lastText.slice(0, MAX_REPLY_CHARS),
      quietMs: Date.now() - this.lastMutation,
    };
    const b = this.blocker(p, !!composer);
    if (b) out.blocker = b;
    const research = this.research(p);
    if (research) out.research = research;
    return out;
  }

  /** Puts the whole text in the composer and reads it back. Nothing is sent. */
  async insert(platform: ChatPlatform, text: string): Promise<ChatInsertResult> {
    this.watch();
    const p = CHAT_PROFILES[platform];
    const composer = this.composer(p);
    if (!composer) throw new AgentError('TARGET_NOT_FOUND', 'The message box was not found on this page.');
    const want = norm(text);
    const out = this.typer.type(composer, text, { clear: true, perCharacter: false });
    let got = norm(readValue(out.element));
    if (got === want) return { verified: true, method: 'insertText', length: got.length, expected: want.length };
    // Rich editors (ProseMirror, Quill) accept a paste event when insertText is ignored.
    if (this.paste(out.element, text)) {
      await sleep(50);
      got = norm(readValue(out.element));
      if (got === want) return { verified: true, method: 'paste', length: got.length, expected: want.length };
    }
    return { verified: false, method: 'insertText', length: got.length, expected: want.length };
  }

  private paste(el: Element, text: string): boolean {
    const view = el.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    if (!view || typeof view.DataTransfer !== 'function' || typeof view.ClipboardEvent !== 'function') return false;
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    sel?.removeAllRanges();
    sel?.addRange(range);
    const data = new view.DataTransfer();
    data.setData('text/plain', text);
    el.dispatchEvent(new view.ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    return true;
  }

  /**
   * Clicks Send, but only when the composer holds exactly `expected`, then
   * watches for proof: a new user message, an emptied composer or a reply
   * starting. `unclear` means the click happened but no proof appeared.
   */
  async submit(platform: ChatPlatform, expected: string): Promise<ChatSubmitResult> {
    const p = CHAT_PROFILES[platform];
    const composer = this.composer(p);
    if (!composer) throw new AgentError('TARGET_NOT_FOUND', 'The message box was not found on this page.');
    if (norm(readValue(composer)) !== norm(expected)) throw new AgentError('INVALID_STATE', 'The message box does not hold the exact prompt; nothing was sent.');
    const send = this.sendButton(p);
    if (!send) throw new AgentError('TARGET_NOT_FOUND', 'The Send button was not found.');
    if (isDisabled(send)) throw new AgentError('TARGET_NOT_INTERACTABLE', 'The Send button is disabled.');
    const before = this.all(p.userMessages).length;
    this.clicker.click(send);
    const evidence: string[] = [];
    const until = Date.now() + (this.opts.submitConfirmMs ?? 8_000);
    for (;;) {
      const users = this.all(p.userMessages).length;
      if (users > before) evidence.push(`a new message appeared in the conversation (${before} → ${users})`);
      const c = this.composer(p);
      if (c && !norm(readValue(c))) evidence.push('the message box was emptied');
      if (this.stopButton(p)) evidence.push('the reply started');
      if (evidence.length) return { sent: 'verified', evidence, userCount: users };
      if (Date.now() >= until) return { sent: 'unclear', evidence: ['Send was clicked but the page showed no sign of the message'], userCount: users };
      await sleep(100);
    }
  }
}
