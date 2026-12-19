import { AgentError } from '../../shared/types/results';
import type { ModelProvider, ToolDefinition } from '../types';
import { answerShape } from '../llm';
import { detectLocalProvider, probeProvider, type ProbeFetch } from './localProviders';

/**
 * "Test tool calling" (#144): one synthetic tool request, and a report that
 * keeps apart what is often lumped together as "the model cannot call tools":
 *
 * 1. capability: does the server say the model supports tools (no request);
 * 2. request: did the chat request succeed (reachable, accepted, valid JSON);
 * 3. response: what came back (finish reason, text, reasoning, tokens, time);
 * 4. tool call: a structured call, one recovered from the text, one written
 *    only inside the reasoning (never acted on), or none;
 * 5. arguments: the call names the offered tool with valid arguments;
 * 6. execution: the call is executed by a local no-op tool (no browser).
 *
 * For Ollama it also sends the same request to the native /api/chat endpoint,
 * so a difference between the two APIs is visible. Nothing touches a page; the
 * prompt is fixed and synthetic.
 */

export type StageId = 'capability' | 'request' | 'response' | 'tool_call' | 'arguments' | 'execution' | 'native_api';

export interface DiagnosticStage {
  id: StageId;
  /** null: not applicable or not run. */
  ok: boolean | null;
  detail: string;
}

export type ToolDiagnosticVerdict = 'works' | 'works_recovered' | 'no_capability' | 'request_failed' | 'invalid_response' | 'call_in_reasoning_only' | 'no_tool_call' | 'cut_off' | 'bad_arguments';

export interface ToolDiagnosticReport {
  verdict: ToolDiagnosticVerdict;
  advice: string;
  stages: DiagnosticStage[];
  latencyMs?: number;
  usage?: { inputTokens: number; outputTokens: number };
}

const TOOL: ToolDefinition = {
  name: 'report_status',
  description: 'Reports the status of this test.',
  parameters: {
    type: 'object',
    properties: { status: { type: 'string', enum: ['ok'] }, number: { type: 'integer' } },
    required: ['status', 'number'],
    additionalProperties: false,
  },
};
const SYSTEM = 'This is an automated tool-calling test. Respond only by calling the tool report_status with status "ok" and number 7. Do not write any other text.';
const USER = 'Call report_status now.';

/** The local no-op "execution" of the test tool: validates the arguments exactly. */
function execute(args: Record<string, unknown>): string | undefined {
  if (args.status !== 'ok') return `status is ${JSON.stringify(args.status)}, expected "ok"`;
  if (args.number !== 7) return `number is ${JSON.stringify(args.number)}, expected 7`;
  const extra = Object.keys(args).filter((k) => k !== 'status' && k !== 'number');
  return extra.length ? `unexpected argument(s): ${extra.join(', ')}` : undefined;
}

export interface ToolDiagnosticDeps {
  config: { baseUrl: string; model: string; reasoning?: 'default' | 'off' | 'auto' };
  /** A provider built with no retries (one request). */
  provider: ModelProvider;
  fetchFn?: ProbeFetch;
  now?: () => number;
  /** Skip the native /api/chat comparison. */
  skipNative?: boolean;
}

