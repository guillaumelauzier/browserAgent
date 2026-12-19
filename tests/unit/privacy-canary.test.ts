/**
 * Local-only diagnostics (#47, #44): synthetic canaries passed through the
 * existing redaction paths must not come out the other side. The privacy
 * scanner is the oracle, so a sink that leaks any canary shape fails here.
 *
 * Covered paths (src): research-loop audit URL and log text redaction
 * (research/loop/isolation.ts, used by ResearchLoopEngine), structured logger
 * value scrubbing (shared/logging/logger.ts + security/credentials.ts) and the
 * browser-action audit record (security/audit/AuditLog.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { CANARIES, CANARY_ID } from '../privacyCanaries';
import { scanText } from '../../scripts/privacy-scan.mjs';
import { redactConversationUrls, redactedConversationUrl } from '../../src/research/loop/isolation';
import { configureLogging, createLogger, recentLogs, type LogRecord } from '../../src/shared/logging/logger';
import { scrubSecrets } from '../../src/security/credentials';
import { redactAction } from '../../src/security/audit/AuditLog';

const CONVERSATIONS = ['chatgpt-conversation', 'gemini-conversation', 'perplexity-thread'].map((k) => CANARIES[k]!);
/** Credential shapes: provider keys, Google tokens and client secrets, bearer headers, GitHub tokens, AWS access keys, PEM private keys. */
const TOKENS = ['bearer-token', 'openai-key', 'anthropic-key', 'provider-key', 'google-api-key', 'google-oauth-token', 'google-oauth-secret', 'github-token', 'aws-access-key', 'private-key'].map((k) => CANARIES[k]!);

function expectNoLeak(out: string, canaries: readonly string[]) {
  for (const c of canaries) expect(out).not.toContain(c);
  expect(out).not.toContain(CANARY_ID);
  expect(scanText(out, 'diagnostic')).toEqual([]);
}

afterEach(() => configureLogging({ sinks: [] }));

describe('synthetic canaries do not reach local diagnostics', () => {
  it('research-loop audit URLs keep only the origin and a non-reversible reference', () => {
    for (const url of CONVERSATIONS) {
      const red = redactedConversationUrl(url);
      expectNoLeak(red, [url]);
      expect(red).toMatch(/^https:\/\/[a-z.]+\/#(chatgpt|gemini|perplexity)-[0-9a-f]{8}$/);
    }
  });

  it('research-loop error text has conversation URLs replaced', () => {
    const text = `Navigation failed for ${CONVERSATIONS.join(', ')}. Retry later.`;
    expectNoLeak(redactConversationUrls(text), CONVERSATIONS);
  });

  it('the structured logger scrubs token-shaped values in records and the recent-log ring', () => {
    const records: LogRecord[] = [];
    configureLogging({ sinks: [(r) => records.push(r)] });
    const log = createLogger('canary');
    for (const t of TOKENS) log.error('provider request failed', { error: `401 from provider: ${t}`, nested: { detail: `retry with ${t}` }, apiKey: t });
    expectNoLeak(JSON.stringify(records), TOKENS);
    expectNoLeak(JSON.stringify(recentLogs()), TOKENS);
    for (const t of TOKENS) expectNoLeak(scrubSecrets(`failed: ${t}`), [t]);
  });

  it('the browser-action audit record omits typed text', () => {
    const typed = `${CONVERSATIONS[0]!} ${TOKENS[0]!}`;
    const rec = redactAction({ type: 'type', target: { label: 'Notes' }, text: typed });
    expectNoLeak(JSON.stringify(rec), [typed]);
    expect(rec.text).toBe(`[${typed.length} chars]`);
  });
});
