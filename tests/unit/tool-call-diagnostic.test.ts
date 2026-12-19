/**
 * #144: "Test tool calling" tells apart a model without tool support, a
 * request that failed, an answer that is not a valid completion, a call
 * written only in the reasoning, an answer cut off, text instead of a call,
 * wrong arguments, and a working call. Synthetic server and answers only.
 */
import { describe, expect, it } from 'vitest';
import { diagnoseToolCalling } from '../../src/agent/providers/toolCallDiagnostic';
import { AgentError } from '../../src/shared/types/results';
import type { CompletionRequest, CompletionResponse, ModelProvider } from '../../src/agent/types';

const LOCAL = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b' };
const REMOTE = { baseUrl: 'https://llm.example.test/v1', model: 'm' };

function ollamaServer(o: { tools?: boolean; native?: { tool_calls?: unknown[]; thinking?: string } } = {}) {
  const calls: string[] = [];
  const fetchFn = async (url: string): Promise<Response> => {
    const path = new URL(url).pathname;
    calls.push(path);
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
    if (path === '/api/tags') return json({ models: [{ name: 'qwen3:8b' }] });
    if (path === '/api/version') return json({ version: '0.12.0' });
    if (path === '/api/show') return json({ capabilities: ['completion', ...(o.tools === false ? [] : ['tools']), 'thinking'] });
    if (path === '/api/ps') return json({ models: [] });
    if (path === '/api/chat') return json({ message: { role: 'assistant', content: '', ...o.native } });
    return new Response('not found', { status: 404 });
  };
  return { fetchFn, calls };
}

function model(reply: CompletionResponse | Error): ModelProvider & { requests: CompletionRequest[] } {
  const requests: CompletionRequest[] = [];
  return {
    requests,
    complete: async (r) => {
      requests.push(r);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}
const call = (args: string, name = 'report_status'): CompletionResponse => ({ message: { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name, arguments: args }] }, finishReason: 'tool_calls', usage: { inputTokens: 120, outputTokens: 12 } });
const stage = (r: Awaited<ReturnType<typeof diagnoseToolCalling>>, id: string) => r.stages.find((s) => s.id === id);

describe('tool-calling diagnostic (#144)', () => {
  it('works: capability, request, response, structured call, arguments and a local no-op execution', async () => {
    const srv = ollamaServer();
    const p = model(call('{"status":"ok","number":7}'));
    const r = await diagnoseToolCalling({ config: LOCAL, provider: p, fetchFn: srv.fetchFn });
    expect(r.verdict).toBe('works');
    expect(r.stages.map((s) => [s.id, s.ok])).toEqual([
      ['capability', true],
      ['request', true],
      ['response', true],
      ['tool_call', true],
      ['arguments', true],
      ['execution', true],
      ['native_api', null],
    ]);
    // The same kind of request as an agent decision: tools offered, a call required, the inference phase.
    expect(p.requests[0]).toMatchObject({ toolChoice: 'required', phase: 'inference', tools: [expect.objectContaining({ name: 'report_status' })] });
    expect(srv.calls).not.toContain('/api/chat');
  });

  it('no capability: the server says the model has no tools, and no prompt is sent', async () => {
    const p = model(call('{}'));
    const r = await diagnoseToolCalling({ config: LOCAL, provider: p, fetchFn: ollamaServer({ tools: false }).fetchFn });
    expect(r.verdict).toBe('no_capability');
    expect(p.requests).toHaveLength(0);
  });

  it('request failed vs invalid response', async () => {
    const timedOut = await diagnoseToolCalling({ config: REMOTE, provider: model(new AgentError('MODEL_ERROR', 'Model request timed out after 60 s.', true, { reason: 'timeout' })) });
    expect(timedOut.verdict).toBe('request_failed');
    expect(stage(timedOut, 'request')).toMatchObject({ ok: false, detail: 'Model request timed out after 60 s.' });
    const junk = await diagnoseToolCalling({ config: REMOTE, provider: model(new AgentError('MODEL_ERROR', 'Model provider returned invalid JSON.', true, { reason: 'invalid_json' })) });
    expect(junk.verdict).toBe('invalid_response');
  });

  it('a call written only inside the reasoning is named as such (and compared with the native API)', async () => {
    const srv = ollamaServer({ native: { tool_calls: [{ function: { name: 'report_status', arguments: { status: 'ok', number: 7 } } }] } });
    const reply: CompletionResponse = { message: { role: 'assistant', content: '', reasoning: 'I will call <tool_call>{"name":"report_status","arguments":{"status":"ok","number":7}}</tool_call>' }, finishReason: 'stop' };
    const r = await diagnoseToolCalling({ config: LOCAL, provider: model(reply), fetchFn: srv.fetchFn });
    expect(r.verdict).toBe('call_in_reasoning_only');
    expect(r.advice).toMatch(/Reasoning to Off/);
    expect(stage(r, 'native_api')).toMatchObject({ ok: true });
  });

  it('cut off, text instead of a call, and the native API comparison', async () => {
    const cut = await diagnoseToolCalling({ config: REMOTE, provider: model({ message: { role: 'assistant', content: '' }, finishReason: 'length', reasoningCutOff: true }) });
    expect(cut.verdict).toBe('cut_off');
    const srv = ollamaServer({ native: { tool_calls: [{ function: { name: 'report_status', arguments: {} } }] } });
    const text = await diagnoseToolCalling({ config: LOCAL, provider: model({ message: { role: 'assistant', content: 'OK, the status is ok.' }, finishReason: 'stop' }), fetchFn: srv.fetchFn });
    expect(text.verdict).toBe('no_tool_call');
    expect(text.advice).toMatch(/native API returned a tool call/);
    expect(srv.calls).toContain('/api/chat');
  });

  it('wrong tool, invalid JSON and wrong values are argument problems; a recovered call still works', async () => {
    expect((await diagnoseToolCalling({ config: REMOTE, provider: model(call('{}', 'navigate')) })).verdict).toBe('bad_arguments');
    expect((await diagnoseToolCalling({ config: REMOTE, provider: model(call('{status:')) })).verdict).toBe('bad_arguments');
    const wrong = await diagnoseToolCalling({ config: REMOTE, provider: model(call('{"status":"ok","number":8}')) });
    expect(wrong.verdict).toBe('bad_arguments');
    expect(stage(wrong, 'arguments')?.detail).toMatch(/number is 8, expected 7/);
    const recovered = await diagnoseToolCalling({ config: REMOTE, provider: model({ ...call('{"status":"ok","number":7}'), recoveredToolCalls: true }) });
    expect(recovered.verdict).toBe('works_recovered');
  });
});
