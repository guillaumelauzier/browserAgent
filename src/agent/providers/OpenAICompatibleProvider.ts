import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { checkEndpoint, credentialFor, isRedirect, scrubSecrets, type BoundCredential } from '../../security/credentials';
import type { ChatMessage, CompletionRequest, CompletionResponse, InferenceProgress, ModelProvider, ModelProviderConfig, RequestLimits, ServerCallMetrics, TimeoutDetails, ToolCall } from '../types';
import { detectLocalProvider, LLAMACPP_JINJA_ADVICE, ollamaOriginAdvice } from './localProviders';
import { estimateCallMetrics, mergeServerMetrics, parseServerMetrics } from './callMetrics';
import { NO_THINK, normalizeArguments, recoverToolCalls, splitReasoning, supportsNoThinkSwitch } from './modelOutput';

const log = createLogger('provider');

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string | Record<string, unknown> };
}

export interface WireMessage {
  role?: string;
  content?: string | null;
  tool_calls?: WireToolCall[];
  /** vLLM, llama.cpp, LM Studio. */
  reasoning_content?: string | null;
  /** Newer Ollama versions. */
  reasoning?: string | null;
}

function toWire(m: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCallId) out.tool_call_id = m.toolCallId;
  if (m.toolCalls?.length) {
    out.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
  }
  return out;
}

/**
 * The assistant message, reasoning split off and tool calls normalised. When
 * tools were offered and the server returned none, calls written as text are
 * recovered (see ./modelOutput.ts).
 */
export function fromWire(m: WireMessage | undefined, offeredTools: readonly string[]): { message: ChatMessage; recovered: boolean; cutOffInReasoning: boolean } {
  let toolCalls: ToolCall[] = (m?.tool_calls ?? [])
    .filter((c) => c.function?.name)
    .map((c, i) => ({
      id: c.id || `call_${i}`,
      name: c.function!.name!,
      // Some servers return parsed objects instead of JSON strings, or fenced or slightly malformed JSON.
      arguments: normalizeArguments(c.function!.arguments),
    }));
  const raw = typeof m?.content === 'string' ? m.content : null;
  const split = splitReasoning(raw, m?.reasoning_content ?? m?.reasoning);
  let recovered = false;
  if (!toolCalls.length && offeredTools.length) {
    // Only the actionable part: a call drafted inside the reasoning is not a decision.
    toolCalls = recoverToolCalls(split.content, offeredTools);
    recovered = toolCalls.length > 0;
  }
  const content = recovered ? split.content.replace(/<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi, '').trim() : split.content;
  const msg: ChatMessage = { role: 'assistant', content: raw === null && !split.reasoning ? null : content };
  if (split.reasoning) msg.reasoning = split.reasoning;
  if (toolCalls.length) msg.toolCalls = toolCalls;
  return { message: msg, recovered, cutOffInReasoning: !!split.unterminated && !toolCalls.length && !content };
}

/**
 * Appends Qwen3's /no_think switch to the last user message (text only), or
 * to the last system message when there is no user message (Qwen3 reads the
 * latest switch in either). Nothing else in the prompt changes. Exported for
 * tests.
 */
export function withNoThink(messages: ChatMessage[]): ChatMessage[] {
  const roles = messages.map((m) => m.role);
  const user = roles.lastIndexOf('user');
  const i = user >= 0 ? user : roles.lastIndexOf('system');
  if (i < 0) return messages;
  const m = messages[i]!;
  const content = typeof m.content === 'string' ? `${m.content}\n\n${NO_THINK}` : [...(m.content ?? []), { type: 'text' as const, text: NO_THINK }];
  return messages.map((x, k) => (k === i ? { ...m, content } : x));
}

/** llama-server's answer to a request with tools when it runs without its Jinja template engine. */
const LLAMACPP_NEEDS_JINJA = /requires? --jinja/i;

export const RETRY_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

/**
 * Client for any OpenAI-compatible `/chat/completions` endpoint (OpenAI,
 * Anthropic's compatibility endpoint, OpenRouter, Ollama, LM Studio, vLLM...).
 * The API key is passed in by the background worker and never logged. It is
 * attached only to its own origin over https (or http to this machine), and a
 * redirect is never followed with it (#26).
 */
