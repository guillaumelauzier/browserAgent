/**
 * #174 inference-pipeline benchmark harness: a scripted OpenAI-compatible
 * model that records every request, a synthetic site behind the REAL
 * BrowserController (domain policy, manual-only sites, approvals), and an
 * explicit latency model for Qwen3 sizes.
 *
 * SYNTHETIC, Linux container, modelled latency. Nothing here measures Apple
 * Silicon, Ollama, llama.cpp or MLX: the request counts, prompt sizes, prefix
 * overlap and browser operations are real measurements of this code base; the
 * milliseconds are the product of those counts and the ASSUMPTIONS tables
 * below. Live numbers come only from the owner's M3 Pro runbook (see
 * docs/PERFORMANCE-ARCHITECTURE.md, "Live measurement protocol").
 */
import { ExecutionOrchestrator } from '../../src/agent/orchestrator/ExecutionOrchestrator';
import { MemoryTaskRepository } from '../../src/agent/orchestrator/TaskRepository';
import { OpenAICompatibleProvider } from '../../src/agent/providers/OpenAICompatibleProvider';
import { estimateTokens } from '../../src/agent/context/compress';
import { withRequestPolicy } from '../../src/agent/providers/requestPolicy';
import { buildProvider } from '../../src/agent/providers/providerFactory';
import type { NativeRuntime } from '../../src/agent/providers/OllamaNativeProvider';
import type { ModelProvider, ModelProviderConfig, TaskRecord } from '../../src/agent/types';
import { QWEN3_LADDER, withModelRouting, type RoutingSettings } from '../../src/agent/providers/routing';
import { BrowserController } from '../../src/browser/BrowserController';
import { ApprovalManager } from '../../src/security/approval/ApprovalManager';
import { MemoryAuditLog } from '../../src/security/audit/AuditLog';
import type { BrowserAction } from '../../src/shared/types/actions';
import { AgentError } from '../../src/shared/types/results';
import type { ActionResult, PageInspection, PageSnapshot, ResolvedElement } from '../../src/shared/types/results';
import { DEFAULT_SETTINGS, mergeSettings, type Settings } from '../../src/shared/types/settings';
import { FakeContent, FakeNavigation, FakeTabs, element, fakeScreenshots, tab } from '../integration/fakes';

/* ------------------------------------------------------------------ */
/* ASSUMPTIONS (placeholders until the owner's live runbook replaces   */
/* them; see docs/PERFORMANCE-BASELINE.md § Assumptions)               */
/* ------------------------------------------------------------------ */

export type ModelSize = 'qwen3:0.6b' | 'qwen3:1.7b' | 'qwen3:4b' | 'qwen3:8b';
export type Quant = 'Q4_K_M' | 'Q8_0';

/**
 * ASSUMPTIONS — per model, Q4_K_M, M3 Pro class GPU. Placeholders, not
 * measurements: the 8B row is in the range public llama.cpp Apple Silicon
 * reports give for 7–8B Q4 models on M3 Pro class chips; the smaller rows are
 * scaled roughly by parameter count. Replace with the runbook's numbers.
 */
export const LATENCY_ASSUMPTIONS: Record<ModelSize, { loadMs: number; promptTokPerS: number; genTokPerS: number; weightsGB: number }> = {
  'qwen3:0.6b': { loadMs: 600, promptTokPerS: 3_000, genTokPerS: 150, weightsGB: 0.5 },
  'qwen3:1.7b': { loadMs: 1_000, promptTokPerS: 1_500, genTokPerS: 90, weightsGB: 1.4 },
  'qwen3:4b': { loadMs: 2_000, promptTokPerS: 650, genTokPerS: 45, weightsGB: 2.6 },
  'qwen3:8b': { loadMs: 3_500, promptTokPerS: 330, genTokPerS: 27, weightsGB: 5.2 },
};

/** ASSUMPTIONS — quantization multipliers relative to Q4_K_M (memory-bandwidth bound generation). */
export const QUANT_ASSUMPTIONS: Record<Quant, { prompt: number; gen: number; weights: number; load: number }> = {
  Q4_K_M: { prompt: 1, gen: 1, weights: 1, load: 1 },
  Q8_0: { prompt: 0.9, gen: 0.6, weights: 1.8, load: 1.7 },
};

export type Purpose = 'interpret' | 'plan' | 'interpret_plan' | 'decide' | 'condition' | 'answer' | 'summary';

/** ASSUMPTIONS — answer tokens per request kind (tool call JSON or text). */
export const OUTPUT_TOKENS: Record<Purpose, number> = { interpret: 80, plan: 160, interpret_plan: 240, decide: 50, condition: 50, answer: 150, summary: 150 };
/** ASSUMPTIONS — Qwen3 reasoning tokens before the answer when reasoning is on (0 with /no_think or think:false). */
export const REASONING_TOKENS: Record<Purpose, number> = { interpret: 250, plan: 400, interpret_plan: 650, decide: 300, condition: 300, answer: 350, summary: 350 };

/** ASSUMPTIONS — browser time per operation in a real tab (Chrome, content script round trip). Not measured here. */
export const BROWSER_OP_MS: Record<string, number> = {
  snapshot: 60,
  inspect: 80,
  extractText: 40,
  resolve: 15,
  perform: 120,
  pageInfo: 5,
  waitFor: 300,
  navigate: 800,
  default: 30,
};