export async function diagnoseToolCalling(d: ToolDiagnosticDeps): Promise<ToolDiagnosticReport> {
  const now = d.now ?? (() => Date.now());
  const fetchFn = d.fetchFn ?? ((u: string, i: RequestInit) => fetch(u, i));
  const stages: DiagnosticStage[] = [];
  const local = detectLocalProvider(d.config.baseUrl);

  // 1. Capability (what the server reports; no prompt).
  if (local) {
    const probe = await probeProvider(d.config, fetchFn).catch(() => undefined);
    const tools = probe?.supportsTools;
    stages.push({
      id: 'capability',
      ok: tools === undefined ? null : tools,
      detail: !probe?.reachable ? 'The server did not answer the capability check.' : tools === undefined ? 'The server does not say whether the model supports tools.' : tools ? 'The server reports tool support for this model.' : 'The server reports that this model has no tool support.',
    });
    if (tools === false) return finish('no_capability', 'Choose a model listed with "tools" (Detect installed models).');
  } else {
    stages.push({ id: 'capability', ok: null, detail: 'Remote provider: capability is checked by the request below.' });
  }

  // 2. Request and 3. response.
  const t0 = now();
  let res: Awaited<ReturnType<ModelProvider['complete']>>;
  try {
    res = await d.provider.complete({ messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }], tools: [TOOL], toolChoice: 'required', maxTokens: 1024, phase: 'inference' });
  } catch (e) {
    const reason = e instanceof AgentError ? (e.details?.reason as string | undefined) : undefined;
    const msg = e instanceof Error ? e.message : String(e);
    stages.push({ id: 'request', ok: false, detail: msg });
    if (reason === 'invalid_json' || reason === 'no_choices') return finish('invalid_response', 'The server answered, but not with a valid chat completion. Check the base URL (it must end in /v1 for Ollama).');
    return finish('request_failed', 'Fix the connection first (see the status above), then test again.');
  }
  const latencyMs = Math.max(0, now() - t0);
  stages.push({ id: 'request', ok: true, detail: `Accepted in ${(latencyMs / 1000).toFixed(1)} s.` });
  const shape = answerShape(res, [TOOL.name]);
  stages.push({
    id: 'response',
    ok: true,
    detail: `Finish reason ${res.finishReason}; ${shape.contentChars} characters of text; ${shape.reasoningChars} characters of reasoning${res.usage ? `; ${res.usage.inputTokens} prompt and ${res.usage.outputTokens} answer tokens` : ''}.`,
  });

  // 4. Tool call.
  const call = res.message.toolCalls?.[0];
  if (!call) {
    stages.push({ id: 'tool_call', ok: false, detail: shape.callInReasoning ? 'No tool call in the answer. A call was written inside the reasoning only; reasoning is never acted on.' : 'No tool call in the answer.' });
    const native = await nativeComparison();
    if (native) stages.push(native);
    if (shape.callInReasoning) return finish('call_in_reasoning_only', 'Set Reasoning to Off (Qwen3 /no_think) so the call is made in the answer, then test again.', res);
    if (res.finishReason === 'length' || res.reasoningCutOff) return finish('cut_off', 'The answer was cut off before a tool was called: set Reasoning to Off, or raise the context size.', res);
    return finish('no_tool_call', native?.ok ? 'The native API returned a tool call but the OpenAI-compatible endpoint did not: update Ollama, and keep the base URL on /v1.' : 'The model answered in text. Set Reasoning to Off and test again; if it still fails, try another model listed with "tools".', res);
  }
  stages.push({ id: 'tool_call', ok: true, detail: res.recoveredToolCalls ? 'A tool call was found in the answer text (the server did not return it as a structured call); it was recovered.' : 'A structured tool call was returned.' });

  // 5. Arguments and 6. execution.
  if (call.name !== TOOL.name) {
    stages.push({ id: 'arguments', ok: false, detail: `The call named "${call.name.slice(0, 40)}", which was not offered.` });
    return finish('bad_arguments', 'The model called a tool that was not offered: try Reasoning: Off or another model.', res);
  }
  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    stages.push({ id: 'arguments', ok: false, detail: 'The arguments are not valid JSON.' });
    return finish('bad_arguments', 'The model wrote invalid arguments: try Reasoning: Off or another model.', res);
  }
  const problem = args && typeof args === 'object' && !Array.isArray(args) ? execute(args as Record<string, unknown>) : 'the arguments are not an object';
  stages.push({ id: 'arguments', ok: !problem, detail: problem ? `Arguments do not match: ${problem}.` : 'The arguments are valid.' });
  if (problem) return finish('bad_arguments', 'The model called the tool with wrong arguments: try Reasoning: Off or another model.', res);
  stages.push({ id: 'execution', ok: true, detail: 'The call was executed by the local test tool (no browser action).' });
  if (!d.skipNative && local?.kind === 'ollama') stages.push({ id: 'native_api', ok: null, detail: 'Not needed: the OpenAI-compatible endpoint works.' });
  return finish(res.recoveredToolCalls ? 'works_recovered' : 'works', res.recoveredToolCalls ? 'Tool calling works (recovered from text). The agent recovers such calls the same way.' : 'Tool calling works.', res);

  function finish(verdict: ToolDiagnosticVerdict, advice: string, r?: typeof res): ToolDiagnosticReport {
    return { verdict, advice, stages, ...(r && { latencyMs, ...(r.usage && { usage: r.usage }) }) };
  }

  /** Ollama only: the same request on the native /api/chat endpoint, for comparison. */
  async function nativeComparison(): Promise<DiagnosticStage | undefined> {
    if (d.skipNative || local?.kind !== 'ollama') return undefined;
    try {
      const r = await fetchFn(`${local.origin}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: d.config.model,
          stream: false,
          ...(d.config.reasoning === 'off' && { think: false }),
          options: { temperature: 0, num_predict: 1024 },
          messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }],
          tools: [{ type: 'function', function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.parameters } }],
        }),
      });
      if (!r.ok) return { id: 'native_api', ok: false, detail: `The native /api/chat endpoint answered HTTP ${r.status}.` };
      const j = (await r.json()) as { message?: { tool_calls?: unknown[]; thinking?: string } };
      const n = Array.isArray(j.message?.tool_calls) ? j.message!.tool_calls!.length : 0;
      return { id: 'native_api', ok: n > 0, detail: n > 0 ? `The native /api/chat endpoint returned ${n} tool call(s) for the same request.` : `The native /api/chat endpoint returned no tool call either${j.message?.thinking ? ' (it returned reasoning)' : ''}.` };
    } catch (e) {
      return { id: 'native_api', ok: false, detail: `The native /api/chat endpoint could not be reached: ${e instanceof Error ? e.message : String(e)}` };
    }
  }
}
