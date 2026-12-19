/**
 * #144 provider benchmark: time to first token, total time and reasoning per
 * request phase (planning, inference, answer), with reasoning as configured
 * ('auto') and with the model's default, plus the tool-calling diagnostic.
 *
 * - Live (the owner's machine): BIA_BENCH_BASE_URL=http://localhost:11434/v1
 *   BIA_BENCH_MODEL=qwen3:8b npm run bench:provider
 *   Sends 7 small synthetic requests to that server; nothing else.
 * - Otherwise: a synthetic streamed server that reasons when allowed to (not
 *   live certification; it checks the benchmark and the policy).
 * Prints one BENCH line per measurement.
 */
import { describe, expect, it } from 'vitest';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import { diagnoseToolCalling } from '../../src/agent/providers/toolCallDiagnostic';
import { TaskInterpreter } from '../../src/agent/interpreter/TaskInterpreter';
import { requestText } from '../../src/agent/llm';
import { PAGE_ANSWER_SYSTEM } from '../../src/agent/prompts';
import type { InferenceProgress, ModelProvider, ModelProviderConfig, RequestPhase } from '../../src/agent/types';

const LIVE = process.env.BIA_BENCH_BASE_URL;
const base: ModelProviderConfig = { baseUrl: LIVE ?? 'http://localhost:11434/v1', model: process.env.BIA_BENCH_MODEL ?? 'qwen3:8b', supportsVision: false, timeoutMs: 120_000 };

/** A synthetic server: first token after 60 ms; 1,500 characters of reasoning unless /no_think; then the answer. */
function syntheticFetch() {
  const enc = new TextEncoder();
  return async (_u: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { messages: { role: string; content: string }[]; tools?: { function: { name: string } }[] };
    const noThink = body.messages.some((m) => m.role === 'user' && m.content.includes('/no_think'));
    const tool = body.tools?.[0]?.function.name;
    const args = tool === 'submit_task' ? { goal: 'Find the widget', inputs: {}, constraints: [], success_criteria: [] } : { status: 'ok', number: 7 };
    const chunks: object[] = [{ choices: [{ delta: { role: 'assistant' } }] }];
    if (!noThink) for (let i = 0; i < 15; i++) chunks.push({ choices: [{ delta: { reasoning: 'Considering the request carefully. '.repeat(3) } }] });
    chunks.push(tool ? { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }] } : { choices: [{ delta: { content: 'A synthetic answer.' }, finish_reason: 'stop' }] });
    const stream = new ReadableStream<Uint8Array>({
      async start(c) {
        await new Promise((r) => setTimeout(r, 60));
        for (const ch of chunks) {
          c.enqueue(enc.encode(`data: ${JSON.stringify(ch)}\n\n`));
          await new Promise((r) => setTimeout(r, 8));
        }
        c.enqueue(enc.encode('data: [DONE]\n\n'));
        c.close();
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
}

function provider(reasoning: ModelProviderConfig['reasoning']): ModelProvider {
  const config = { ...base, reasoning };
  return withRequestPolicy(new OpenAICompatibleProvider(config, undefined, LIVE ? undefined : syntheticFetch(), 0, false), config);
}

/** Runs one request in a phase and measures it. */
async function measure(label: string, phase: RequestPhase, reasoning: ModelProviderConfig['reasoning'], run: (p: ModelProvider) => Promise<unknown>) {
  let last: InferenceProgress | undefined;
  const inner = provider(reasoning);
  const p: ModelProvider = { complete: (r) => inner.complete({ ...r, phase, onProgress: (x) => (last = x) }) };
  const t0 = performance.now();
  let error: string | undefined;
  await run(p).catch((e: unknown) => (error = e instanceof Error ? e.message.slice(0, 160) : String(e)));
  const line = { label, phase, reasoning, live: !!LIVE, totalMs: Math.round(performance.now() - t0), firstTokenMs: last?.firstTokenMs ?? null, reasoningChars: last?.reasoningChars ?? 0, answerChars: (last?.contentChars ?? 0) + (last?.toolCallChars ?? 0), ...(error && { error }) };
  console.log(`BENCH ${JSON.stringify(line)}`);
  return line;
}

const PAGE = 'Weekly plan\nMonday: review the synthetic report.\nTuesday: send the synthetic summary.';

describe(`#144 provider phase benchmark (${LIVE ? 'live' : 'synthetic'})`, () => {
  it('planning, inference and answer, reasoning auto vs model default', async () => {
    const results = [];
    for (const reasoning of ['auto', 'default'] as const) {
      results.push(await measure('interpret an instruction', 'planning', reasoning, (p) => new TaskInterpreter(p).interpret('Find the cheapest synthetic widget on this page', { activeUrl: 'https://shop.example.test/' })));
      results.push(await measure('tool-call decision', 'inference', reasoning, async (p) => {
        const r = await diagnoseToolCalling({ config: { ...base, reasoning }, provider: p, skipNative: true });
        if (r.verdict !== 'works' && r.verdict !== 'works_recovered') throw new Error(`${r.verdict}: ${r.advice}`);
      }));
      results.push(await measure('answer from a page read', 'answer', reasoning, (p) => requestText(p, [{ role: 'system', content: PAGE_ANSWER_SYSTEM }, { role: 'user', content: `Request: Summarize this page.\n\nPage data:\n${PAGE}` }])));
    }
    if (!LIVE) {
      // The policy: with 'auto', planning and answers are sent with reasoning off and finish sooner than with the default.
      const auto = results.filter((r) => r.reasoning === 'auto');
      const dflt = results.filter((r) => r.reasoning === 'default');
      expect(auto.find((r) => r.phase === 'planning')!.reasoningChars).toBe(0);
      expect(auto.find((r) => r.phase === 'answer')!.reasoningChars).toBe(0);
      expect(dflt.find((r) => r.phase === 'planning')!.reasoningChars).toBeGreaterThan(0);
      expect(results.every((r) => !r.error)).toBe(true);
    }
  });
});
