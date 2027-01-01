/**
 * Platform-specific page knowledge for the research loop (Milestone 7).
 *
 * Everything that depends on a chat site's markup lives here and nowhere
 * else. Each list is tried in order; the semantic fallbacks in ChatPage
 * (role="textbox", buttons named "Send"/"Stop", role="alert") cover markup
 * changes the selectors miss. These selectors describe the sites as of
 * late 2026 and were exercised only against the fixtures in the tests; when a
 * site changes, update its profile.
 */
export type ChatPlatform = 'chatgpt' | 'perplexity' | 'gemini';

export interface ChatProfile {
  composer: string[];
  send: string[];
  stop: string[];
  userMessages: string[];
  assistantMessages: string[];
  /** Explicit role-labelled alternate conversation wrappers, not arbitrary page text. */
  turnMessages?: { user: string[]; assistant: string[] };
  /** Narrow, read-only fallback for a landmark with unlabelled turns and distinct turn action controls. */
  semanticActions?: { copy: string; edit: string; good: string; bad: string; audio: string; regenerate: string; responseCopy: string };
  /** Elements that mean the user is signed out. */
  login: string[];
  /** Error banners inside the conversation (rate limits, failed generations). */
  errors: string[];
  /**
   * Deep-research markup (optional, #33/#34): a plan card waiting for the
   * user's approval, a running-research indicator and a finished report.
   * Read only: the plan's approval button is never clicked by the extension.
   */
  research?: { plan: string[]; running: string[]; done: string[] };
  /** Provider-owned composer and transcript controls, never generic page inputs. */
  researcher?: { composerScope: string; selectedConversation: string; streaming: string; replyExtras?: string };
  /*
   * Latest-response signals (Milestone 03, optional). Read only, and only for
   * the latest assistant response (ChatPage scopes them); never clicked.
   * Semantic (role/aria) selectors come first, class selectors last.
   * Synthetic, approximating the public UI; not live-verified.
   */
  /**
   * The wrapper of one exchange (question, sources, answer), used to find
   * what is attached to the latest response outside its own element
   * (Perplexity shows sources above the answer text). Optional.
   */
  turn?: string[];
  /** The reply text inside a response, without icon ligatures or action-button labels. */
  responseBody?: string[];
  /** Optional follow-up suggestion chips or "Related" questions under the latest reply. */
  suggestions?: string[];
  /** A confirmation prompt (container) and its answer buttons, inside the latest reply or in an open dialog. */
  confirmation?: { container: string[]; buttons: string[] };
  /** A "response stopped" notice inside or under the latest reply. */
  interrupted?: string[];
  /** The selected conversation's title in the sidebar, or the page heading. */
  conversationTitle?: string[];
  /** The model picker's current label. */
  model?: string[];
  /** The search or research mode control's current label. */
  mode?: string[];
  /** Source or citation links attached to the latest reply. */
  sources?: string[];
}