export class OpenAICompatibleProvider implements ModelProvider {
  constructor(
    private readonly config: ModelProviderConfig,
    /** A bare string is bound to the configured base URL's origin. */
    private readonly apiKey: string | BoundCredential | undefined,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    private readonly maxRetries = 2,
    /**
     * Resend a request that timed out. Off for local servers: they keep
     * generating the abandoned answer, so a resend only doubles their load.
     */
    private readonly retryTimeouts = true,
    /** chrome-extension://<id>, named in Ollama's OLLAMA_ORIGINS advice. */
    private readonly extensionOrigin?: string,
  ) {}

  private credential(): BoundCredential | undefined {
    if (!this.apiKey) return undefined;
    if (typeof this.apiKey !== 'string') return this.apiKey;
    const c = checkEndpoint(this.config.baseUrl);
    return 'origin' in c ? { secret: this.apiKey, origin: c.origin } : undefined;
  }

  /** Advice for an HTTP error; a local Ollama's 403 is its origin check, not an API key problem. */
  private statusHint(status: number): string {
    const local = detectLocalProvider(this.config.baseUrl);
    if (status === 403 && local?.kind === 'ollama') return ` ${ollamaOriginAdvice(this.extensionOrigin)}`;
    if (status === 401 || status === 403) return local ? ' The local server refused the request; check its access settings.' : ' Check the API key.';
    if (status === 404) return local?.kind === 'ollama' ? ` Check the base URL and that the model is installed (\`ollama pull ${this.config.model}\`).` : ' Check the base URL and model name.';
    return '';
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    // Limits that fired and requests resent before the final answer or error (#174 diagnostics).
    const attempts = { timeouts: 0, retries: 0 };
    try {
      return await this.completeOnce(req, attempts);
    } catch (e) {
      // A single fired limit is already in details.timeout; attempts are added only when something was resent.
      if (e instanceof AgentError && (attempts.retries || attempts.timeouts > 1)) (e as { details?: Record<string, unknown> }).details = { ...e.details, attempts: { ...attempts } };
      throw e;
    }
  }