/** How prompt tokens are counted (documented in the baseline report). */
export const TOKEN_ESTIMATE = 'estimateTokens() from src/agent/context/compress.ts: ceil(chars / 3.5), the product’s own conservative estimate';

/* ------------------------------------------------------------------ */
/* Scripted model with a request recorder                              */
/* ------------------------------------------------------------------ */

export type Wire = { name: string; args: Record<string, unknown> } | string;

export interface CallView {
  purpose: Purpose;
  tools: string[];
  user: string;
  /** 1-based index among calls of this purpose. */
  n: number;
}

export interface CallRecord {
  purpose: Purpose;
  tools: string[];
  promptChars: number;
  promptTokens: number;
  systemTokens: number;
  toolsTokens: number;
  userTokens: number;
  /** Tokens of this prompt that equal the start of the previous prompt in the same task (what a warm KV/prefix cache could reuse). */
  prefixReuseTokens: number;
  reasoning: boolean;
  outputTokens: number;
  reasoningTokens: number;
  /** Characters of untrusted page data in the prompt. */
  pageChars: number;
  /**
   * Characters of untrusted page data newly sent with this request: its last user message. Equal to
   * pageChars for a stateless request; a PERF-08 follow-up resends nothing of its earlier messages.
   */
  newPageChars: number;
  /** The CURRENT PAGE block of the last user message that has one, to find an unchanged page sent again. */
  pageBlock?: string;
  canonical: string;
  answer: string;
  /** PERF-04: the model the request named (the routed model, or the configured one). */
  model?: string;
}

const BROWSER_TOOLS = new Set(['click', 'type_text', 'press_key', 'select_option', 'set_checked', 'navigate', 'go_back', 'open_tab', 'switch_tab', 'close_tab', 'scroll', 'wait_for_text', 'inspect_page', 'extract_text', 'list_tabs', 'look_at_page', 'click_at', 'click_text']);

export function purposeOf(tools: string[], system: string): Purpose {
  if (tools.includes('submit_task_and_plan')) return 'interpret_plan';
  if (tools.includes('submit_task')) return 'interpret';
  if (tools.includes('submit_plan')) return 'plan';
  if (tools.includes('evaluate_condition')) return 'condition';
  if (tools.length) return 'decide';
  return /answer the user's request about the web page/i.test(system) ? 'answer' : 'summary';
}

const blockOf = (user: string, head: string) => {
  // `CURRENT PAGE:` (a full view) or `CURRENT PAGE (…):` (a PERF-08 follow-up).
  const i = user.search(new RegExp(`${head}( \\([^)\\n]*\\))?:`));
  if (i < 0) return undefined;
  const end = user.indexOf('</untrusted_page_content>', i);
  return end < 0 ? user.slice(i) : user.slice(i, end);
};

