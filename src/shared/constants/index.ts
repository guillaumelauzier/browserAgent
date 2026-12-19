/** Timeouts and limits shared by all contexts (milliseconds unless noted). */
export const TIMEOUTS = {
  /** Default per page action (click/type/...). */
  action: 15_000,
  navigation: 30_000,
  /** Content-script ping during injection handshake. */
  contentPing: 1_500,
  /** How long to watch the page after an interaction for verification. */
  settle: 600,
  /** Maximum time to wait for the page to become quiet after an action. */
  settleMax: 2_500,
  screenshot: 5_000,
  approval: 5 * 60_000,
} as const;

export const LIMITS = {
  snapshotMaxElements: 300,
  elementTextLength: 120,
  extractTextLength: 20_000,
  auditMaxEntries: 5_000,
  timelineMaxEntries: 500,
  /** captureVisibleTab is rate limited by Chrome (~2 calls/second). */
  screenshotMinIntervalMs: 600,
} as const;

export const CONTENT_SCRIPT_FILE = 'content.js';
export const DB_NAME = 'browser-intelligence-agent';
export const DB_VERSION = 5;
