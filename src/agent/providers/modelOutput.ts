/**
 * Normalises what local models return over the OpenAI-compatible API before
 * the agent acts on it. Everything here is deterministic.
 *
 * Reasoning: Qwen3 and other "thinking" models put their reasoning either in a
 * separate field (`reasoning_content` from vLLM, llama.cpp and LM Studio;
 * `reasoning` from newer Ollama versions) or inline as `<think>…</think>` at
 * the start of the content. It is never an action. It is split off so that
 * only the actionable part is read, shown or replayed.
 *
 * Tool calls: when a server's tool-call parser misses (an older Ollama, a chat
 * template without tool support, a truncated answer), Qwen-style models still
 * write the call as text: `<tool_call>{"name": …, "arguments": …}</tool_call>`,
 * or a bare JSON object. Such text is recovered only when the request offered
 * tools and the name is one of them. A recovered call goes through the same
 * argument validation and approval gates as any other.
 */
import type { ToolCall } from '../types';

export interface SplitReasoning {
  /** The actionable content, reasoning removed. */
  content: string;
  reasoning?: string;
  /** A `<think>` block was opened and never closed (the answer was cut off while reasoning). */
  unterminated?: boolean;
}

const THINK_BLOCK = /<think>([\s\S]*?)<\/think>/gi;

/** Separates reasoning from the actionable content. */
export function splitReasoning(content: string | null | undefined, wireReasoning?: unknown): SplitReasoning {
  const parts: string[] = [];
  if (typeof wireReasoning === 'string' && wireReasoning.trim()) parts.push(wireReasoning.trim());
  let text = content ?? '';
  let unterminated = false;
  text = text.replace(THINK_BLOCK, (_m, inner: string) => {
    if (inner.trim()) parts.push(inner.trim());
    return '';
  });
  // Some templates open <think> in the prompt, so only the closing tag appears.
  const lone = /^([\s\S]*?)<\/think>/i.exec(text);
  if (lone && !/<think>/i.test(lone[1]!)) {
    if (lone[1]!.trim()) parts.push(lone[1]!.trim());
    text = text.slice(lone[0].length);
  }
  const open = /<think>/i.exec(text);
  if (open) {
    const rest = text.slice(open.index + open[0].length);
    if (rest.trim()) parts.push(rest.trim());
    text = text.slice(0, open.index);
    unterminated = true;
  }
  const out: SplitReasoning = { content: text.trim() };
  if (parts.length) out.reasoning = parts.join('\n\n');
  if (unterminated) out.unterminated = true;
  return out;
}

/**
 * Tool-call arguments as a JSON object string. Repairs the usual small
 * mistakes (code fences, trailing commas, an object given instead of a
 * string); returns the input unchanged when it still is not an object, so
 * the tool's own validation reports it to the model.
 */
export function normalizeArguments(raw: unknown): string {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return JSON.stringify(raw);
  if (typeof raw !== 'string') return '{}';
  const trimmed = raw.trim();
  if (!trimmed) return '{}';
  if (isJsonObject(trimmed)) return trimmed;
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const candidates = [unfenced, unfenced.replace(/,\s*([}\]])/g, '$1')];
  // Double-encoded: "{\"url\": …}".
  try {
    const inner = JSON.parse(unfenced) as unknown;
    if (typeof inner === 'string') candidates.push(inner.trim());
  } catch {
    /* not a JSON string */
  }
  for (const c of candidates) if (isJsonObject(c)) return JSON.stringify(JSON.parse(c));
  return raw;
}

function isJsonObject(s: string): boolean {
  try {
    const v = JSON.parse(s) as unknown;
    return !!v && typeof v === 'object' && !Array.isArray(v);
  } catch {
    return false;
  }
}

const TOOL_CALL_BLOCK = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi;

function asCall(v: unknown, toolNames: ReadonlySet<string>, i: number): ToolCall | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  // {"name": …, "arguments": …}, or OpenAI's {"function": {"name": …, "arguments": …}}.
  const fn = o.function && typeof o.function === 'object' ? (o.function as Record<string, unknown>) : o;
  const name = fn.name;
  if (typeof name !== 'string' || !toolNames.has(name)) return undefined;
  const args = fn.arguments ?? fn.parameters ?? {};
  return { id: `recovered_${i}`, name, arguments: normalizeArguments(args) };
}

function parseLoose(s: string): unknown {
  const t = s.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(t) as unknown;
  } catch {
    try {
      return JSON.parse(t.replace(/,\s*([}\]])/g, '$1')) as unknown;
    } catch {
      return undefined;
    }
  }
}

/**
 * Tool calls written as text in the content, for the tools the request
 * offered. Empty when there are none or a name is not an offered tool.
 */
export function recoverToolCalls(content: string, toolNames: readonly string[]): ToolCall[] {
  const names = new Set(toolNames);
  if (!content.trim() || !names.size) return [];
  const calls: ToolCall[] = [];
  for (const m of content.matchAll(TOOL_CALL_BLOCK)) {
    const c = asCall(parseLoose(m[1]!), names, calls.length);
    if (c) calls.push(c);
  }
  if (calls.length) return calls;
  // A bare (or fenced) JSON object and nothing else.
  const whole = parseLoose(content);
  const list = Array.isArray(whole) ? whole : [whole];
  for (const v of list) {
    const c = asCall(v, names, calls.length);
    if (c) calls.push(c);
  }
  return calls;
}

/** Qwen3's documented soft switch: the model skips its reasoning for this turn. */
export const NO_THINK = '/no_think';

/** Whether the soft switch applies to this model (Qwen3 family only; other models would read it as text). */
export function supportsNoThinkSwitch(model: string): boolean {
  return /qwen3/i.test(model);
}
