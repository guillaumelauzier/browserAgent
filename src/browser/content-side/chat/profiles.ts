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
      'textarea[aria-label^="Ask" i]',
      '[contenteditable="true"][aria-label^="Ask" i]',
      '[contenteditable="true"][aria-placeholder*="Ask" i]',
      'textarea[placeholder*="follow" i]',
      'textarea[placeholder*="Ask" i]',
    ],
    send: ['button[data-testid="submit-button"]', 'button[aria-label="Submit"]', 'button[aria-label="Send"]'],
    stop: ['button[data-testid="stop-generating-response-button"]', 'button[aria-label="Stop generating response"]', 'button[aria-label="Stop"]'],
    userMessages: ['[data-testid="user-query"]', '.group\\/query', 'h1.group\\/query'],
    assistantMessages: ['[id^="markdown-content-"]', '[data-testid="answer"]'],
    login: ['button[data-testid="login-button"]', 'a[href*="/auth/signin"]'],
    errors: ['[data-testid="answer-error"]'],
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
      plan: [],
      running: ['[data-testid="research-progress"]', '[data-testid="deep-research-status"][data-state="running"]'],
      done: ['[data-testid="deep-research-status"][data-state="done"]'],
    },
  },
  gemini: {
    composer: ['rich-textarea .ql-editor[contenteditable="true"]', 'rich-textarea [contenteditable="true"]', 'div.ql-editor[contenteditable="true"]'],
    send: ['button.send-button', 'button[aria-label="Send message"]'],
    stop: ['button.stop', 'button[aria-label="Stop response"]'],
    userMessages: ['user-query', '.user-query-container'],
    assistantMessages: ['model-response', '.model-response-text'],
    login: ['a[href*="accounts.google.com/ServiceLogin"]', 'a[aria-label="Sign in"]'],
    errors: ['.error-message', 'model-response .response-error'],
    responseBody: ['message-content', '.markdown'],
    suggestions: ['[aria-label="Suggested follow-ups"] button', '.follow-up-suggestions button'],
    confirmation: { container: ['[role="alertdialog"]', 'mat-dialog-container[role="dialog"]'], buttons: ['button', '[role="button"]'] },
    interrupted: ['.stopped-draft-message', '[data-test-id="response-stopped"]'],
    conversationTitle: ['[role="navigation"] [aria-current="page"]', '.conversation.selected .conversation-title'],
    model: ['[data-test-id="bard-mode-menu-button"]', 'button[aria-label^="Open mode picker"]'],
    sources: ['sources-list a[href]', '.source-footnote a[href]'],
    research: {
      plan: ['deep-research-confirmation-widget', '[data-test-id="research-plan"]'],
      running: ['deep-research-immersive-panel .research-in-progress', '[data-test-id="research-in-progress"]'],
      done: ['deep-research-immersive-panel .research-complete', '[data-test-id="research-complete"]'],
    },
  },
};

/** Third-party challenge pages and widgets. The loop never interacts with them: it stops and asks the user. */
export const CAPTCHA_SELECTORS = [
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="recaptcha"]',
  'iframe[src*="hcaptcha"]',
  '#challenge-form',
  '#cf-challenge-running',
  '#challenge-stage',
  '.cf-turnstile',
  'input[name="cf-turnstile-response"]',
  'form#captcha-form',
];
