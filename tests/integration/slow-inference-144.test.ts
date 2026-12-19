/**
 * #144 Live Test 02/03 regression: slow local inference. A Qwen3-style model
 * served by an OpenAI-compatible local server (synthetic, streamed answers)
 * that is slow to start, reasons for long, or stops sending. Each case must
 * end in a bounded, accurately explained state, never in one long timeout:
 * - simple page reads never reach the model at all;
 * - interpreting and answering run with reasoning off (Qwen3 /no_think);
 * - a decision or answer that reasons past its budget is asked once more
 *   without reasoning;
 * - a model that sends nothing hits the first-token limit, and the pause
 *   message says so;
 * - pausing cancels the request in flight;
 * - progress and stage timings are recorded.
 */
import { describe, expect, it } from 'vitest';
import { ExecutionOrchestrator, describeProgress } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import type { ModelProvider, ModelProviderConfig, RequestLimits, TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS, mergeSettings } from '../../src/shared/types/settings';
import { chatLikeBrowser } from '../fixtures/chatLikePage';

const cfg: ModelProviderConfig = { baseUrl: 'http://localhost:11434/v1', model: 'qwen3:8b', supportsVision: false, timeoutMs: 60_000 };
const enc = new TextEncoder();

interface Sent {
  stream: boolean;
  user: string;
  signal?: AbortSignal | null;
}