function untrustedChars(user: string): number {
  let n = 0;
  for (const m of user.matchAll(/<untrusted_page_content>([\s\S]*?)<\/untrusted_page_content>/g)) n += m[1]!.length;
  return n;
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * The prompt as a chat template lays it out for the model (Qwen3's Ollama
 * template puts the tool definitions in the system turn, after the system
 * prompt), so a common prefix here is what a KV/prefix cache could keep.
 */
function canonicalPrompt(messages: { role: string; content: unknown }[], tools: unknown[]): string {
  const text = (c: unknown) => (typeof c === 'string' ? c : JSON.stringify(c));
  const out: string[] = [];
  messages.forEach((m, i) => {
    const calls = (m as { tool_calls?: unknown }).tool_calls;
    out.push(`<|${m.role}|>${text(m.content)}${calls ? JSON.stringify(calls) : ''}`);
    if (i === 0 && m.role === 'system' && tools.length) out.push(`<|tools|>${JSON.stringify(tools)}`);
  });
  return out.join('\n');
}

/**
 * PERF-10: a scenario's script answers `interpret` and `plan` separately; the combined call merges both answers
 * (the spec fields and `steps`), so every scenario runs unchanged with one call instead of two.
 */
function combinedAnswer(decide: (c: CallView) => Wire, tools: string[], user: string, n: number): Wire {
  const spec = decide({ purpose: 'interpret', tools, user, n });
  const plan = decide({ purpose: 'plan', tools, user, n });
  if (typeof spec === 'string' || typeof plan === 'string') return typeof spec === 'string' ? spec : plan;
  return { name: 'submit_task_and_plan', args: { ...spec.args, steps: plan.args.steps } };
}

/** An OpenAI-compatible server whose answers come from `decide`; Qwen3-style <think> unless /no_think. */
export function scriptedModel(decide: (c: CallView) => Wire) {
  const calls: CallRecord[] = [];
  const perPurpose = new Map<Purpose, number>();
  const fetchFn = async (_url: string, init: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init.body)) as { model?: string; messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
    const tools = body.tools ?? [];
    const names = tools.map((t) => t.function.name);
    const system = body.messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
    const users = body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
    const user = users.join('\n');
    const purpose = purposeOf(names, system);
    const n = (perPurpose.get(purpose) ?? 0) + 1;
    perPurpose.set(purpose, n);
    const canonical = canonicalPrompt(body.messages, tools);
    const prev = calls.at(-1);
    const reasoning = !/\/no_think\s*$/.test(user);
    const d = purpose === 'interpret_plan' ? combinedAnswer(decide, names, user, n) : decide({ purpose, tools: names, user, n });
    const rec: CallRecord = {
      purpose,
      tools: names,
      promptChars: canonical.length,
      promptTokens: estimateTokens(canonical),
      systemTokens: estimateTokens(system),
      toolsTokens: tools.length ? estimateTokens(JSON.stringify(tools)) : 0,
      userTokens: estimateTokens(user),
      prefixReuseTokens: prev ? estimateTokens(canonical.slice(0, commonPrefix(prev.canonical, canonical))) : 0,
      reasoning,
      outputTokens: OUTPUT_TOKENS[purpose],
      reasoningTokens: reasoning ? REASONING_TOKENS[purpose] : 0,
      pageChars: untrustedChars(user),
      newPageChars: untrustedChars(users.at(-1) ?? ''),
      canonical,
      answer: typeof d === 'string' ? 'text' : d.name,
      ...(typeof body.model === 'string' && body.model !== 'synthetic' && { model: body.model }),
    };
    const page = [...users].reverse().map((u) => blockOf(u, 'CURRENT PAGE')).find((b) => b !== undefined);
    if (page) rec.pageBlock = page;
    calls.push(rec);
    if ((init.signal as AbortSignal | undefined)?.aborted) throw new DOMException('aborted', 'AbortError');
    const think = reasoning ? `<think>\n${'Synthetic reasoning. '.repeat(4)}\n</think>\n\n` : '<think>\n\n</think>\n\n';
    const message =
      typeof d === 'string'
        ? { role: 'assistant', content: `${think}${d}` }
        : { role: 'assistant', content: think, tool_calls: [{ id: `call_${calls.length}`, type: 'function', function: { name: d.name, arguments: JSON.stringify(d.args) } }] };
    return new Response(JSON.stringify({ choices: [{ message, finish_reason: typeof d === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: rec.promptTokens, completion_tokens: rec.outputTokens + rec.reasoningTokens } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchFn, calls };
}

/**
 * PERF-02: a modelled Ollama `/api/chat` in front of the scripted model
 * (synthetic, not a real server). Native requests are turned into the
 * OpenAI-compatible body the scripted model reads (`think: false` becomes the
 * same `/no_think` switch the `/v1` path sends, so the recorded prompts and
 * counts match), and its answers into Ollama's native shape with
 * nanosecond timings modelled from the ASSUMPTIONS row of `size`:
 * `load_duration` on the first request after a cold start (0 once loaded, or
 * after an empty-messages warm-up), `prompt_eval_cached_count` from the prefix
 * shared with the previous request, and prompt/eval durations from the token
 * rates. Records what each request carried (num_ctx, keep_alive, think).
 */
export function nativeOllamaModel(scripted: ReturnType<typeof scriptedModel>, size: ModelSize = 'qwen3:8b') {
  const a = LATENCY_ASSUMPTIONS[size];
  let loaded = false;
  const sent: { path: string; messages: number; numCtx?: number; keepAlive?: unknown; think?: unknown; loadMs?: number }[] = [];
  const fetchFn = async (url: string, init: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    if (path !== '/api/chat') return scripted.fetchFn(url, init);
    const body = JSON.parse(String(init.body)) as { model?: string; messages: { role: string; content: string; tool_calls?: { function: { name: string; arguments: unknown } }[] }[]; tools?: unknown[]; think?: boolean; keep_alive?: unknown; options?: { num_ctx?: number } };
    const rec: (typeof sent)[number] = { path, messages: body.messages.length, ...(body.options?.num_ctx !== undefined && { numCtx: body.options.num_ctx }), ...(body.keep_alive !== undefined && { keepAlive: body.keep_alive }), ...(body.think !== undefined && { think: body.think }) };
    sent.push(rec);
    const loadMs = loaded ? 0 : a.loadMs;
    loaded = true;
    rec.loadMs = loadMs;
    const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
    if (!body.messages.length) return json({ model: 'synthetic', message: { role: 'assistant', content: '' }, done: true, done_reason: 'load', load_duration: loadMs * 1e6 });
    const lastUser = body.messages.map((m) => m.role).lastIndexOf('user');
    const messages = body.messages.map((m, i) => ({
      role: m.role,
      content: i === lastUser && body.think === false ? `${m.content}\n\n/no_think` : m.content,
      ...(m.tool_calls && { tool_calls: m.tool_calls.map((c, k) => ({ id: `call_${k}`, type: 'function', function: { name: c.function.name, arguments: JSON.stringify(c.function.arguments) } })) }),
    }));
    const res = await scripted.fetchFn(url, { ...init, body: JSON.stringify({ model: body.model ?? 'synthetic', messages, ...(body.tools && { tools: body.tools }) }) });
    const out = (await res.json()) as { choices: { message: { content?: string | null; tool_calls?: { function: { name: string; arguments: string } }[] } }[] };
    const msg = out.choices[0]!.message;
    const call = scripted.calls.at(-1)!;
    const think = /^<think>([\s\S]*?)<\/think>\s*/.exec(msg.content ?? '');
    const content = think ? (msg.content ?? '').slice(think[0].length) : (msg.content ?? '');
    const evalCount = call.outputTokens + call.reasoningTokens;
    const cached = call.prefixReuseTokens;
    return json({
      model: 'synthetic',
      message: { role: 'assistant', content, ...(think?.[1]?.trim() && { thinking: think[1].trim() }), ...(msg.tool_calls && { tool_calls: msg.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: JSON.parse(c.function.arguments) as unknown } })) }) },
      done: true,
      done_reason: 'stop',
      load_duration: loadMs * 1e6,
      prompt_eval_count: call.promptTokens,
      prompt_eval_cached_count: cached,
      prompt_eval_duration: ((call.promptTokens - cached) / a.promptTokPerS) * 1e9,
      eval_count: evalCount,
      eval_duration: (evalCount / a.genTokPerS) * 1e9,
      total_duration: (loadMs / 1000 + (call.promptTokens - cached) / a.promptTokPerS + evalCount / a.genTokPerS) * 1e9,
    });
  };
  return { fetchFn, sent, calls: scripted.calls };
}

