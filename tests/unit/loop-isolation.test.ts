import { describe, expect, it } from 'vitest';
import { claimedFiles, conversationConflict, conversationRef, redactConversationUrls, redactedConversationUrl } from '../../src/research/loop/isolation';
import { parseDriveFileId } from '../../src/research/loop/identity';
import type { LoopProject } from '../../src/research/loop/types';

const COORD = 'https://chatgpt.com/c/coord-0000-1111';
const PPLX = 'https://www.perplexity.ai/search/research-thread-abc123';
const proj = (id: string, status: LoopProject['status'], coordinatorUrl: string, pplx?: string): LoopProject => ({
  id,
  config: { projectName: `Project ${id}`, coordinatorUrl, agents: { perplexity: { role: 'r', enabled: true, ...(pplx && { url: pplx }) }, gemini: { role: 'r', enabled: true } }, verification: { mode: 'metadata', minChars: 1, publicationTimeoutMs: 60_000 }, researchTimeoutMs: 1, coordinatorTimeoutMs: 1 },
  status,
  phase: 'configured',
  sessionChecks: {},
  tabs: {},
  corrections: 0,
  autoContinue: true,
  createdAt: 0,
  updatedAt: 0,
});

describe('conversation references and redaction', () => {
  it('are stable, distinct and do not contain the conversation id', () => {
    const r = conversationRef(PPLX);
    expect(r).toMatch(/^perplexity#[0-9a-f]{8}$/);
    expect(r).toBe(conversationRef(`${PPLX}?x=1`));
    expect(r).not.toBe(conversationRef('https://www.perplexity.ai/search/another-thread-xyz789'));
    expect(conversationRef('https://evil.invalid/c/1')).toBe('unknown#00000000');
    const red = redactedConversationUrl(PPLX);
    expect(new URL(red).origin).toBe('https://www.perplexity.ai');
    expect(red).not.toContain('research-thread-abc123');
  });

  it('removes conversation URLs from free text but keeps other links', () => {
    const t = redactConversationUrls(`The tab now shows ${COORD}/x, not ${PPLX}. See https://docs.google.com/document/d/1Abc/edit.`);
    expect(t).not.toContain('coord-0000-1111');
    expect(t).not.toContain('research-thread-abc123');
    expect(t).toContain('[conversation perplexity#');
    expect(t).toContain('https://docs.google.com/document/d/1Abc/edit');
  });
});

describe('conversationConflict', () => {
  it('finds a conversation shared with another unfinished project, in any role', () => {
    const me = proj('me', 'draft', 'https://chatgpt.com/c/mine-0000-2222', PPLX);
    expect(conversationConflict('me', me.config, [me, proj('a', 'running', COORD, PPLX)])).toMatchObject({ session: 'perplexity', otherProject: 'Project a' });
    // The other project uses it as its coordinator: still a conflict for my coordinator.
    expect(conversationConflict('me', proj('me', 'draft', COORD).config, [proj('b', 'paused', COORD)])?.session).toBe('coordinator');
  });

  it('ignores finished projects, the project itself and unrelated conversations', () => {
    const me = proj('me', 'draft', COORD, PPLX);
    expect(conversationConflict('me', me.config, [me, proj('x', 'stopped', COORD, PPLX), proj('y', 'completed', COORD), proj('z', 'running', 'https://chatgpt.com/c/other-0000-3333')])).toBeUndefined();
  });
});

describe('claimedFiles and untrusted links', () => {
  it('collects verified files across projects', () => {
    const art = (fileId: string) => ({ fileId, name: 'n', mimeType: '', webViewLink: '', modifiedTime: '', method: 'drive_api' as const, content: 'metadata_only' as const, verifiedAt: 0 });
    const a = { assignments: [{ artifact: art('f1') }, {}, { artifact: art('f2') }] } as never;
    const b = { assignments: [{ artifact: art('f1') }, { artifact: art('f3') }] } as never;
    expect(claimedFiles([a, b]).sort()).toEqual(['f1', 'f2', 'f3']);
  });

  it('never takes a file id from a link on another host', () => {
    expect(parseDriveFileId('https://evil.invalid/document/d/1AbCdEfGhIjKlMnOp/edit')).toBeUndefined();
    expect(parseDriveFileId('javascript:alert(1)')).toBeUndefined();
  });
});