  private async completeOnce(req: CompletionRequest, attempts: { timeouts: number; retries: number }): Promise<CompletionResponse> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    if (req.signal?.aborted) throw cancelled();
    const limits: RequestLimits = req.limits ?? { totalMs: this.config.timeoutMs };
    const mode = req.reasoning ?? (this.config.reasoning === 'off' ? 'off' : 'default');
    const noThink = mode === 'off' && supportsNoThinkSwitch(this.config.model);
    const wantStream = !!req.onProgress && this.config.stream !== false;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: (noThink ? withNoThink(req.messages) : req.messages).map(toWire),
      temperature: req.temperature ?? 0,
    };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      body.tool_choice = req.toolChoice ?? 'auto';
    }
    if (wantStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }
    // PERF-22 (#174): ask llama-server to reuse the slot's KV prefix. Sent only to a llama.cpp server:
    // other servers (Ollama, LM Studio, remote APIs) may reject a field they do not know.
    const localKind = detectLocalProvider(this.config.baseUrl)?.kind;
    if (localKind === 'llamacpp') body.cache_prompt = true;
    // PERF-02 (#174): Ollama's /v1 documents `reasoning_effort: "none"` as its off switch (it maps to think=false for
    // boolean thinking models). Sent only to a local Ollama, only with Qwen3's /no_think (kept for older Ollama
    // versions), so no other server or model gets a field it may not know.
    if (localKind === 'ollama' && noThink) body.reasoning_effort = 'none';
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const cred = this.credential();
    const decision = credentialFor(cred, url);
    if (decision.send) headers.authorization = `Bearer ${decision.secret}`;
    else if (decision.reason) throw new AgentError('PROVIDER_NOT_CONFIGURED', `The API key was not sent. ${decision.reason}`, false);
    const scrub = (text: string) => scrubSecrets(text, [cred?.secret]);
    const payload = JSON.stringify(body);
    const offeredTools = (req.tools ?? []).map((t) => t.name);

    const firstSendAt = Date.now();
    for (let attempt = 0; ; attempt++) {
      if (req.signal?.aborted) throw cancelled();
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      req.signal?.addEventListener('abort', onAbort);
      const watch = new RequestWatch(limits, wantStream, () => ctrl.abort(), wantStream ? req.onProgress : undefined);
      /** A limit fired: retried like before (never for the reasoning budget), else reported with its details. */
      const limitFired = async (): Promise<'retry'> => {
        const err = watch.error();
        attempts.timeouts++;
        if (err.details?.reason !== 'reasoning_budget' && attempt < this.maxRetries && this.retryTimeouts) {
          log.warn('model request timed out, retrying', { attempt, limit: watch.fired });
          attempts.retries++;
          await backoff(attempt, undefined, req.signal);
          return 'retry';
        }
        throw err;
      };
      try {
        let res: Response;
        try {
          res = await this.fetchFn(url, { method: 'POST', headers, body: payload, signal: ctrl.signal, redirect: 'manual' });
        } catch (err) {
          watch.stop();
          if (req.signal?.aborted) throw cancelled();
          if (watch.fired) {
            await limitFired();
            continue;
          }
          if (attempt < this.maxRetries) {
            log.warn('model request failed, retrying', { attempt, timedOut: false });
            attempts.retries++;
            await backoff(attempt, undefined, req.signal);
            continue;
          }
          throw new AgentError('MODEL_ERROR', `Cannot reach the model provider: ${scrub(errMsg(err))}`, true, { reason: 'offline' });
        }

        if (isRedirect(res)) {
          watch.stop();
          throw new AgentError('MODEL_ERROR', 'The model provider redirected the request elsewhere; it was not followed and the API key was not sent there. Check the base URL.', false, { redirect: true });
        }
        if (!res.ok) {
          const text = await untilAborted(res.text(), ctrl.signal).catch(() => '');
          watch.stop();
          if (req.signal?.aborted) throw cancelled();
          if (watch.fired) {
            await limitFired();
            continue;
          }
          // llama-server run with --no-jinja refuses every request that offers tools, with HTTP 500, while its /props still
          // reports tool support (#134, build b13602): a resend cannot succeed and only a restart helps.
          if (localKind === 'llamacpp' && body.tools && LLAMACPP_NEEDS_JINJA.test(text)) {
            throw new AgentError('MODEL_ERROR', `Model provider returned HTTP ${res.status}. ${LLAMACPP_JINJA_ADVICE}`, false, { status: res.status, reason: 'tools_disabled' });
          }
          if (RETRY_STATUSES.has(res.status) && attempt < this.maxRetries) {
            const retryAfter = Number(res.headers.get('retry-after'));
            attempts.retries++;
            await backoff(attempt, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined, req.signal);
            continue;
          }
          const hint = this.statusHint(res.status);
          throw new AgentError('MODEL_ERROR', `Model provider returned HTTP ${res.status}.${hint} ${truncate(scrub(providerMessage(text)), 300)}`.trim(), RETRY_STATUSES.has(res.status), { status: res.status, reason: 'http' });
        }

        const isStream = wantStream && !!res.body && /text\/event-stream/i.test(res.headers.get('content-type') ?? '');
        watch.headers(isStream);
        let answer: WireAnswer;
        try {
          answer = isStream ? await readStream(res, watch, ctrl.signal, scrub) : await readJson(res, ctrl.signal);
        } catch (err) {
          watch.stop();
          if (req.signal?.aborted) throw cancelled();
          if (watch.fired) {
            await limitFired();
            continue;
          }
          if (err instanceof AgentError) throw err;
          if (isStream && attempt < this.maxRetries) {
            log.warn('model stream broke off, retrying', { attempt });
            attempts.retries++;
            await backoff(attempt, undefined, req.signal);
            continue;
          }
          throw new AgentError('MODEL_ERROR', `The connection to the model provider broke off: ${scrub(errMsg(err))}`, true, { reason: 'offline' });
        }
        watch.finish();
        if (req.signal?.aborted) throw cancelled();
        if (watch.fired) {
          await limitFired();
          continue;
        }

        const fr = answer.finishReason;
        const parsed = fromWire(answer.message, offeredTools);
        const out: CompletionResponse = {
          message: parsed.message,
          finishReason: fr === 'stop' || fr === 'tool_calls' || fr === 'length' || fr === 'content_filter' ? fr : 'unknown',
        };
        if (parsed.recovered) {
          out.recoveredToolCalls = true;
          log.info('tool call recovered from the answer text', { tools: parsed.message.toolCalls?.map((c) => c.name) });
        }
        if (parsed.cutOffInReasoning) out.reasoningCutOff = true;
        if (answer.usage) out.usage = { inputTokens: answer.usage.prompt_tokens ?? 0, outputTokens: answer.usage.completion_tokens ?? 0 };
        // Performance figures (#174): the server's own, else an estimate from lengths (flagged). Numbers only.
        const metrics = answer.metrics ?? estimateCallMetrics(JSON.stringify(body.messages).length + (body.tools ? JSON.stringify(body.tools).length : 0), outputChars(answer.message));
        out.serverMetrics = metrics;
        if (!out.usage && !metrics.estimated) out.usage = { inputTokens: metrics.promptTokens, outputTokens: metrics.outputTokens };
        const firstTokenMs = watch.firstTokenSince(firstSendAt);
        out.timing = { streamed: isStream, ...(isStream && firstTokenMs !== undefined && { firstTokenMs }) };
        if (attempts.timeouts || attempts.retries) out.attempts = { ...attempts };
        return out;
      } finally {
        watch.stop();
        req.signal?.removeEventListener('abort', onAbort);
      }
    }
  }
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
}