/* ------------------------------------------------------------------ */
/* Synthetic site behind the real BrowserController                    */
/* ------------------------------------------------------------------ */

export interface SitePage {
  url: string;
  title: string;
  elements: ResolvedElement[];
  text: string;
  headings: string[];
  links: { text: string; href: string }[];
}

export interface BrowserOp {
  /** The agent's action (or 'content:<type>' for a content-script request). */
  type: string;
  /** Result JSON size, for read operations. */
  resultChars: number;
  /** Identical to the previous snapshot with no page change in between. */
  redundant?: boolean;
}

/**
 * A small synthetic site: a page per URL, typing changes values, a click on a
 * button named "Submit" or "Next" moves to `onSubmit`. Every content request
 * is recorded. The tab is the FakeTabs tab 1.
 */
export function syntheticSite(pages: Record<string, SitePage>, start: string, opts: { onSubmit?: Record<string, string>; /** Report a navigation in the evidence, as the content script does. */ reportNavigation?: boolean; /** Every click, with the page's field values by name (an oracle independent of the code under test). */ onClick?: (name: string, fields: Record<string, string>) => void } = {}) {
  const tabs = new FakeTabs();
  tabs.tabs.set(1, tab({ id: 1, url: start, title: pages[start]!.title }));
  let docId = 1;
  const current = () => pages[tabs.tabs.get(1)!.url] ?? pages[start]!;
  const values = new Map<string, string>();
  const snap = (): PageSnapshot => {
    const p = current();
    return {
      url: p.url,
      title: p.title,
      documentId: `doc-${docId}`,
      viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0, scrollHeight: 2400, scrollWidth: 1280 },
      elements: p.elements.map((e) => (values.has(`${p.url}#${e.ref}`) ? { ...e, value: values.get(`${p.url}#${e.ref}`)! } : e)),
      truncated: 0,
      frames: [],
      headings: p.headings,
    };
  };
  const inspection = (): PageInspection => {
    const p = current();
    return {
      url: p.url,
      title: p.title,
      lang: 'en',
      meta: { description: `Synthetic page ${p.title}` },
      headings: p.headings.map((h, i) => ({ level: i ? 2 : 1, text: h })),
      links: p.links.map((l) => ({ ...l, sameOrigin: true })),
      text: p.text,
    } as unknown as PageInspection;
  };
  const ops: BrowserOp[] = [];
  let lastSnap: string | undefined;
  let changed = true;
  const content = new FakeContent({
    pageInfo: () => ({ url: current().url, title: current().title, readyState: 'complete', documentId: `doc-${docId}` }),
    snapshot: (body: { options?: { maxElements?: number } }) => {
      // Like the content script: at most maxElements elements, the rest counted as truncated.
      const all = snap();
      const max = body.options?.maxElements;
      const s = max !== undefined && all.elements.length > max ? { ...all, elements: all.elements.slice(0, max), truncated: all.elements.length - max } : all;
      const j = JSON.stringify(s);
      ops.push({ type: 'content:snapshot', resultChars: j.length, ...(j === lastSnap && !changed && { redundant: true }) });
      lastSnap = j;
      changed = false;
      return s;
    },
    resolve: (body: { target: { ref?: string; name?: string } }) => {
      const t = body.target;
      const el = current().elements.find((e) => (t.ref ? e.ref === t.ref : e.name === t.name));
      if (!el) throw new AgentError('TARGET_NOT_FOUND', 'not found', true);
      return el;
    },
    perform: (body: { action: BrowserAction }) => {
      const a = body.action;
      changed = true;
      const ref = 'target' in a && a.target && 'ref' in a.target ? a.target.ref : undefined;
      const el = current().elements.find((e) => e.ref === ref);
      if (a.type === 'type' && el) values.set(`${current().url}#${el.ref}`, a.text);
      let left: string | undefined;
      if (a.type === 'click' && el) {
        opts.onClick?.(el.name, Object.fromEntries(current().elements.map((e) => [e.name, values.get(`${current().url}#${e.ref}`) ?? ''])));
        const to = el.href && pages[el.href] ? el.href : /^(submit|next|save|search)$/i.test(el.name) ? opts.onSubmit?.[current().url] : undefined;
        if (to) {
          tabs.tabs.get(1)!.url = to;
          tabs.tabs.get(1)!.title = pages[to]!.title;
          docId++;
          if (opts.reportNavigation) left = to;
        }
      }
      return { verification: { status: 'verified', evidence: [left ? `page navigated to ${left}` : 'synthetic page changed'] }, ...(el && { target: el }) };
    },
    extractText: (body: { maxLength?: number }) => {
      const t = current().text;
      const r = body.maxLength !== undefined && t.length > body.maxLength ? { text: t.slice(0, body.maxLength), truncated: true } : { text: t, truncated: false };
      ops.push({ type: 'content:extractText', resultChars: JSON.stringify(r).length });
      return r;
    },
    inspect: (body: { maxTextLength?: number }) => {
      // Like the content script: the visible text is cut at the requested length.
      const full = inspection();
      const max = body.maxTextLength;
      const r = max !== undefined && (full.text?.length ?? 0) > max ? { ...full, text: full.text!.slice(0, max), textTruncated: true } : full;
      ops.push({ type: 'content:inspect', resultChars: JSON.stringify(r).length });
      return r;
    },
    waitFor: () => ({ satisfied: true, elapsedMs: 0 }),
  } as never);
  const nav = new FakeNavigation(tabs);
  const navigate = nav.navigate.bind(nav);
  nav.navigate = async (id: number, url: string) => {
    changed = true;
    if (opts.reportNavigation) values.clear(); // a page load starts with empty fields
    docId++;
    const r = await navigate(id, url);
    tabs.tabs.get(1)!.title = pages[url]?.title ?? 'Synthetic';
    return { ...r, title: pages[url]?.title ?? 'Synthetic' };
  };
  /** Back to the start page with empty fields (the next row of a table job). */
  const reset = () => {
    values.clear();
    tabs.tabs.set(1, tab({ id: 1, url: start, title: pages[start]!.title }));
    docId++;
    changed = true;
  };
  return {
    /** The current page's field values by name. */
    fields: () => Object.fromEntries(current().elements.map((e) => [e.name, values.get(`${current().url}#${e.ref}`) ?? ''])), tabs, content, nav, ops, current, reset };
}

