/**
 * Context budget enforcement before a request is sent (#174 PERF-25).
 *
 * Ollama cuts a prompt longer than `num_ctx` from the front without an error
 * (#144). The native transport sends `options.num_ctx` explicitly, so it can
 * check the prompt against it first: the estimated prompt must fit in
 * `num_ctx` minus the tokens reserved for the answer. When it does not, only
 * page-derived data inside `<untrusted_page_content>` blocks is compressed
 * (compress.ts: whitespace, repeated lines, menu runs, then a head/tail cut
 * with a visible omission marker). The system prompt, the instruction, the
 * tool definitions, the history and the block delimiters are never touched,
 * so the stable prefix (PERF-06) and the untrusted-data fences stay intact.
 * When even that is not enough the caller fails with advice: nothing is
 * truncated silently.
 *
 * Pure and deterministic; inputs are never mutated.
 */
import type { ChatMessage, ToolDefinition } from '../types';
import { compressText, estimateTokens, estimateTokensForLength } from './compress';
import { UNTRUSTED_CLOSE, UNTRUSTED_OPEN } from './ContextManager';

/** Tokens counted per message for the chat template's role markers. */
const MESSAGE_OVERHEAD_TOKENS = 4;
/** An attached image, counted conservatively (vision encoders differ; Qwen3 text models take none). */
export const IMAGE_TOKENS = 1024;
/** A block is never compressed below this (its marker alone is about 15 tokens). */
const MIN_BLOCK_TOKENS = 64;

const BLOCK = new RegExp(`${escape(UNTRUSTED_OPEN)}\\n([\\s\\S]*?)\\n${escape(UNTRUSTED_CLOSE)}`, 'g');

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}


/** Conservative estimate of a request's prompt tokens: every message's text and tool calls, the tool definitions and images. */
export function estimatePromptTokens(messages: readonly ChatMessage[], tools: readonly ToolDefinition[] = []): number {
  return estimateMessageTokens(messages) + estimateToolTokens(tools);
}

function estimateToolTokens(tools: readonly ToolDefinition[]): number {
  return tools.length ? estimateTokens(JSON.stringify(tools)) : 0;
}

function estimateMessageTokens(messages: readonly ChatMessage[]): number {
  let n = 0;
  for (const m of messages) {
    const content = m.content;
    n += MESSAGE_OVERHEAD_TOKENS;
    if (typeof content === 'string') n += estimateTokens(content);
    else if (content?.length) {
      let chars = content.length - 1; // separators between content parts
      for (const part of content) {
        if (part.type === 'text') chars += part.text.length;
        else if (part.type === 'image_url') n += IMAGE_TOKENS;
      }
      n += estimateTokensForLength(chars);
    }
    if (m.toolCalls?.length) {
      const chars = m.toolCalls.reduce((sum, call) => sum + call.name.length + call.arguments.length, 0);
      n += estimateTokensForLength(chars);
    }
  }
  return n;
}

export interface ContextFit {
  messages: ChatMessage[];
  /** Estimated prompt tokens before any compression. */
  estimatedTokens: number;
  /** Estimated prompt tokens of the returned messages. */
  fittedTokens: number;
  budgetTokens: number;
  /** The returned messages fit the budget. */
  fits: boolean;
  /** Characters of page data before and after compression (both 0 when nothing was compressed). */
  originalChars: number;
  keptChars: number;
}

/** Where one untrusted block lives: message index, text part index (-1 for string content), block index in that text. */
interface Slot {
  msg: number;
  part: number;
  block: number;
  body: string;
}

function slotsOf(messages: readonly ChatMessage[]): Slot[] {
  const out: Slot[] = [];
  messages.forEach((m, msg) => {
    if (m.role === 'system') return; // the stable prefix is never compressed
    const texts: [number, string][] = typeof m.content === 'string' ? [[-1, m.content]] : (m.content ?? []).flatMap((p, i): [number, string][] => (p.type === 'text' ? [[i, p.text]] : []));
    for (const [part, text] of texts) {
      let block = 0;
      for (const match of text.matchAll(BLOCK)) out.push({ msg, part, block: block++, body: match[1]! });
    }
  });
  return out;
}

/** Replaces the bodies of the given blocks in one text (by block index). */
function rewrite(text: string, bodies: ReadonlyMap<number, string>): string {
  let i = 0;
  return text.replace(BLOCK, (whole: string) => {
    const next = bodies.get(i++);
    return next === undefined ? whole : `${UNTRUSTED_OPEN}\n${next}\n${UNTRUSTED_CLOSE}`;
  });
}

/**
 * Fits a request into `budgetTokens` (num_ctx minus the output reserve) by
 * compressing the largest untrusted page blocks first. Returns the messages
 * unchanged when they already fit.
 */
export function fitToContext(messages: readonly ChatMessage[], tools: readonly ToolDefinition[], budgetTokens: number): ContextFit {
  // Only message bodies can change between passes. Tool definitions stay fixed in this request.
  const toolTokens = estimateToolTokens(tools);
  const estimatedTokens = estimateMessageTokens(messages) + toolTokens;
  const base = { estimatedTokens, budgetTokens, originalChars: 0, keptChars: 0 };
  if (estimatedTokens <= budgetTokens) return { ...base, messages: [...messages], fittedTokens: estimatedTokens, fits: true };

  let current: ChatMessage[] = [...messages];
  let originalChars = 0;
  let keptChars = 0;
  const done = new Set<string>();
  // A few passes: each takes the largest remaining blocks down by the overflow (estimates round per block).
  let fittedTokens = estimatedTokens;
  for (let pass = 0; pass < 4; pass++) {
    let overflow = fittedTokens - budgetTokens;
    if (overflow <= 0) break;
    const slots = slotsOf(current).sort((a, b) => b.body.length - a.body.length);
    const edits = new Map<string, Map<number, string>>(); // "msg:part" -> block -> new body
    for (const s of slots) {
      if (overflow <= 0) break;
      const body = s.body;
      const tokens = estimateTokens(body);
      const target = Math.max(MIN_BLOCK_TOKENS, tokens - overflow - 16);
      if (target >= tokens) continue;
      const r = compressText(body, target);
      if (r.text.length >= body.length) continue;
      const key = `${s.msg}:${s.part}`;
      const id = `${key}:${s.block}`;
      if (!done.has(id)) {
        originalChars += body.length;
        done.add(id);
      } else keptChars -= body.length; // compressed again: replace its earlier kept size
      keptChars += r.text.length;
      overflow -= tokens - estimateTokens(r.text);
      (edits.get(key) ?? edits.set(key, new Map()).get(key)!).set(s.block, r.text);
    }
    if (!edits.size) break;
    current = current.map((m, i) => {
      if (typeof m.content === 'string') {
        const e = edits.get(`${i}:-1`);
        return e ? { ...m, content: rewrite(m.content, e) } : m;
      }
      if (!m.content) return m;
      let changed = false;
      const parts = m.content.map((p, k) => {
        const e = edits.get(`${i}:${k}`);
        if (!e || p.type !== 'text') return p;
        changed = true;
        return { ...p, text: rewrite(p.text, e) };
      });
      return changed ? { ...m, content: parts } : m;
    });
    fittedTokens = estimateMessageTokens(current) + toolTokens;
  }
  return { messages: current, estimatedTokens, fittedTokens, budgetTokens, fits: fittedTokens <= budgetTokens, originalChars, keptChars };
}