/** A streamed answer; with hang, the stream stays open after the chunks (until the request is aborted). */
function sse(chunks: object[], hang = false): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
      if (!hang) {
        c.enqueue(enc.encode('data: [DONE]\n\n'));
        c.close();
      }
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}
const delta = (d: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const answer = (text: string) => [delta({ role: 'assistant' }), delta({ content: text }), delta({}, 'stop'), { choices: [], usage: { prompt_tokens: 900, completion_tokens: 30 } }];

function setup(o: { config?: Partial<ModelProviderConfig>; limits?: RequestLimits; reply: (sent: Sent, n: number) => Response | Promise<Response> }) {
  const browser = chatLikeBrowser();
  const sent: Sent[] = [];
  const fetchFn = async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { stream?: boolean; messages: { role: string; content: string }[] };
    const s: Sent = { stream: body.stream === true, user: body.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n'), signal: init.signal };
    sent.push(s);
    return o.reply(s, sent.length);
  };
  const config = { ...cfg, ...o.config };
  const inner = withRequestPolicy(new OpenAICompatibleProvider(config, undefined, fetchFn, 0, false), config);
  // Short limits stand in for the real ones (the policy keeps limits that a caller sets).
  const provider: ModelProvider = o.limits ? { complete: (r) => inner.complete({ ...r, limits: o.limits }) } : inner;
  const repo = new MemoryTaskRepository();
  const orch = new ExecutionOrchestrator({
    repo,
    executeAction: browser.execute,
    getProvider: async () => provider,
    getSettings: async () => mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' }),
    getTab: async () => browser.tab() as never,
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    runtimeContext: async () => 4_096,
    describeProvider: async () => config,
  });
  const run = async (instruction: string): Promise<TaskRecord> => {
    const t = await orch.start({ instruction, tabId: 1 });
    await orch.idle(t.id);
    return orch.get(t.id);
  };
  return { orch, repo, browser, sent, run };
}

const SUMMARY = 'Summarize this conversation. Do not interact with any elements.';

describe('#144 slow local inference', () => {
  it('the owner’s Test 02 and Test 03 prompts never reach the model, however slow it is', async () => {
    for (const prompt of ['Extract the visible text from the current webpage. Do not interact with any elements.', 'Extract all links from the current webpage. Do not interact with any elements.']) {
      const s = setup({ reply: () => new Promise<Response>(() => undefined) }); // a model that never answers
      const t = await s.run(prompt);
      expect(t.status).toBe('completed');
      expect(s.sent).toHaveLength(0);
      expect(t.stats.modelCalls).toBe(0);
    }
  });

  it('an answer from the page: one streamed request, reasoning off (Qwen3 /no_think), the read compressed to the 4,096-token context', async () => {
    const s = setup({ reply: () => sse(answer('A weekly plan.')) });
    const t = await s.run(SUMMARY);
    expect(t.status).toBe('completed');
    expect(t.summary).toBe('A weekly plan.');
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]!.stream).toBe(true);
    expect(s.sent[0]!.user.trim().endsWith('/no_think')).toBe(true);
    expect(t.metrics?.stages).toMatchObject({ planningMs: 0 });
    expect(t.metrics?.recent.at(-1)).toMatchObject({ purpose: 'answering from the page read', promptTokens: 900, finish: 'stop' });
  });

  it('a model that reasons past its budget without answering is asked once more with reasoning off: 2 calls, then done', async () => {
    const s = setup({
      config: { reasoning: 'default' },
      reply: (sent) => (sent.user.includes('/no_think') ? sse(answer('A weekly plan.')) : sse([delta({ role: 'assistant' }), ...Array.from({ length: 8 }, () => delta({ reasoning: 'Let me think about this page again. '.repeat(25) }))], true)),
    });
    const t = await s.run(SUMMARY);
    expect(t.status).toBe('completed');
    expect(t.summary).toBe('A weekly plan.');
    expect(s.sent).toHaveLength(2);
    expect(s.sent[0]!.user).not.toContain('/no_think');
    expect(s.sent[1]!.user).toContain('/no_think');
    expect(t.stats.modelCalls).toBe(2);
    expect(t.metrics?.model.retries).toBe(1);
    expect(t.metrics?.recent[0]).toMatchObject({ error: 'MODEL_ERROR', limit: 'reasoning_budget' });
    expect(t.log.some((e) => /reasoned for [\d,]+ characters without starting its answer; asked again with reasoning off/.test(e.text))).toBe(true);
  });

  it('a model that sends nothing hits the first-token limit: paused, with the cause, not "raise the timeout"', async () => {
    const s = setup({ limits: { totalMs: 60_000, firstTokenMs: 40, idleMs: 40 }, reply: () => sse([], true) });
    const t = await s.run(SUMMARY);
    expect(t.status).toBe('paused');
    expect(t.error).toMatch(/^While answering from the page read: No answer from the model within .*nothing was received/);
    expect(t.error).toMatch(/still loading or reading the prompt.*ollama ps/);
    expect(t.error).not.toMatch(/raise the timeout/i);
    expect(t.metrics?.recent.at(-1)).toMatchObject({ limit: 'first_token' });
    expect(s.sent).toHaveLength(1); // a local server is never sent the same request again behind the user's back
  });

  it('a model that stops sending mid-answer hits the idle limit, and the message gives what had arrived', async () => {
    const s = setup({ limits: { totalMs: 60_000, firstTokenMs: 1_000, idleMs: 40 }, reply: () => sse([delta({ role: 'assistant' }), delta({ reasoning: 'r'.repeat(812) })], true) });
    const t = await s.run(SUMMARY);
    expect(t.status).toBe('paused');
    expect(t.error).toMatch(/stopped sending for .* after 812 characters of reasoning and 0 of answer/);
    expect(t.error).toMatch(/The answer started.*stopped arriving/);
    expect(t.metrics?.recent.at(-1)).toMatchObject({ limit: 'idle', reasoningChars: 812 });
  });

  it('pausing cancels the request in flight; resuming sends a new one and completes', async () => {
    let release: (() => void) | undefined;
    const s = setup({
      reply: (_sent, n) =>
        n === 1
          ? new Promise<Response>((_r, reject) => {
              release = () => reject(new DOMException('aborted', 'AbortError'));
              s.sent[0]!.signal?.addEventListener('abort', () => release?.());
            })
          : sse(answer('A weekly plan.')),
    });
    const t0 = await s.orch.start({ instruction: SUMMARY, tabId: 1 });
    for (let i = 0; i < 50 && s.sent.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(s.sent).toHaveLength(1);
    await s.orch.pause(t0.id);
    await s.orch.idle(t0.id);
    expect(s.sent[0]!.signal?.aborted).toBe(true);
    let t = await s.orch.get(t0.id);
    expect(t.status).toBe('paused');
    expect(t.log.some((e) => e.text.includes('pending model request was cancelled'))).toBe(true);
    await s.orch.resume(t0.id);
    await s.orch.idle(t0.id);
    t = await s.orch.get(t0.id);
    expect(t.status).toBe('completed');
    expect(s.sent).toHaveLength(2);
  });

  it('live progress is described plainly', () => {
    expect(describeProgress({ phase: 'waiting', elapsedMs: 3_000, reasoningChars: 0, contentChars: 0, toolCallChars: 0 })).toMatch(/nothing received yet/);
    expect(describeProgress({ phase: 'reasoning', elapsedMs: 3_000, firstTokenMs: 900, reasoningChars: 1_200, contentChars: 0, toolCallChars: 0 })).toBe('reasoning, 1,200 characters so far');
    expect(describeProgress({ phase: 'answering', elapsedMs: 3_000, reasoningChars: 400, contentChars: 30, toolCallChars: 10 })).toBe('answering, 40 characters so far after 400 of reasoning');
  });
});
