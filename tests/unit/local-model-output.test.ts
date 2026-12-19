/**
 * Qwen3 / local-model answers over the OpenAI-compatible API: reasoning kept
 * apart from actions, tool calls recovered from text, malformed arguments
 * repaired or reported, cancellation and timeouts. The wire fixtures are
 * synthetic, shaped like Ollama's /v1/chat/completions output for a
 * Qwen3-family model; no live server is used.
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider, type FetchFn } from '../../src/agent/providers/OpenAICompatibleProvider';
import { normalizeArguments, recoverToolCalls, splitReasoning, supportsNoThinkSwitch } from '../../src/agent/providers/modelOutput';
import { requestToolCall } from '../../src/agent/llm';
import { parseDecision, toolsFor } from '../../src/agent/tools/browserTools';
import { classifyProviderError } from '../../src/agent/recovery/failureTaxonomy';
import { AgentError } from '../../src/shared/types/results';
import type { CompletionRequest } from '../../src/agent/types';

const OLLAMA = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 5_000 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (message: Record<string, unknown>, finish_reason = 'stop', usage?: Record<string, number>) => json({ id: 'chatcmpl-1', object: 'chat.completion', model: 'qwen3:8b', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason }], ...(usage && { usage }) });

function scripted(responses: (Response | Error | ((init: RequestInit) => Promise<Response>))[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
    const r = responses.shift();
    if (!r) throw new Error('no more responses');
    if (r instanceof Error) throw r;
    if (typeof r === 'function') return r(init);
    return r;
  };
  return { fetchFn, calls };
}

const act: CompletionRequest = { messages: [{ role: 'system', content: 'You control a browser.' }, { role: 'user', content: 'Open the pricing page.' }], tools: toolsFor('act'), toolChoice: 'required' };
const NAMES = toolsFor('act').map((t) => t.name);

describe('reasoning is kept apart from what the model does', () => {
  it('splits inline <think> blocks, a lone closing tag and an unterminated block', () => {
    expect(splitReasoning('<think>\nThe user wants pricing.\n</think>\n\nI will click it.')).toEqual({ content: 'I will click it.', reasoning: 'The user wants pricing.' });
    expect(splitReasoning('The template opened it.</think>Done.')).toEqual({ content: 'Done.', reasoning: 'The template opened it.' });
    expect(splitReasoning('<think>still thinking about whether to click e4')).toEqual({ content: '', reasoning: 'still thinking about whether to click e4', unterminated: true });
    expect(splitReasoning('Plain answer.')).toEqual({ content: 'Plain answer.' });
    expect(splitReasoning(null, 'separate field')).toEqual({ content: '', reasoning: 'separate field' });
  });

  it('a tool call drafted inside the reasoning is never acted on', async () => {
    const draft = '<think>Maybe <tool_call>{"name":"click","arguments":{"ref":"e9"}}</tool_call>? No, ask first.</think>I am not sure which link is pricing.';
    const { fetchFn } = scripted([answer({ content: draft })]);
    const r = await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn).complete(act);
    expect(r.message.toolCalls).toBeUndefined();
    expect(r.message.content).toBe('I am not sure which link is pricing.');
    expect(r.message.reasoning).toContain('Maybe');
  });

  it('reads Ollama\'s and vLLM\'s separate reasoning fields, and never sends reasoning back', async () => {
    const { fetchFn, calls } = scripted([
      answer({ content: '', reasoning: 'Pricing is in the nav.', tool_calls: [{ id: 'call_a1', type: 'function', function: { name: 'click', arguments: '{"ref":"e4"}' } }] }, 'tool_calls'),
      answer({ content: 'OK', reasoning_content: 'Trivial.' }),
    ]);
    const p = new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn);
    const r = await p.complete(act);
    expect(r.message).toEqual({ role: 'assistant', content: '', reasoning: 'Pricing is in the nav.', toolCalls: [{ id: 'call_a1', name: 'click', arguments: '{"ref":"e4"}' }] });
    expect((await p.complete({ messages: [{ role: 'user', content: 'hi' }] })).message).toMatchObject({ content: 'OK', reasoning: 'Trivial.' });
    // Replaying the first answer: the wire message has no reasoning field.
    const { fetchFn: f2, calls: c2 } = scripted([answer({ content: 'x' })]);
    await new OpenAICompatibleProvider(OLLAMA, undefined, f2).complete({ messages: [...act.messages, r.message] });
    expect(JSON.stringify(c2[0]!.body.messages)).not.toContain('Pricing is in the nav');
    expect(calls).toHaveLength(2);
  });
});

describe('Qwen3 tool calling over the OpenAI-compatible API', () => {
  it('a native tool call is parsed and validated like any other', async () => {
    const { fetchFn, calls } = scripted([answer({ content: '', tool_calls: [{ id: 'call_x', index: 0, type: 'function', function: { name: 'navigate', arguments: '{"url":"https://example.test/pricing"}' } }] }, 'tool_calls')]);
    const out = await requestToolCall({ provider: new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn), messages: act.messages, tools: act.tools!, parse: (c) => parseDecision(c, toolsFor('act')) });
    expect(out.call.name).toBe('navigate');
    expect(calls[0]!.body).toMatchObject({ model: 'qwen3:8b', tool_choice: 'required' });
  });

  it('recovers <tool_call> text when the server\'s parser missed it, only for offered tools', async () => {
    const text = '<think>pricing link is e4</think>\n<tool_call>\n{"name": "click", "arguments": {"ref": "e4",}}\n</tool_call>';
    const { fetchFn } = scripted([answer({ content: text })]);
    const r = await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn).complete(act);
    expect(r.recoveredToolCalls).toBe(true);
    expect(r.message.toolCalls).toEqual([{ id: 'recovered_0', name: 'click', arguments: '{"ref":"e4"}' }]);
    expect(r.message.content).toBe('');
    // A name that is not an offered tool, or no tools offered: plain text.
    expect(recoverToolCalls('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', NAMES)).toEqual([]);
    const { fetchFn: f2 } = scripted([answer({ content: text })]);
    expect((await new OpenAICompatibleProvider(OLLAMA, undefined, f2).complete({ messages: act.messages })).message.toolCalls).toBeUndefined();
  });

  it('recovers a bare or fenced JSON call, and leaves prose alone', () => {
    expect(recoverToolCalls('```json\n{"name":"scroll","arguments":{"direction":"down"}}\n```', NAMES)[0]).toMatchObject({ name: 'scroll', arguments: '{"direction":"down"}' });
    expect(recoverToolCalls('{"function":{"name":"click","arguments":"{\\"ref\\":\\"e2\\"}"}}', NAMES)[0]).toMatchObject({ name: 'click', arguments: '{"ref":"e2"}' });
    expect(recoverToolCalls('I would click the pricing link.', NAMES)).toEqual([]);
  });

  it('repairs fenced, trailing-comma and double-encoded arguments; leaves broken ones for the tool to report', () => {
    expect(normalizeArguments('```json\n{"ref":"e1"}\n```')).toBe('{"ref":"e1"}');
    expect(normalizeArguments('{"ref":"e1",}')).toBe('{"ref":"e1"}');
    expect(normalizeArguments('"{\\"ref\\":\\"e1\\"}"')).toBe('{"ref":"e1"}');
    expect(normalizeArguments({ ref: 'e1' })).toBe('{"ref":"e1"}');
    expect(normalizeArguments('')).toBe('{}');
    expect(normalizeArguments('{"ref": e1')).toBe('{"ref": e1');
  });

  it('malformed arguments go back to the model as a tool error, then the corrected call is used', async () => {
    const { fetchFn, calls } = scripted([
      answer({ content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'click', arguments: '{"ref": e1' } }] }, 'tool_calls'),
      answer({ content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'click', arguments: '{"ref":"e1"}' } }] }, 'tool_calls'),
    ]);
    const out = await requestToolCall({ provider: new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn), messages: act.messages, tools: act.tools!, parse: (c) => parseDecision(c, toolsFor('act')) });
    expect(out.call.id).toBe('c2');
    const second = calls[1]!.body.messages as { role: string; content: string }[];
    expect(second.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('corrected arguments') });
  });

  it('an answer cut off inside its reasoning gets more room and a nudge, not a failure', async () => {
    const { fetchFn, calls } = scripted([
      answer({ content: '<think>Let me think about every link on this page in detail…' }, 'length'),
      answer({ content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'click', arguments: '{"ref":"e4"}' } }] }, 'tool_calls'),
    ]);
    const out = await requestToolCall({ provider: new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn), messages: act.messages, tools: act.tools!, parse: (c) => parseDecision(c, toolsFor('act')) });
    expect(out.call.id).toBe('c3');
    expect(calls.map((c) => c.body.max_tokens)).toEqual([1024, 2048]);
    const replay = JSON.stringify(calls[1]!.body.messages);
    expect(replay).toContain('cut off before you called a tool');
    expect(replay).not.toContain('every link on this page');
  });

  it('gives up with an invalid-output error after the correction rounds', async () => {
    const { fetchFn } = scripted([answer({ content: 'Sure!' }), answer({ content: 'Sure!' }), answer({ content: 'Sure!' })]);
    const err = await requestToolCall({ provider: new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn), messages: act.messages, tools: act.tools!, parse: (c) => parseDecision(c, toolsFor('act')) }).catch((e: unknown) => e);
    expect(classifyProviderError(err).class).toBe('provider_invalid_output');
  });
});

describe('reasoning switch, cancellation and timeouts', () => {
  it('"reasoning off" appends /no_think to the last user message, for Qwen3 only', async () => {
    const { fetchFn, calls } = scripted([answer({ content: 'a' }), answer({ content: 'b' })]);
    await new OpenAICompatibleProvider({ ...OLLAMA, reasoning: 'off' }, undefined, fetchFn).complete(act);
    await new OpenAICompatibleProvider({ ...OLLAMA, model: 'llama3.1:8b', reasoning: 'off' }, undefined, fetchFn).complete(act);
    const last = (i: number) => (calls[i]!.body.messages as { content: string }[]).at(-1)!.content;
    expect(last(0)).toBe('Open the pricing page.\n\n/no_think');
    expect(last(1)).toBe('Open the pricing page.');
    expect(supportsNoThinkSwitch('Qwen3:8B')).toBe(true);
  });

  it('a request cancelled before it starts sends nothing', async () => {
    const { fetchFn, calls } = scripted([answer({ content: 'x' })]);
    const ctrl = new AbortController();
    ctrl.abort();
    const err = await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn).complete({ ...act, signal: ctrl.signal }).catch((e: unknown) => e);
    expect(classifyProviderError(err).class).toBe('provider_cancelled');
    expect(calls).toHaveLength(0);
  });

  it('a cancel during the retry wait ends it at once, with no second request', async () => {
    const ctrl = new AbortController();
    const { fetchFn, calls } = scripted([
      async () => {
        setTimeout(() => ctrl.abort(), 20);
        return json({ error: 'busy' }, 503);
      },
      answer({ content: 'should never be requested' }),
    ]);
    const err = await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn).complete({ ...act, signal: ctrl.signal }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgentError);
    expect(classifyProviderError(err).class).toBe('provider_cancelled');
    expect(calls).toHaveLength(1);
  });

  it('a timed-out local request is not resent (the server is still generating it)', async () => {
    const hang: (init: RequestInit) => Promise<Response> = (init) =>
      new Promise((_r, reject) => init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const { fetchFn, calls } = scripted([hang, hang]);
    const err = await new OpenAICompatibleProvider({ ...OLLAMA, timeoutMs: 30 }, undefined, fetchFn, 2, false).complete(act).catch((e: unknown) => e);
    expect(classifyProviderError(err).class).toBe('provider_timeout');
    expect(calls).toHaveLength(1);
  });

  it('Ollama\'s 403 names OLLAMA_ORIGINS and this extension, not an API key', async () => {
    const { fetchFn } = scripted([new Response('', { status: 403 })]);
    const err = (await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn, 0, false, 'chrome-extension://abcdefghijklmnop').complete(act).catch((e: unknown) => e)) as AgentError;
    expect(err.message).toContain('OLLAMA_ORIGINS');
    expect(err.message).toContain('chrome-extension://abcdefghijklmnop');
    expect(err.message).not.toContain('API key');
  });

  it('a missing model (404) names the pull command', async () => {
    const { fetchFn } = scripted([json({ error: { message: 'model "qwen3:8b" not found, try pulling it first' } }, 404)]);
    const err = (await new OpenAICompatibleProvider(OLLAMA, undefined, fetchFn, 0, false).complete(act).catch((e: unknown) => e)) as AgentError;
    expect(err.message).toContain('ollama pull qwen3:8b');
    expect(classifyProviderError(err).class).toBe('provider_missing_model');
  });
});