/* ------------------------------------------------------------------ */
/* One task through orchestrator + real controller                     */
/* ------------------------------------------------------------------ */

export interface RunOptions {
  instruction: string;
  site: ReturnType<typeof syntheticSite>;
  decide: (c: CallView) => Wire;
  model?: ModelProviderConfig['model'];
  reasoning?: ModelProviderConfig['reasoning'];
  runtimeContext?: number;
  /** PERF-08: decisions continue one conversation per document (on in production, extension/background/index.ts). Default true. */
  snapshotDelta?: boolean;
  /** PERF-24: summary from the verified log (on in production, extension/background/index.ts). Default true. */
  summaryFromLog?: boolean;
  /** PERF-13: native routes for single-action forms (on in production, extension/background/index.ts). Default true. */
  nativeRoutes?: boolean;
  /** PERF-10: one interpret-and-plan call; single-step simple tasks planned in code (on in production). Default true. */
  fewerPlanningCalls?: boolean;
  /** A task repository the test can seed (default: a fresh in-memory one). */
  repo?: MemoryTaskRepository;
  settings?: (s: Settings) => void;
  /** Approve (true) or reject (false) every approval the controller asks for. */
  approve?: boolean | (() => boolean);
  prepared?: Parameters<ExecutionOrchestrator['startPrepared']>[0];
  /** PERF-23 live mode only (tests/perf/inferenceLive.ts): a real loopback server instead of the scripted model. */
  baseUrl?: string;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  /**
   * PERF-02: the transport, as providerFactory.buildProvider selects it. 'openai' (default for the synthetic scripted
   * model) keeps the OpenAI-compatible client; 'auto' uses production selection (native /api/chat for an Ollama on
   * port 11434), which live mode uses. The synthetic native rows pass a fetchFn from `nativeOllamaModel`.
   */
  transport?: 'openai' | 'auto';
  /** PERF-16/25: the profile's num_ctx and keep_alive for the native transport (default Balanced). */
  runtime?: NativeRuntime;
  /**
   * PERF-04: model routing as production wires it (providerFactory `routing`), with these settings and installed
   * models (default: the four Qwen3 sizes). Absent: the single configured model.
   */
  routing?: { settings: RoutingSettings; installed?: readonly string[] };
  /** PERF-04 qualification: wraps the provider the orchestrator gets (records or scripts requests at the provider level). */
  wrapProvider?: (p: ModelProvider) => ModelProvider;
}