/** Characters of an answer (content, reasoning and tool calls), for the estimate when the server reports no usage. */
function outputChars(m: WireMessage | undefined): number {
  if (!m) return 0;
  const content = typeof m.content === 'string' ? m.content.length : 0;
  const reasoning = typeof m.reasoning === 'string' ? m.reasoning.length : typeof m.reasoning_content === 'string' ? m.reasoning_content.length : 0;
  const calls = m.tool_calls ? JSON.stringify(m.tool_calls).length : 0;
  return content + reasoning + calls;
}

/** One answer, however it arrived (a JSON body or an assembled stream). */
interface WireAnswer {
  message: WireMessage | undefined;
  finishReason?: string;
  usage?: WireUsage;
  /** Performance figures the server reported (#174). */
  metrics?: ServerCallMetrics;
}

/** Rejects when the request is aborted, so a body read never outlives its limits. */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

async function readJson(res: Response, signal: AbortSignal): Promise<WireAnswer> {
  let json: { choices?: { message?: WireMessage; finish_reason?: string }[]; usage?: WireUsage };
  const text = await untilAborted(res.text(), signal);
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    throw new AgentError('MODEL_ERROR', 'Model provider returned invalid JSON.', true, { reason: 'invalid_json' });
  }
  const choice = json.choices?.[0];
  if (!choice) throw new AgentError('MODEL_ERROR', 'Model provider returned no choices.', true, { reason: 'no_choices' });
  const out: WireAnswer = { message: choice.message };
  if (choice.finish_reason) out.finishReason = choice.finish_reason;
  if (json.usage) out.usage = json.usage;
  const metrics = parseServerMetrics(json);
  if (metrics) out.metrics = metrics;
  return out;
}

interface StreamChunk {
  choices?: {
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string | Record<string, unknown> } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: WireUsage | null;
  error?: { message?: string } | string;
}

/**
 * Reads a server-sent-events answer (`stream: true`) and assembles the same
 * message a JSON answer carries, so reasoning, recovery and cut-off checks
 * stay identical. Progress and limits are fed as the deltas arrive.
 */