export const CHAT_PROFILES: Record<ChatPlatform, ChatProfile> = {
  chatgpt: {
    composer: ['#prompt-textarea[contenteditable="true"]', '#prompt-textarea', 'textarea[name="prompt-textarea"]', 'form [contenteditable="true"][role="textbox"]'],
    send: ['button[data-testid="send-button"]', 'button#composer-submit-button', 'form button[aria-label="Send prompt"]'],
    stop: ['button[data-testid="stop-button"]', 'button[aria-label="Stop streaming"]', 'button[aria-label="Stop generating"]'],
    userMessages: ['[data-message-author-role="user"]'],
    assistantMessages: ['[data-message-author-role="assistant"]'],
    // Alternate ChatGPT layout: role on the turn rather than the inner message.
    // Restrict it to main conversation turns; never infer authorship from code blocks or headings.
    turnMessages: {
      // Some conversation landmarks use role=main rather than the main tag.
      // A standalone article is eligible only with BOTH the explicit turn
      // role and conversation-turn test id; arbitrary code blocks never qualify.
      user: [':is(main, [role="main"]) article[data-turn="user"], :is(main, [role="main"]) [data-testid^="conversation-turn-"][data-turn="user"], article[data-testid^="conversation-turn-"][data-turn="user"]'],
      assistant: [':is(main, [role="main"]) article[data-turn="assistant"], :is(main, [role="main"]) [data-testid^="conversation-turn-"][data-turn="assistant"], article[data-testid^="conversation-turn-"][data-turn="assistant"]'],
    },
    // Feedback controls identify an assistant turn; Edit identifies a user turn.
    // Require BOTH sides, Copy, and unambiguous bounded sibling bodies in ChatPage.
    // Names are exact, never text substring guesses or arbitrary code blocks.
    semanticActions: {
      copy: ':is(button,[role="button"]):is([data-testid="copy-turn-action-button"],[aria-label="Copy"],[aria-label="Copy response" i],[aria-label="Copy message"])',
      edit: ':is(button,[role="button"]):is([data-testid="edit-turn-action-button"],[aria-label="Edit message"],[aria-label="Edit prompt"])',
      good: ':is(button,[role="button"]):is([data-testid="good-response-turn-action-button"],[title="Good response" i])',
      bad: ':is(button,[role="button"]):is([data-testid="bad-response-turn-action-button"],[title="Bad response" i])',
      audio: ':is(button,[role="button"]):is([aria-label="Read aloud" i],[data-testid="voice-play-turn-action-button"])',
      regenerate: ':is(button,[role="button"]):is([aria-label="Regenerate response" i],[aria-label="Retry response" i])',
      responseCopy: ':is(button,[role="button"])[aria-label="Copy response" i]',
    },
    login: ['[data-testid="login-button"]', 'a[href*="/auth/login"]'],
    errors: ['[data-testid="conversation-error"]', '.text-token-text-error'],
    turn: ['article[data-testid^="conversation-turn-"]'],
    responseBody: ['.markdown'],
    suggestions: ['[data-testid="follow-up-suggestions"] button', '[data-testid="suggestion-chip"]'],
    confirmation: { container: ['[role="alertdialog"]', '[role="dialog"][data-testid="confirmation-dialog"]', '[data-testid="tool-confirmation"]'], buttons: ['button', '[role="button"]'] },
    interrupted: ['[data-testid="response-stopped"]'],
    conversationTitle: ['nav [aria-current="page"]', 'nav a[data-active]'],
    model: ['button[data-testid="model-switcher-dropdown-button"]', '[aria-label^="Model selector"]'],
  },
  perplexity: {
    composer: [
      'textarea#ask-input',
      '#ask-input[contenteditable="true"]',
      // Milestone 03 (#33): semantic "Ask a follow-up" / "Ask anything" composers (textarea or contenteditable).
      'textarea[aria-label*="follow-up" i]',
      '[contenteditable="true"][aria-label*="follow-up" i]',
      'textarea:is([aria-label^="Ask anything" i], [aria-label^="Ask Perplexity" i], [placeholder^="Ask a follow-up" i], [placeholder^="Ask anything" i])',
      '[contenteditable="true"]:is([aria-label^="Ask anything" i], [aria-label^="Ask Perplexity" i], [aria-placeholder^="Ask a follow-up" i], [aria-placeholder^="Ask anything" i])',
      '[data-lexical-editor="true"][contenteditable="true"][role="textbox"]:is([data-placeholder^="Ask a follow-up" i],[data-placeholder^="Ask anything" i])',
      'form:has(button:is([data-testid="submit-button"],[aria-label="Submit"])) [data-lexical-editor="true"][contenteditable="true"][role="textbox"]',
    ],
    send: ['button[data-testid="submit-button"]', 'button[aria-label="Submit"]', 'button[aria-label="Send"]'],
    stop: ['button[data-testid="stop-generating-response-button"]', 'button[aria-label="Stop generating response"]', 'button[aria-label="Stop"]'],
    userMessages: ['[data-testid="user-query"]', '.group\\/query', 'h1.group\\/query'],
    // Current conversation UI: the message bubble is labelled by its own
    // Edit query and Copy query controls. This can coexist with older turns.
    turnMessages: {
      user: ['[class~="group/user-bubble"]:has(button[aria-label="Edit query"]):has(button[aria-label="Copy query"])'],
      assistant: [],
    },
    assistantMessages: ['[id^="markdown-content-"]', '[data-testid="answer"]'],
    login: ['button[data-testid="login-button"]', 'a[href*="/auth/signin"]'],
    errors: ['[data-testid="answer-error"]', '[data-testid="query-limit-notice"]', '[data-testid="research-error"]'],
    researcher: {
      composerScope: '[data-testid="composer"], [data-testid="follow-up-composer"]',
      selectedConversation: 'nav a[aria-current="page"][href*="/search/"], nav a[aria-current="page"][href*="/session/"]',
      streaming: '[aria-busy="true"], [data-state="streaming"], [data-testid="answer-streaming"]',
      replyExtras: '[data-testid="action-confirmation"], [data-testid="related-questions"], [data-testid="sources"], [data-testid="sources-list"]',
    },
    turn: ['[data-testid="thread-entry"]', '[data-testid="query-block"]', '[data-testid="answer-block"]'],
    responseBody: ['.prose'],
    suggestions: ['[data-testid="related-questions"] [role="button"]', '[data-testid="related-questions"] button', '[data-testid="related-question"]'],
    confirmation: { container: ['[role="alertdialog"]', '[data-testid="confirmation-request"]', '[data-testid="action-confirmation"]', '[role="group"][aria-label*="confirm" i]'], buttons: ['button', '[role="button"]'] },
    interrupted: ['[data-testid="answer-stopped"]', '[data-testid="answer-interrupted"]'],
    conversationTitle: ['[data-testid="thread-title"]', 'h1[data-testid="user-query"]'],
    // Model and mode are evidence only (owner decision: drift warns, never stops); the picker is never touched.
    model: ['button[aria-label="Choose a model"]', 'button[data-testid="model-selector"]', 'button[aria-label^="Model" i]'],
    mode: ['[role="radiogroup"][aria-label="Search mode"] [aria-checked="true"]', '[data-testid="search-mode"] [aria-pressed="true"]', '[role="tablist"][aria-label*="mode" i] [aria-selected="true"]'],
    sources: ['[data-testid="sources"] a[href]', '[data-testid="source-item"] a[href]', '[data-testid="sources-list"] a[href]', '[aria-label="Sources"] a[href]', '.citation a[href]'],
    research: {
      plan: ['[data-testid="research-plan"][data-state="awaiting-approval"]'],
      running: ['[data-testid="research-progress"]:not([data-state="done"]):not([data-state="failed"])', '[data-testid="deep-research-status"]:is([data-state="running"],[data-state="queued"])'],
      done: ['[data-testid="deep-research-status"][data-state="done"]', '[data-testid="research-progress"][data-state="done"]'],
    },
  },
  gemini: {
    /*
     * Gemini (#34, Milestone 03). Synthetic, approximating the public UI; not
     * live-verified. Semantic attributes first (aria-label, placeholder,
     * role), Angular custom elements next, classes last. One exchange is a
     * `.conversation-container` holding a `user-query` and a `model-response`;
     * the reply text is the `message-content` inside the response, never its
     * toolbar ("Show drafts", copy, thumbs), the "Show thinking" panel or the
     * drafts carousel. The model picker and the selected tool are evidence
     * only: the extension never opens or changes them.
     */
    composer: [
      'rich-textarea [contenteditable="true"][role="textbox"]',
      '[contenteditable="true"][aria-label="Enter a prompt here" i]',
      '[contenteditable="true"][aria-label*="Ask Gemini" i]',
      '[contenteditable="true"][data-placeholder*="Ask Gemini" i]',
      'rich-textarea .ql-editor[contenteditable="true"]',
      'rich-textarea [contenteditable="true"]',
      'div.ql-editor[contenteditable="true"]',
      'textarea[aria-label="Enter a prompt here" i]',
      'textarea[aria-label*="Ask Gemini" i]',
      'textarea[placeholder*="Ask Gemini" i]',
    ],
    // The Send button turns into the Stop button in place (same slot, class `stop`): never read a Stop as Send.
    send: ['button[aria-label="Send message"]', 'button.send-button:not(.stop)'],
    stop: ['button[aria-label="Stop response"]', 'button[aria-label="Stop generating"]', 'button.send-button.stop', 'button.stop'],
    userMessages: ['user-query', '.user-query-container'],
    assistantMessages: ['model-response', '.model-response-text'],
    // Signed out: a Google sign-in link or button (the signed-in account menu has none of these).
    login: ['a[href*="accounts.google.com/ServiceLogin"]', 'a[href*="accounts.google.com/v3/signin"]', 'a[aria-label="Sign in"]', 'button[aria-label="Sign in"]'],
    // In-conversation failures; transient toasts ("Something went wrong") are read through role="alert" with the error wording.
    errors: ['.error-message', 'model-response .response-error', '[data-test-id="response-error"]', '[data-test-id="quota-exhausted"]', '[data-test-id="research-error"]'],
    researcher: {
      composerScope: 'input-area-v2, input-area, [data-test-id="composer"]',
      selectedConversation: ':is(nav, [role="navigation"]) a:is([aria-current="page"], .conversation.selected)[href]',
      streaming: '[aria-busy="true"], [data-state="streaming"], [data-test-id="response-streaming"]',
      replyExtras: 'model-thoughts, message-actions, .drafts-container, follow-up-suggestions, .follow-up-suggestions',
    },
    turn: ['.conversation-container', '[data-test-id="conversation-turn"]'],
    responseBody: ['message-content.model-response-text', 'message-content', '.markdown.markdown-main-panel'],
    suggestions: ['[aria-label="Suggested follow-ups"] button', '[aria-label="Suggested follow-ups"] [role="button"]', 'follow-up-suggestions button', '.follow-up-suggestions button'],
    confirmation: { container: ['[role="alertdialog"]', 'mat-dialog-container[role="dialog"]'], buttons: ['button', '[role="button"]'] },
    interrupted: ['[data-test-id="response-stopped"]', 'model-response .stopped-response-message', '.stopped-draft-message'],
    conversationTitle: [
      '[role="navigation"] [aria-current="page"] .conversation-title',
      'conversations-list .conversation.selected .conversation-title',
      '.conversation.selected .conversation-title',
      '[role="navigation"] [aria-current="page"]',
      '[data-test-id="conversation-title"]',
    ],
    // Label text only (no dropdown icon ligature); the whole button is the fallback.
    model: [
      '[data-test-id="bard-mode-menu-button"] .logo-pill-label-container',
      'button[aria-label^="Open mode picker"] .logo-pill-label-container',
      '[data-test-id="bard-mode-menu-button"]',
      'button[aria-label^="Open mode picker"]',
    ],
    // The tool selected in the toolbox ("Deep Research", "Canvas"), when one is.
    mode: ['toolbox-drawer [aria-pressed="true"] .toolbox-drawer-item-label', '.toolbox-drawer-item-deselect-button .toolbox-drawer-item-label', 'toolbox-drawer [aria-pressed="true"]', '.toolbox-drawer-item-deselect-button'],
    sources: ['sources-list a[href]', '.source-footnote a[href]'],
    research: {
      plan: ['deep-research-confirmation-widget', '[data-test-id="research-plan"]'],
      running: ['deep-research-immersive-panel .research-in-progress', '[data-test-id="research-in-progress"]', 'deep-research-immersive-panel[data-state="running"]'],
      done: ['deep-research-immersive-panel .research-complete', '[data-test-id="research-complete"]'],
    },
  },
};
