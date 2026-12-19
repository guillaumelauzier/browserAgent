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
  onCall?: () => void;
  maxTokens?: number;
}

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
  for (let round = 0; round <= max; round++) {
    opts.onCall?.();
    const res = await opts.provider.complete({
      messages,
      tools: opts.tools,
      toolChoice: 'required',
      maxTokens: opts.maxTokens ?? 1024,
      ...(opts.signal && { signal: opts.signal }),
    });
    lastFinish = res.finishReason;
    const calls = res.message.toolCalls ?? [];
    const call = calls[0];
    if (!call) {
      lastProblem = 'no tool was called';
      messages.push({ role: 'assistant', content: typeof res.message.content === 'string' ? res.message.content : '' });
      messages.push({ role: 'user', content: `You must respond by calling exactly one of the provided tools (${opts.tools.map((t) => t.name).join(', ')}).` });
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