async function readStream(res: Response, watch: RequestWatch, signal: AbortSignal, scrub: (s: string) => string): Promise<WireAnswer> {
  const reader = res.body!.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  const acc = new StreamAssembler();
  let buffer = '';
  let pending: string[] = [];
  let done = false;
  const handle = (payload: string): boolean => {
    if (payload === '[DONE]') return true;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(payload) as StreamChunk;
    } catch {
      return false;
    }
    if (chunk.error) {
      const msg = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message ?? 'unknown error');
      throw new AgentError('MODEL_ERROR', `The model provider reported an error while answering: ${truncate(scrub(msg), 300)}`, true, { reason: 'stream_error' });
    }
    acc.add(chunk);
    watch.update(acc.counts());
    return false;
  };
  const line = (raw: string) => {
    if (raw === '') {
      // End of an event: a data payload split over several lines.
      if (pending.length) {
        const joined = pending.join('\n');
        pending = [];
        if (handle(joined.trim())) done = true;
      }
      return;
    }
    if (raw.startsWith(':')) return;
    if (!raw.startsWith('data:')) return;
    const data = raw.slice(5).replace(/^ /, '');
    if (!pending.length) {
      const t = data.trim();
      if (t === '[DONE]') {
        done = true;
        return;
      }
      try {
        JSON.parse(t);
      } catch {
        pending.push(data);
        return;
      }
      if (handle(t)) done = true;
      return;
    }
    pending.push(data);
  };
  try {
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (signal.aborted) break;
      if (ended) {
        buffer += decoder.decode();
        if (buffer) line(buffer.replace(/\r$/, ''));
        line('');
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const l of lines) {
        line(l.replace(/\r$/, ''));
        if (done) break;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (done || signal.aborted) void reader.cancel().catch(() => undefined);
  }
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  if (!acc.sawChoice) throw new AgentError('MODEL_ERROR', 'Model provider returned no choices.', true, { reason: 'no_choices' });
  return acc.answer();
}

export interface StreamCounts {
  reasoningChars: number;
  contentChars: number;
  toolCallChars: number;
}

/**
 * Counts reasoning inside a leading `<think>` block of streamed content (Qwen
 * through Ollama) without rescanning the whole text on every delta.
 */
export class ThinkCounter {
  raw = '';
  private state: 'start' | 'think' | 'answer' = 'start';
  private thinkStart = 0;
  private thinkEnd = -1;
  private answerStart = 0;
  private scanFrom = 0;

  push(s: string): void {
    this.raw += s;
    if (this.state === 'start') {
      const lead = this.raw.length - this.raw.trimStart().length;
      const head = this.raw.slice(lead, lead + 7).toLowerCase();
      if (!head) return;
      if (head === '<think>') {
        this.state = 'think';
        this.thinkStart = lead + 7;
        this.scanFrom = this.thinkStart;
      } else if ('<think>'.startsWith(head)) {
        return; // maybe the start of a <think> tag
      } else {
        this.state = 'answer';
        this.answerStart = lead;
      }
    }
    if (this.state === 'think') {
      const i = this.raw.slice(this.scanFrom).search(/<\/think>/i);
      if (i < 0) {
        this.scanFrom = Math.max(this.thinkStart, this.raw.length - 7);
        return;
      }
      this.thinkEnd = this.scanFrom + i;
      this.answerStart = this.thinkEnd + 8;
      this.state = 'answer';
    }
    while (this.answerStart < this.raw.length && /\s/.test(this.raw[this.answerStart]!)) this.answerStart++;
  }

  get reasoningChars(): number {
    if (this.state === 'think') return this.raw.length - this.thinkStart;
    return this.thinkEnd >= 0 ? this.thinkEnd - this.thinkStart : 0;
  }

  get contentChars(): number {
    return this.state === 'answer' ? this.raw.length - this.answerStart : 0;
  }
}

class StreamAssembler {
  sawChoice = false;
  private readonly content = new ThinkCounter();
  private reasoning = '';
  private finishReason?: string;
  private usage?: WireUsage;
  private metrics?: ServerCallMetrics;
  private readonly calls = new Map<number, { id?: string; name: string; args: string | Record<string, unknown> }>();
  private toolCallChars = 0;

  add(chunk: StreamChunk): void {
    if (chunk.usage) this.usage = chunk.usage;
    this.metrics = mergeServerMetrics(this.metrics, parseServerMetrics(chunk));
    const choice = chunk.choices?.[0];
    if (!choice) return;
    this.sawChoice = true;
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    const d = choice.delta;
    if (!d) return;
    if (typeof d.content === 'string') this.content.push(d.content);
    const r = d.reasoning_content ?? d.reasoning;
    if (typeof r === 'string') this.reasoning += r;
    for (const [k, tc] of (d.tool_calls ?? []).entries()) {
      const index = typeof tc.index === 'number' ? tc.index : k;
      const call = this.calls.get(index) ?? { name: '', args: '' };
      if (tc.id) call.id = tc.id;
      const fn = tc.function;
      if (fn?.name) {
        call.name += fn.name;
        this.toolCallChars += fn.name.length;
      }
      if (fn?.arguments !== undefined && fn.arguments !== null) {
        if (typeof fn.arguments === 'string') {
          call.args = typeof call.args === 'string' ? call.args + fn.arguments : fn.arguments;
          this.toolCallChars += fn.arguments.length;
        } else {
          call.args = fn.arguments;
          this.toolCallChars += JSON.stringify(fn.arguments).length;
        }
      }
      this.calls.set(index, call);
    }
  }