export function makeEnv(o: Omit<RunOptions, 'instruction' | 'prepared'>) {
  const model = scriptedModel(o.decide);
  const settings = mergeSettings(DEFAULT_SETTINGS, { privacy: { allowExternalModelText: true }, executionMode: 'supervised' });
  o.settings?.(settings);
  const approvals = new ApprovalManager();
  const env = { approvalsAsked: 0, approvalRequests: [] as { summary: string; reasons: string[]; action: unknown; target?: unknown }[] };
  approvals.onChange((e) => {
    if (e.type === 'requested') {
      env.approvalsAsked++;
      env.approvalRequests.push({ summary: e.approval.summary, reasons: e.approval.reasons, action: e.approval.action, ...(e.approval.target && { target: e.approval.target }) });
      queueMicrotask(() => approvals.resolve(e.approval.id, typeof o.approve === 'function' ? o.approve() : (o.approve ?? true)));
    }
  });
  const audit = new MemoryAuditLog();
  const controller = new BrowserController({ tabs: o.site.tabs, navigation: o.site.nav, content: o.site.content, screenshots: fakeScreenshots, approvals, audit, getSettings: async () => settings, emit: () => undefined });
  const actions: { type: string; ok: boolean; code?: string }[] = [];
  const cfg: ModelProviderConfig = { baseUrl: o.baseUrl ?? 'http://localhost:11434/v1', model: o.model ?? 'qwen3:8b', supportsVision: false, timeoutMs: o.timeoutMs ?? 60_000, ...(o.reasoning && { reasoning: o.reasoning }) };
  const fetchFn = o.fetchFn ?? model.fetchFn;
  const orch = new ExecutionOrchestrator({
    repo: o.repo ?? new MemoryTaskRepository(),
    executeAction: async (a, opts) => {
      const r: ActionResult = await controller.executeAction(a, { initiator: 'agent', ...opts });
      actions.push({ type: a.type, ok: r.success, ...(r.error && { code: r.error.code }) });
      o.site.ops.push({ type: a.type, resultChars: r.result === undefined ? 0 : JSON.stringify(r.result).length });
      return r;
    },
    // As in production (providerFactory.createProvider): the per-phase request policy, no resend of timed-out local requests.
    // PERF-02: 'auto' is production selection (buildProvider): native /api/chat for an Ollama, with its /v1 fallback.
    getProvider: async () => {
      const r = o.routing;
      const routing = r && { routing: () => r.settings, installedModels: async () => new Set(r.installed ?? QWEN3_LADDER) };
      const openai = (c: ModelProviderConfig) => withRequestPolicy(new OpenAICompatibleProvider(c, undefined, fetchFn, 2, false), c);
      const p =
        (o.transport ?? (o.baseUrl ? 'auto' : 'openai')) === 'auto'
          ? buildProvider(cfg, undefined, { fetchFn, maxRetries: 2, ...(o.runtime && { runtime: () => o.runtime! }), ...routing })
          : routing
            ? withModelRouting(cfg, (model) => openai({ ...cfg, model }), { settings: routing.routing, installed: routing.installedModels })
            : openai(cfg);
      return o.wrapProvider ? o.wrapProvider(p) : p;
    },
    getSettings: async () => settings,
    getTab: async (id) => o.site.tabs.get(id).catch(() => undefined),
    cancelApprovals: () => undefined,
    emit: () => undefined,
    keepAlive: () => () => undefined,
    sleep: async () => undefined,
    ...(o.runtimeContext && { runtimeContext: async () => o.runtimeContext }),
    summaryFromLog: o.summaryFromLog ?? true,
    snapshotDelta: o.snapshotDelta ?? true,
    nativeRoutes: o.nativeRoutes ?? true,
    fewerPlanningCalls: o.fewerPlanningCalls ?? true,
  });
  return { orch, model, audit, actions, env, settings, controller };
}

/** Runs a started task to its end, approving every plan (as the owner does in supervised mode). */
export async function drive(orch: ExecutionOrchestrator, started: TaskRecord): Promise<TaskRecord> {
  let task = started;
  for (let i = 0; i < 10; i++) {
    await orch.idle(task.id);
    task = await orch.get(task.id);
    if (task.status !== 'awaiting_plan_approval') break;
    await orch.approvePlan(task.id, true);
  }
  return task;
}

export async function runTask(o: RunOptions) {
  const e = makeEnv(o);
  const heap0 = process.memoryUsage().heapUsed;
  const started = o.prepared ? await e.orch.startPrepared(o.prepared) : await e.orch.start({ instruction: o.instruction, tabId: 1 });
  const task = await drive(e.orch, started);
  const heapDeltaMB = (process.memoryUsage().heapUsed - heap0) / 1_048_576;
  return { task, calls: e.model.calls, actions: e.actions, ops: o.site.ops, audit: e.audit.entries, approvalsAsked: e.env.approvalsAsked, approvalRequests: e.env.approvalRequests, content: o.site.content, heapDeltaMB, orch: e.orch, settings: e.settings };
}

/* ------------------------------------------------------------------ */
/* Analysis                                                            */
/* ------------------------------------------------------------------ */

export interface ModelledTime {
  loadMs: number;
  ttftMs: number;
  promptEvalMs: number;
  inferenceMs: number;
  totalModelMs: number;
}

/**
 * Modelled model time of a task's calls: load once if cold; prompt eval of
 * the tokens a warm prefix cache does not cover; generation of reasoning and
 * answer tokens. TTFT is the first token of the first call (reasoning
 * included); prompt eval and inference are summed over the task.
 */
