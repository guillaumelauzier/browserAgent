/**
 * Synthetic Gemini web pages (#34, Milestone 03).
 *
 * Synthetic, approximating the public UI; not live-verified. The structure
 * follows what the public Gemini web app is generally known to render: a
 * sidebar of conversations, a model picker pill, a toolbox with a selectable
 * tool, one `.conversation-container` per exchange holding a `user-query` and
 * a `model-response`, the reply text inside `message-content`, a toolbar of
 * icon buttons (Material icon ligatures as text), "Show drafts" and
 * "Show thinking" panels, and a rich-text composer. Every title, prompt,
 * reply and address here is invented; nothing was copied from a real
 * account, conversation or screenshot.
 */

export const GEMINI_CONVERSATION_URL = 'https://gemini.google.com/u/1/app/synthetic0gem01';

export interface GeminiTurn {
  user: string;
  /** Reply paragraphs (rendered inside message-content). */
  reply?: string[];
  /** Thinking-panel text (must never be read as the reply). */
  thinking?: string;
  /** Alternative drafts shown by "Show drafts" (never read as the reply). */
  drafts?: string[];
  /** Suggestion chips under the reply (never clicked). */
  suggestions?: string[];
  /** "You stopped this response" under the reply. */
  stopped?: boolean;
  /** Links inside the reply body. */
  links?: { href: string; text: string }[];
  /** A deep-research plan card instead of an ordinary reply. */
  plan?: string;
}