  counts(): StreamCounts {
    return { reasoningChars: this.reasoning.length + this.content.reasoningChars, contentChars: this.content.contentChars, toolCallChars: this.toolCallChars };
  }

  answer(): WireAnswer {
    const message: WireMessage = { role: 'assistant', content: this.content.raw || null };
    if (this.reasoning) message.reasoning = this.reasoning;
    if (this.calls.size) {
      message.tool_calls = [...this.calls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, c]) => {
          const call: WireToolCall = { type: 'function', function: { name: c.name, arguments: c.args } };
          if (c.id) call.id = c.id;
          return call;
        });
    }
    const out: WireAnswer = { message };
    if (this.finishReason) out.finishReason = this.finishReason;
    if (this.usage) out.usage = this.usage;
    if (this.metrics) out.metrics = this.metrics;
    return out;
  }
}

const PROGRESS_INTERVAL_MS = 250;

/**
 * The limits of one request attempt (#144): total, first token, idle and
 * reasoning budget. The first to fire aborts the request and is reported with
 * what had arrived by then, so the error says which part was slow.
 */
export class RequestWatch {
  fired?: TimeoutDetails['limit'];
  private readonly startedAt = Date.now();
  private firstTokenAt?: number;
  private firedAt?: number;
  private counts: StreamCounts = { reasoningChars: 0, contentChars: 0, toolCallChars: 0 };
  private totalTimer?: ReturnType<typeof setTimeout>;
  private firstTimer?: ReturnType<typeof setTimeout>;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private phase?: InferenceProgress['phase'];
  private lastEmit = 0;

  constructor(
    private readonly limits: RequestLimits,
    private streamed: boolean,
    private readonly abort: () => void,
    private readonly onProgress?: (p: InferenceProgress) => void,
  ) {
    this.totalTimer = setTimeout(() => this.fire('total'), limits.totalMs);
    if (limits.firstTokenMs) this.firstTimer = setTimeout(() => this.fire('first_token'), limits.firstTokenMs);
    this.emit(true);
  }

  /** Time to the first streamed token, once one arrived (#174). */
  firstTokenSince(startedAt: number): number | undefined {
    return this.firstTokenAt === undefined ? undefined : this.firstTokenAt - startedAt;
  }

  /** Response headers arrived. A plain JSON answer is complete once its body is read: no first-token or idle limit. */
  headers(streamed: boolean): void {
    this.streamed = streamed;
    if (!streamed) this.clearFirst();
  }