export function modelTime(calls: readonly CallRecord[], size: ModelSize, o: { cold?: boolean; prefixCache?: boolean; quant?: Quant } = {}): ModelledTime {
  const a = LATENCY_ASSUMPTIONS[size];
  const q = QUANT_ASSUMPTIONS[o.quant ?? 'Q4_K_M'];
  const loadMs = o.cold && calls.length ? a.loadMs * q.load : 0;
  let promptEvalMs = 0;
  let inferenceMs = 0;
  let ttftMs = 0;
  calls.forEach((c, i) => {
    const evalTokens = o.prefixCache === false || (i === 0 && o.cold) ? c.promptTokens : c.promptTokens - c.prefixReuseTokens;
    const pe = (evalTokens / (a.promptTokPerS * q.prompt)) * 1000;
    const gen = ((c.outputTokens + c.reasoningTokens) / (a.genTokPerS * q.gen)) * 1000;
    if (i === 0) ttftMs = loadMs + pe + 1000 / (a.genTokPerS * q.gen);
    promptEvalMs += pe;
    inferenceMs += gen;
  });
  const r = (x: number) => Math.round(x);
  return { loadMs: r(loadMs), ttftMs: r(ttftMs), promptEvalMs: r(promptEvalMs), inferenceMs: r(inferenceMs), totalModelMs: r(loadMs + promptEvalMs + inferenceMs) };
}

/**
 * PERF-04: modelled model time of a ROUTED task: each call at the size it was sent to (`CallRecord.model`; any other
 * name counts as `fallback`). Each model has its own KV/prefix cache, so a prompt reuses only the prefix it shares
 * with the previous call to the SAME model; cold, each model used loads once.
 */
export function modelTimeRouted(calls: readonly CallRecord[], fallback: ModelSize, o: { cold?: boolean } = {}): ModelledTime & { byModel: Record<string, number> } {
  const sizeOf = (c: CallRecord): ModelSize => ((QWEN3_LADDER as readonly string[]).includes(c.model ?? '') ? (c.model as ModelSize) : fallback);
  const lastBy = new Map<ModelSize, string>();
  let loadMs = 0;
  let promptEvalMs = 0;
  let inferenceMs = 0;
  let ttftMs = 0;
  const byModel: Record<string, number> = {};
  calls.forEach((c, i) => {
    const size = sizeOf(c);
    const a = LATENCY_ASSUMPTIONS[size];
    const prev = lastBy.get(size);
    const load = o.cold && prev === undefined ? a.loadMs : 0;
    let shared = 0;
    if (prev !== undefined) {
      const n = Math.min(prev.length, c.canonical.length);
      while (shared < n && prev.charCodeAt(shared) === c.canonical.charCodeAt(shared)) shared++;
    }
    const evalTokens = prev === undefined ? c.promptTokens : c.promptTokens - estimateTokens(c.canonical.slice(0, shared));
    const pe = (evalTokens / a.promptTokPerS) * 1000;
    const gen = ((c.outputTokens + c.reasoningTokens) / a.genTokPerS) * 1000;
    if (i === 0) ttftMs = load + pe + 1000 / a.genTokPerS;
    lastBy.set(size, c.canonical);
    loadMs += load;
    promptEvalMs += pe;
    inferenceMs += gen;
    byModel[size] = (byModel[size] ?? 0) + 1;
  });
  const r = (x: number) => Math.round(x);
  return { loadMs: r(loadMs), ttftMs: r(ttftMs), promptEvalMs: r(promptEvalMs), inferenceMs: r(inferenceMs), totalModelMs: r(loadMs + promptEvalMs + inferenceMs), byModel };
}

export function browserTime(ops: readonly BrowserOp[]): number {
  let ms = 0;
  for (const op of ops) {
    if (op.type.startsWith('content:')) continue; // counted through the agent action that caused it
    const key = op.type === 'inspectPage' ? 'inspect' : op.type;
    ms += BROWSER_OP_MS[key] ?? BROWSER_OP_MS.default!;
  }
  return ms;
}

export interface Redundancy {
  /** A request identical to an earlier one in the task. */
  duplicateRequests: number;
  /**
   * A decision request that sends a full CURRENT PAGE view identical to the last full view sent
   * (for stateless requests: the same block as the decision before it). A PERF-08 `unchanged` or
   * delta message is not a resend.
   */
  unchangedPageResends: number;
  /**
   * PERF-08 (#174): why each unchanged-page resend was a stateless message rather than a follow-up, from the request
   * just before it (what a one-slot local prompt cache holds):
   * - `kind`: another kind of decision (actor and condition have different system prompts and tools);
   * - `tools`: another tool set (PERF-05 prunes per step), so the cache breaks at the tool block;
   * - `other_request`: another kind of model request in between (summary, plan, answer ...);
   * - `prefix_cached`: same kind and tools, and the whole repeated page lies inside the prefix shared with that
   *   request, so a warm prefix cache evaluates none of it again (a follow-up would not be cheaper);
   * - `uncached`: none of the above: a resend a warm cache must evaluate again (should stay 0).
   */
  unchangedPageResendCauses: Partial<Record<'kind' | 'tools' | 'other_request' | 'prefix_cached' | 'uncached', number>>;
  /** Interpretation and planning as two calls where one would do. */
  separateInterpretAndPlan: number;
  /** Decisions that chose no browser action (remember, step_done, ask_user ...). */
  nonActingDecisions: number;
  /** Page snapshots identical to the previous one with no page change in between. */
  redundantSnapshots: number;
}