export interface GeminiPageOptions {
  turns?: GeminiTurn[];
  /** Model picker label ("2.5 Pro"). Absent: no picker rendered. */
  model?: string;
  /** Selected toolbox tool ("Deep Research"). */
  tool?: string;
  /** Title of the selected sidebar conversation. */
  title?: string;
  /** Other sidebar conversations. */
  sidebar?: string[];
  /** A reply is streaming: the Send slot shows Stop. */
  generating?: boolean;
  /** A snack-bar toast (role="alert"), e.g. "Something went wrong". */
  toast?: string;
  /** Composer placeholder variant. */
  composerLabel?: 'Enter a prompt here' | 'Ask Gemini';
  /** Text already in the composer. */
  draft?: string;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const icon = (name: string) => `<mat-icon class="mat-icon" aria-hidden="true">${name}</mat-icon>`;

function sidebar(o: GeminiPageOptions): string {
  const items = [
    ...(o.title ? [`<a class="conversation selected" aria-current="page" href="/u/1/app/synthetic0gem01"><div class="conversation-title">${esc(o.title)}</div><button aria-label="Open menu for conversation actions">${icon('more_vert')}</button></a>`] : []),
    ...(o.sidebar ?? []).map((t, i) => `<a class="conversation" href="/u/1/app/synthetic0other${i}"><div class="conversation-title">${esc(t)}</div></a>`),
  ];
  return `<bard-sidenav role="navigation" aria-label="Sidebar"><button aria-label="New chat">${icon('edit_square')}New chat</button>
    <conversations-list><div class="title">Recent</div>${items.join('')}</conversations-list>
    <button aria-label="Settings &amp; help">${icon('settings')}</button></bard-sidenav>`;
}

function topBar(o: GeminiPageOptions): string {
  const picker = o.model
    ? `<bard-mode-switcher><button data-test-id="bard-mode-menu-button" aria-label="Open mode picker" aria-haspopup="menu"><span class="mdc-button__label"><div class="logo-pill-label-container"><span>${esc(o.model)}</span></div>${icon('keyboard_arrow_down')}</span></button></bard-mode-switcher>`
    : '';
  return `<top-bar-actions><span class="bard-text">Gemini</span>${picker}<button aria-label="Google Account: Synthetic Owner (owner@example.test)">S</button></top-bar-actions>`;
}

function responseBody(t: GeminiTurn): string {
  const paras = (t.reply ?? []).map((p) => `<p>${esc(p)}</p>`).join('');
  const links = (t.links ?? []).map((l) => `<p><a href="${esc(l.href)}">${esc(l.text)}</a></p>`).join('');
  return `<message-content class="model-response-text"><div class="markdown markdown-main-panel">${paras}${links}</div></message-content>`;
}

function modelResponse(t: GeminiTurn): string {
  if (t.plan) {
    return `<model-response><div class="response-container"><deep-research-confirmation-widget><div class="plan-title">Research plan</div><div>${esc(t.plan)}</div>
      <button>Edit plan</button><button>Start research</button></deep-research-confirmation-widget></div></model-response>`;
  }
  const drafts = t.drafts?.length
    ? `<button class="show-drafts" aria-label="Show drafts">Show drafts${icon('expand_more')}</button>
       <div class="drafts-container">${t.drafts.map((d, i) => `<div class="draft-preview" role="button" aria-label="Draft ${i + 2}">${esc(d)}</div>`).join('')}</div>`
    : '';
  const thinking = t.thinking ? `<model-thoughts><button aria-label="Show thinking">Show thinking${icon('expand_more')}</button><div class="thoughts-content"><div class="markdown">${esc(t.thinking)}</div></div></model-thoughts>` : '';
  const stopped = t.stopped ? '<div class="stopped-response-message">You stopped this response</div>' : '';
  const toolbar = `<message-actions><div class="actions-container">
      <button aria-label="Good response">${icon('thumb_up')}</button><button aria-label="Bad response">${icon('thumb_down')}</button>
      <button aria-label="Redo">${icon('refresh')}</button><button aria-label="Share &amp; export">${icon('share')}</button>
      <button aria-label="Copy">${icon('content_copy')}</button><button aria-label="Show more options">${icon('more_vert')}</button></div></message-actions>`;
  const chips = t.suggestions?.length ? `<div class="follow-up-suggestions" aria-label="Suggested follow-ups">${t.suggestions.map((s) => `<button class="chip">${esc(s)}</button>`).join('')}</div>` : '';
  return `<model-response><div class="response-container">${drafts}${thinking}${responseBody(t)}${stopped}${toolbar}</div></model-response>${chips}`;
}

function conversation(turns: GeminiTurn[]): string {
  return turns
    .map((t) => `<div class="conversation-container"><user-query><div class="query-text"><p class="query-text-line">${esc(t.user)}</p></div><button aria-label="Edit">${icon('edit')}</button></user-query>${t.reply || t.plan ? modelResponse(t) : ''}</div>`)
    .join('');
}

function composer(o: GeminiPageOptions): string {
  const label = o.composerLabel ?? 'Enter a prompt here';
  const tool = o.tool
    ? `<button class="toolbox-drawer-item-deselect-button" aria-label="Deselect ${esc(o.tool)}"><span class="toolbox-drawer-item-label">${esc(o.tool)}</span>${icon('close')}</button>`
    : '';
  const send = o.generating
    ? `<button class="send-button stop" aria-label="Stop response">${icon('stop')}</button>`
    : `<button class="send-button" aria-label="Send message"${o.draft ? '' : ' aria-disabled="false"'}>${icon('send')}</button>`;
  return `<input-area-v2><rich-textarea><div class="ql-editor textarea" contenteditable="true" role="textbox" aria-multiline="true" aria-label="${label}" data-placeholder="Ask Gemini">${o.draft ? `<p>${esc(o.draft)}</p>` : ''}</div></rich-textarea>
    <toolbox-drawer><button aria-label="Tools">${icon('page_info')}Tools</button>${tool}</toolbox-drawer>
    <button aria-label="Open upload file menu">${icon('add')}</button><button aria-label="Microphone">${icon('mic')}</button>${send}</input-area-v2>
    <p class="disclaimer">Gemini can make mistakes, so double-check it</p>`;
}

/** A signed-in Gemini conversation page body. */
export function geminiPage(o: GeminiPageOptions = {}): string {
  const toast = o.toast ? `<div class="cdk-overlay-container"><mat-snack-bar-container><div class="mat-mdc-snack-bar-label" role="alert">${esc(o.toast)}</div><button>Dismiss</button></mat-snack-bar-container></div>` : '';
  return `${sidebar(o)}<main>${topBar(o)}<chat-window><div id="chat-history">${conversation(o.turns ?? [])}</div>${composer(o)}</chat-window></main>${toast}`;
}

/** A signed-out Gemini landing page (Sign in link, no conversation). */
export function geminiSignedOutPage(): string {
  return `<main><span class="bard-text">Gemini</span><p>Meet Gemini, your personal AI assistant</p>
    <a class="sign-in" aria-label="Sign in" href="https://accounts.google.com/ServiceLogin?continue=https://gemini.google.com/app">Sign in</a></main>`;
}

/** A long synthetic reply: `n` numbered paragraphs. */
export const longReply = (n: number) => Array.from({ length: n }, (_, i) => `Finding ${i + 1}: synthetic paragraph about topic ${i + 1} with enough words to look like research.`);

/** A synthetic delivery receipt as Gemini renders it: a JSON code block with a language header and copy button. */
export function geminiReceiptReply(receipt: object): string {
  return `<model-response><div class="response-container"><message-content class="model-response-text"><div class="markdown markdown-main-panel">
    <p>Findings for SYN-001: three key points.</p>
    <code-block><div class="code-block-decoration"><span>JSON</span><button aria-label="Copy code">${icon('content_copy')}</button></div><pre><code>${esc(JSON.stringify(receipt, null, 2))}</code></pre></code-block>
    </div></message-content><message-actions><button aria-label="Copy">${icon('content_copy')}</button></message-actions></div></model-response>`;
}
