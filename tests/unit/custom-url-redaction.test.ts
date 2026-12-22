/**
 * Conversation URLs of a `custom` research platform (#44, audit C1): no host
 * pattern can recognise them, so the configured addresses are masked by value
 * in logs, panel errors, the audit log and diagnostics. Synthetic URLs only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { SessionRegistry } from '../../src/research/SessionRegistry';
import { redactMessage, redact } from '../../src/shared/logging/logger';
import { redactPanelError } from '../../src/shared/privacy/panelError';
import { findPrivateLeaks, forgetConfiguredUrls, redactPrivate, rememberConfiguredUrl, withoutRefsAndPaths } from '../../src/shared/privacy/redaction';
import { redactAuditEntry } from '../../src/security/audit/AuditLog';
import type { AuditEntry } from '../../src/shared/types/messages';

const URL_ = 'https://chat.synthetic.example/room/canary-7f3a?view=full';
const MASK = '[private:configured-url]';

function area(seed: Record<string, unknown> = {}) {
  const data = { ...seed };
  return {
    data,
    get: async (k: string | string[]) => Object.fromEntries((Array.isArray(k) ? k : [k]).filter((x) => x in data).map((x) => [x, structuredClone(data[x])])),
    set: async (v: Record<string, unknown>) => void Object.assign(data, structuredClone(v)),
    remove: async (k: string | string[]) => void (Array.isArray(k) ? k : [k]).forEach((x) => delete data[x]),
  };
}

afterEach(() => forgetConfiguredUrls());

describe('configured custom conversation URLs (#44 C1)', () => {
  it('are masked by value in every text sink, with or without scheme, query or trailing punctuation', () => {
    expect(redactPrivate(`failed at ${URL_}`)).toContain('canary-7f3a');
    rememberConfiguredUrl(URL_);
    for (const t of [URL_, 'chat.synthetic.example/room/canary-7f3a', 'HTTPS://CHAT.synthetic.example/room/canary-7f3a#latest', 'https://chat.synthetic.example/room/canary-7f3a/reply/2']) {
      expect(redactPrivate(`failed at ${t}.`)).toBe(`failed at ${MASK}.`);
    }
    expect(redactMessage(`opened ${URL_}`)).toBe(`opened ${MASK}`);
    expect(JSON.stringify(redact({ error: `Error: ${URL_} refused` }))).not.toContain('canary-7f3a');
    expect(redactPanelError({ code: 'NOT_FOUND', message: `No page at ${URL_}`, retryable: false } as never).message).toBe(`No page at ${MASK}`);
    expect(withoutRefsAndPaths(`on ${URL_}`)).not.toContain('canary-7f3a');
    expect(JSON.stringify(redactAuditEntry({ action: { type: 'navigate', url: URL_ }, targetSummary: URL_ } as unknown as AuditEntry))).not.toContain('canary-7f3a');
    expect(findPrivateLeaks(`x ${URL_}`)).toEqual([expect.objectContaining({ kind: 'configured-url' })]);
  });

  it('leave other addresses alone: the same host elsewhere, a longer id, another host, a bare origin', () => {
    rememberConfiguredUrl(URL_);
    rememberConfiguredUrl('https://origin-only.synthetic.example/');
    rememberConfiguredUrl('not a url');
    for (const t of ['https://chat.synthetic.example/help', 'https://chat.synthetic.example/room/canary-7f3ab', 'https://evilchat.synthetic.example/room/canary-7f3a', 'https://origin-only.synthetic.example/docs']) expect(redactPrivate(t)).toBe(t);
  });

  it('are learnt from saved sessions: on create, on update and by the first read after a worker restart', async () => {
    const a = area();
    const reg = new SessionRegistry(a as never, { newId: () => 's1', now: () => 1 });
    await reg.create({ name: 'Synthetic other', platform: 'custom', role: 'researcher', transport: 'manual', conversationUrl: URL_ } as never);
    expect(redactPrivate(URL_)).toBe(MASK);
    await reg.update('s1', { conversationUrl: 'https://chat.synthetic.example/room/canary-second' });
    expect(redactPrivate('https://chat.synthetic.example/room/canary-second')).toBe(MASK);
    // The replaced address is still private.
    expect(redactPrivate(URL_)).toBe(MASK);

    forgetConfiguredUrls();
    expect(redactPrivate('https://chat.synthetic.example/room/canary-second')).toContain('canary-second');
    await new SessionRegistry(a as never).record('s1');
    expect(redactPrivate('https://chat.synthetic.example/room/canary-second')).toBe(MASK);
  });
});