/** See Redundancy.unchangedPageResendCauses. */
function resendCause(c: CallRecord, prev: CallRecord | undefined): keyof Redundancy['unchangedPageResendCauses'] {
  if (!prev || (prev.purpose !== 'decide' && prev.purpose !== 'condition')) return 'other_request';
  if (prev.purpose !== c.purpose) return 'kind';
  if (prev.tools.join(',') !== c.tools.join(',')) return 'tools';
  // The full view that was resent: the last one in the prompt (a follow-up's `full view now` is in its last message).
  const start = [...c.canonical.matchAll(/CURRENT PAGE(:| \(full view)/g)].at(-1)?.index ?? -1;
  const end = c.canonical.indexOf('</untrusted_page_content>', start);
  return start >= 0 && end >= 0 && commonPrefix(prev.canonical, c.canonical) >= end ? 'prefix_cached' : 'uncached';
}

export function redundancy(calls: readonly CallRecord[], ops: readonly BrowserOp[]): Redundancy {
  const seen = new Set<string>();
  let duplicateRequests = 0;
  let unchangedPageResends = 0;
  const causes: Redundancy['unchangedPageResendCauses'] = {};
  let prev: CallRecord | undefined;
  let lastFull: string | undefined;
  // The listing of a full view, whether first in a conversation (`CURRENT PAGE:`) or inside a follow-up (`CURRENT PAGE (full view now …):`).
  const fullView = (b: string | undefined) => (b && /^CURRENT PAGE(:| \(full view)/.test(b) ? b.slice(b.indexOf('<untrusted_page_content>')) : undefined);
  for (const c of calls) {
    if (seen.has(c.canonical)) duplicateRequests++;
    seen.add(c.canonical);
    if (c.purpose === 'decide' || c.purpose === 'condition') {
      const full = fullView(c.pageBlock);
      if (full !== undefined && full === lastFull) {
        unchangedPageResends++;
        const cause = resendCause(c, prev);
        causes[cause] = (causes[cause] ?? 0) + 1;
      }
      // A delta means the page changed: a later full view is not a resend of the earlier one.
      if (full !== undefined || c.pageBlock === undefined || /^CURRENT PAGE \(changed/.test(c.pageBlock)) lastFull = full;
    }
    prev = c;
  }
  const has = (p: Purpose) => calls.some((c) => c.purpose === p);
  return {
    duplicateRequests,
    unchangedPageResends,
    unchangedPageResendCauses: causes,
    separateInterpretAndPlan: has('interpret') && has('plan') ? 1 : 0,
    nonActingDecisions: calls.filter((c) => (c.purpose === 'decide' || c.purpose === 'condition') && !BROWSER_TOOLS.has(c.answer)).length,
    redundantSnapshots: ops.filter((o) => o.redundant).length,
  };
}

/** Untrusted page characters sent to the model ÷ characters the browser returned from reads (lower = more compressed). */
export function compressionRatio(calls: readonly CallRecord[], ops: readonly BrowserOp[]): number | null {
  const read = ops.filter((o) => o.type.startsWith('content:')).reduce((s, o) => s + o.resultChars, 0);
  const sent = calls.reduce((s, c) => s + c.newPageChars, 0);
  return read ? Math.round((sent / read) * 1000) / 1000 : null;
}

export function summarizeCalls(calls: readonly CallRecord[]) {
  const sum = (f: (c: CallRecord) => number) => calls.reduce((s, c) => s + f(c), 0);
  const prompt = sum((c) => c.promptTokens);
  return {
    modelCalls: calls.length,
    byPurpose: calls.reduce<Record<string, number>>((m, c) => ((m[c.purpose] = (m[c.purpose] ?? 0) + 1), m), {}),
    promptTokens: prompt,
    maxPromptTokens: Math.max(0, ...calls.map((c) => c.promptTokens)),
    outputTokens: sum((c) => c.outputTokens),
    reasoningTokens: sum((c) => c.reasoningTokens),
    systemPlusToolsTokens: sum((c) => c.systemTokens + c.toolsTokens),
    prefixReuseShare: prompt ? Math.round((sum((c) => c.prefixReuseTokens) / prompt) * 1000) / 1000 : 0,
    /** PERF-08: untrusted page tokens newly sent per task (a follow-up's earlier messages are not counted again). */
    pageTokensSent: sum((c) => (c.newPageChars ? estimateTokens('x'.repeat(c.newPageChars)) : 0)),
    reasoningCalls: calls.filter((c) => c.reasoning).length,
    /** Mean prompt composition per request kind: system prompt, tool schemas, user turn (tokens). */
    composition: Object.fromEntries(
      [...new Set(calls.map((c) => c.purpose))].map((p) => {
        const xs = calls.filter((c) => c.purpose === p);
        const avg = (f: (c: CallRecord) => number) => Math.round(xs.reduce((s, c) => s + f(c), 0) / xs.length);
        return [p, { prompt: avg((c) => c.promptTokens), system: avg((c) => c.systemTokens), tools: avg((c) => c.toolsTokens), toolCount: avg((c) => c.tools.length), user: avg((c) => c.userTokens), page: avg((c) => estimateTokens('x'.repeat(c.pageChars))) }];
      }),
    ),
  };
}

export { element };
