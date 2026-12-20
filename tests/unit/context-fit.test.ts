/**
 * Context budget enforcement (#174 PERF-25): only untrusted page blocks are
 * compressed, fences and the stable prefix stay intact. Synthetic text only.
 */
import { describe, expect, it } from 'vitest';
import { estimatePromptTokens, fitToContext } from '../../src/agent/context/contextFit';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from '../../src/agent/context/ContextManager';
import type { ChatMessage } from '../../src/agent/types';

const block = (label: string, lines: number) => `${label}:\n${UNTRUSTED_OPEN}\n${Array.from({ length: lines }, (_, i) => `${label} synthetic line ${i}, filler words for length.`).join('\n')}\n${UNTRUSTED_CLOSE}`;

describe('fitToContext (PERF-25)', () => {
  it('returns the messages unchanged when they fit', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'S' }, { role: 'user', content: block('PAGE', 5) }];
    const r = fitToContext(messages, [], 10_000);
    expect(r).toMatchObject({ fits: true, originalChars: 0, keptChars: 0 });
    expect(r.messages).toEqual(messages);
  });

  it('compresses the largest blocks first, keeps every fence pair, the system prompt and the text outside blocks', () => {
    const system = `System ${'rules '.repeat(200)}`;
    const user = `TASK GOAL: synthetic\n${block('CURRENT PAGE', 1500)}\n${block('VALUES', 3)}\nRECENT HISTORY\n- step one`;
    const messages: ChatMessage[] = [{ role: 'system', content: system }, { role: 'user', content: user }];
    const budget = 3000;
    expect(estimatePromptTokens(messages)).toBeGreaterThan(budget);
    const r = fitToContext(messages, [], budget);
    expect(r.fits).toBe(true);
    expect(r.fittedTokens).toBeLessThanOrEqual(budget);
    expect(r.messages[0]).toBe(messages[0]);
    const out = r.messages[1]!.content as string;
    expect(out.split(UNTRUSTED_OPEN)).toHaveLength(3);
    expect(out.split(UNTRUSTED_CLOSE)).toHaveLength(3);
    expect(out).toContain(block('VALUES', 3)); // the small block is untouched
    expect(out.startsWith('TASK GOAL: synthetic\nCURRENT PAGE:\n')).toBe(true);
    expect(out.endsWith('RECENT HISTORY\n- step one')).toBe(true);
    expect(out).toContain("characters omitted to fit the model's context");
    expect(r.keptChars).toBeLessThan(r.originalChars);
    // Input not mutated.
    expect(messages[1]!.content).toBe(user);
  });

  it('compresses text parts of multimodal messages and counts images', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: block('CURRENT PAGE', 1500) }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }];
    const before = estimatePromptTokens(messages);
    expect(before).toBeGreaterThan(1024);
    const r = fitToContext(messages, [], 3000);
    expect(r.fits).toBe(true);
    const parts = r.messages[0]!.content as { type: string }[];
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url']);
  });

  it('reports no fit when nothing compressible remains (system prompt and instruction are never cut)', () => {
    const messages: ChatMessage[] = [{ role: 'system', content: 'x'.repeat(40_000) }, { role: 'user', content: block('CURRENT PAGE', 50) }];
    const r = fitToContext(messages, [], 2000);
    expect(r.fits).toBe(false);
    expect(r.messages[0]).toBe(messages[0]);
  });
});
