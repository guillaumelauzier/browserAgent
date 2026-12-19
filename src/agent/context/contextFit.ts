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
import type { ChatMessage, ContentPart, ToolDefinition } from '../types';
import { compressText, estimateTokens } from './compress';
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

const textOf = (c: ChatMessage['content']): string => (typeof c === 'string' ? c : (c ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('\n'));
const imagesOf = (c: ChatMessage['content']): number => (Array.isArray(c) ? c.filter((p) => p.type === 'image_url').length : 0);

/** Conservative estimate of a request's prompt tokens: every message's text and tool calls, the tool definitions and images. */
export function estimatePromptTokens(messages: readonly ChatMessage[], tools: readonly ToolDefinition[] = []): number {
  let n = tools.length ? estimateTokens(JSON.stringify(tools)) : 0;
  for (const m of messages) {
    n += MESSAGE_OVERHEAD_TOKENS + estimateTokens(textOf(m.content)) + imagesOf(m.content) * IMAGE_TOKENS;
    if (m.toolCalls?.length) n += estimateTokens(m.toolCalls.map((c) => `${c.name}${c.arguments}`).join(''));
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
  chars: number;
}

function slotsOf(messages: readonly ChatMessage[]): Slot[] {
  const out: Slot[] = [];
  messages.forEach((m, msg) => {
    if (m.role === 'system') return; // the stable prefix is never compressed
    const texts: [number, string][] = typeof m.content === 'string' ? [[-1, m.content]] : (m.content ?? []).flatMap((p, i): [number, string][] => (p.type === 'text' ? [[i, p.text]] : []));
    for (const [part, text] of texts) {
      let block = 0;
      for (const match of text.matchAll(BLOCK)) out.push({ msg, part, block: block++, chars: match[1]!.length });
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

function bodyAt(text: string, block: number): string {
  let i = 0;
  for (const m of text.matchAll(BLOCK)) if (i++ === block) return m[1]!;
  return '';
}

/**
 * Fits a request into `budgetTokens` (num_ctx minus the output reserve) by
 * compressing the largest untrusted page blocks first. Returns the messages
 * unchanged when they already fit.
 */
export function fitToContext(messages: readonly ChatMessage[], tools: readonly ToolDefinition[], budgetTokens: number): ContextFit {
  const estimatedTokens = estimatePromptTokens(messages, tools);
  const base = { estimatedTokens, budgetTokens, originalChars: 0, keptChars: 0 };
  if (estimatedTokens <= budgetTokens) return { ...base, messages: [...messages], fittedTokens: estimatedTokens, fits: true };

  let current: ChatMessage[] = [...messages];
  let originalChars = 0;
  let keptChars = 0;
  const done = new Set<string>();
  // A few passes: each takes the largest remaining blocks down by the overflow (estimates round per block).
  for (let pass = 0; pass < 4; pass++) {
    let overflow = estimatePromptTokens(current, tools) - budgetTokens;
    if (overflow <= 0) break;
    const slots = slotsOf(current).sort((a, b) => b.chars - a.chars);
    const edits = new Map<string, Map<number, string>>(); // "msg:part" -> block -> new body
    for (const s of slots) {
      if (overflow <= 0) break;
      const content = current[s.msg]!.content;
      const text = s.part < 0 ? (content as string) : ((content as ContentPart[])[s.part] as { text: string }).text;
      const body = bodyAt(text, s.block);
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
  }
  const fittedTokens = estimatePromptTokens(current, tools);
  return { messages: current, estimatedTokens, fittedTokens, budgetTokens, fits: fittedTokens <= budgetTokens, originalChars, keptChars };
}
