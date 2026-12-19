import { AgentError } from '../shared/types/results';
import type { ChatMessage, ModelProvider, ToolCall, ToolDefinition } from './types';
import { ToolArgumentError } from './tools/browserTools';

export interface ToolCallOptions<T> {
  provider: ModelProvider;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  parse: (call: ToolCall) => T;
  signal?: AbortSignal;
  /** Correction rounds when the model calls no tool or passes bad arguments. */
  maxCorrections?: number;
  /** Called before each request with its correction round (0 for the first). */
  onCall?: (round: number) => void;
  maxTokens?: number;
  /** Ceiling for the answer budget when a reasoning model runs out of it before calling a tool. */
  maxTokensCeiling?: number;
}

/** Answer budget by default; a reasoning model that is cut off gets twice as much, up to the ceiling. */
export const DEFAULT_TOOL_CALL_TOKENS = 1024;
export const TOOL_CALL_TOKENS_CEILING = 4096;

/**
 * Asks the model for exactly one tool call and validates it. Invalid output is
 * reported back to the model ("tool error") so it can correct itself, up to
 * `maxCorrections` times; then it fails with MODEL_ERROR.
 */
export async function requestToolCall<T>(opts: ToolCallOptions<T>): Promise<{ value: T; call: ToolCall }> {
  const messages = [...opts.messages];
  const max = opts.maxCorrections ?? 2;
  let lastProblem = '';
  let lastFinish: string | undefined;
  let maxTokens = opts.maxTokens ?? DEFAULT_TOOL_CALL_TOKENS;
  const ceiling = Math.max(maxTokens, opts.maxTokensCeiling ?? TOOL_CALL_TOKENS_CEILING);
  for (let round = 0; round <= max; round++) {
    opts.signal?.throwIfAborted?.();
    opts.onCall?.(round);
    const res = await opts.provider.complete({
      messages,
      tools: opts.tools,
      toolChoice: 'required',
      maxTokens,
      ...(opts.signal && { signal: opts.signal }),
    });
    lastFinish = res.finishReason;
    const calls = res.message.toolCalls ?? [];
    const call = calls[0];
    if (!call) {
      const names = opts.tools.map((t) => t.name).join(', ');
      // Only the actionable text is replayed: reasoning is never sent back.
      const said = typeof res.message.content === 'string' ? res.message.content : '';
      if (res.reasoningCutOff || (res.finishReason === 'length' && !said.trim())) {
        // A reasoning model spent its whole answer budget thinking: more room, and a nudge to be brief.
        lastProblem = 'the answer was cut off before a tool was called';
        maxTokens = Math.min(ceiling, maxTokens * 2);
        messages.push({ role: 'assistant', content: said });
        messages.push({ role: 'user', content: `Your answer was cut off before you called a tool. Think briefly, then call exactly one of the provided tools (${names}).` });
        continue;
      }
      lastProblem = res.finishReason === 'length' ? 'the answer was cut off' : 'no tool was called';
      messages.push({ role: 'assistant', content: said });
      messages.push({ role: 'user', content: `You must respond by calling exactly one of the provided tools (${names}).` });
      continue;
    }
    try {
      return { value: opts.parse(call), call };
    } catch (err) {
      if (!(err instanceof ToolArgumentError)) throw err;
      lastProblem = err.message;
      messages.push({ role: 'assistant', content: null, toolCalls: [call] });
      messages.push({ role: 'tool', toolCallId: call.id, content: `Error: ${err.message} Call the tool again with corrected arguments.` });
      // Other calls in the same message are ignored by design: one decision per turn.
    }
  }
  throw new AgentError('MODEL_ERROR', `The model did not produce a valid tool call (${lastProblem}).`, true, { reason: 'invalid_output', finishReason: lastFinish });
}

/** Plain text completion (used for summaries). */
export async function requestText(provider: ModelProvider, messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const res = await provider.complete({ messages, maxTokens: 800, ...(signal && { signal }) });
  const c = res.message.content;
  return typeof c === 'string' ? c.trim() : (c ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('').trim();
}