  /** A streamed delta arrived. */
  update(counts: StreamCounts): void {
    if (this.fired) return;
    this.counts = counts;
    const now = Date.now();
    if (this.firstTokenAt === undefined) {
      this.firstTokenAt = now;
      this.clearFirst();
    }
    if (this.limits.idleMs) {
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.fire('idle'), this.limits.idleMs);
    }
    const budget = this.limits.reasoningChars;
    if (budget && counts.reasoningChars >= budget && counts.contentChars === 0 && counts.toolCallChars === 0) {
      this.fire('reasoning_budget');
      return;
    }
    this.emit(false);
  }

  /** The answer is complete: a final progress report. */
  finish(): void {
    this.stop();
    if (this.streamed && !this.fired) this.emit(true, true);
  }

  stop(): void {
    if (this.totalTimer) clearTimeout(this.totalTimer);
    this.clearFirst();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.totalTimer = this.idleTimer = undefined;
  }

  private clearFirst(): void {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    this.firstTimer = undefined;
  }

  private fire(limit: TimeoutDetails['limit']): void {
    if (this.fired) return;
    this.fired = limit;
    this.firedAt = Date.now();
    this.stop();
    if (this.streamed) this.emit(true, true);
    this.abort();
  }

  private progress(): InferenceProgress {
    const c = this.counts;
    const phase: InferenceProgress['phase'] = c.contentChars > 0 || c.toolCallChars > 0 ? 'answering' : c.reasoningChars > 0 ? 'reasoning' : 'waiting';
    const p: InferenceProgress = { phase, elapsedMs: Date.now() - this.startedAt, ...c };
    if (this.firstTokenAt !== undefined) p.firstTokenMs = this.firstTokenAt - this.startedAt;
    return p;
  }

  /** Reports progress: on a phase change, at most every 250 ms otherwise, or when forced. A failing callback is ignored. */
  private emit(force: boolean, final = false): void {
    if (!this.onProgress) return;
    const p = this.progress();
    const now = Date.now();
    if (!force && !final && p.phase === this.phase && now - this.lastEmit < PROGRESS_INTERVAL_MS) return;
    this.phase = p.phase;
    this.lastEmit = now;
    try {
      this.onProgress(p);
    } catch {
      /* progress is informational only */
    }
  }

  /** The error for the limit that fired, with its details. */
  error(): AgentError {
    const limit = this.fired ?? 'total';
    const elapsedMs = (this.firedAt ?? Date.now()) - this.startedAt;
    const c = this.counts;
    const limitMs = limit === 'first_token' ? (this.limits.firstTokenMs ?? 0) : limit === 'idle' ? (this.limits.idleMs ?? 0) : limit === 'reasoning_budget' ? 0 : this.limits.totalMs;
    const timeout: TimeoutDetails = { limit, limitMs, elapsedMs, streamed: this.streamed, ...c };
    if (this.firstTokenAt !== undefined) timeout.firstTokenMs = this.firstTokenAt - this.startedAt;
    const received = (and: boolean) =>
      c.toolCallChars
        ? `${num(c.reasoningChars)} characters of reasoning, ${num(c.contentChars)} of answer and ${num(c.toolCallChars)} of tool calls`
        : `${num(c.reasoningChars)} characters of reasoning${and ? ' and' : ','} ${num(c.contentChars)} of answer`;
    let message: string;
    switch (limit) {
      case 'first_token':
        message = this.streamed
          ? `No answer from the model within ${secs(limitMs)} s: nothing was received (the model may still be loading, or reading a long prompt). Model request timed out.`
          : `No response from the model within ${secs(limitMs)} s; progress is unknown because the answer was not streamed (the model may still be loading, or reading a long prompt). Model request timed out.`;
        break;
      case 'idle':
        message = `The model stopped sending for ${secs(limitMs)} s after ${received(true)}. Model request timed out.`;
        break;
      case 'reasoning_budget':
        message = `The model reasoned for ${num(c.reasoningChars)} characters without starting an answer; the request was stopped (reasoning budget).`;
        break;
      default:
        message = !this.streamed
          ? `Model request timed out after ${secs(limitMs)} s (progress unknown: the answer was not streamed).`
          : this.firstTokenAt === undefined
            ? `Model request timed out after ${secs(limitMs)} s (nothing was received).`
            : `Model request timed out after ${secs(limitMs)} s (received ${received(false)}).`;
    }
    return new AgentError('MODEL_ERROR', message, true, { reason: limit === 'reasoning_budget' ? 'reasoning_budget' : 'timeout', timeout });
  }
}

const num = (n: number) => n.toLocaleString('en-US');
const secs = (ms: number) => {
  const s = ms / 1000;
  return Number.isInteger(s) ? String(s) : s < 10 ? s.toFixed(1).replace(/\.0$/, '') : String(Math.round(s));
};

/** A cancelled request: never retried, never resent. */
export const cancelled = () => new AgentError('MODEL_ERROR', 'Model request cancelled.', false, { cancelled: true, reason: 'cancelled' });

/** The error message inside a provider error body, if any. Callers scrub it before showing it. */
export function providerMessage(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof j.error === 'string') return j.error;
    if (j.error?.message) return j.error.message;
  } catch {
    /* not JSON */
  }
  return text;
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
export const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Waits before a retry; a cancel during the wait ends it at once (nothing is sent after a cancel). */
export function backoff(attempt: number, override?: number, signal?: AbortSignal): Promise<void> {
  const ms = Math.min(override ?? 500 * 2 ** attempt, 10_000);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelled());
    const onAbort = () => {
      clearTimeout(t);
      reject(cancelled());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
