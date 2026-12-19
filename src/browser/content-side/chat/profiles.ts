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
  },
  perplexity: {
    composer: ['textarea#ask-input', '#ask-input[contenteditable="true"]', 'textarea[placeholder*="follow" i]', 'textarea[placeholder*="Ask" i]'],
    send: ['button[data-testid="submit-button"]', 'button[aria-label="Submit"]'],
    stop: ['button[data-testid="stop-generating-response-button"]', 'button[aria-label="Stop generating response"]'],
    userMessages: ['[data-testid="user-query"]', '.group\\/query', 'h1.group\\/query'],
    assistantMessages: ['[id^="markdown-content-"]', '[data-testid="answer"]'],
    login: ['button[data-testid="login-button"]', 'a[href*="/auth/signin"]'],
    errors: ['[data-testid="answer-error"]'],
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
