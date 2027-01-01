/**
 * Ollama's native chat API, `POST /api/chat` (#174 PERF-02, PERF-16, PERF-25).
 *
 * Only the native API returns the server's own timings (`total_duration`,
 * `load_duration`, `prompt_eval_*`, `eval_*`), takes `options.num_ctx`, takes
 * `keep_alive`, and takes `think` per request (docs/PERFORMANCE-RESEARCH.md
 * §2.1–2.2, [O1] [O4] [O6]). Ollama's OpenAI-compatible `/v1` has none of them.
 *
 * - Streaming answers arrive as NDJSON lines; the last one (`done: true`)
 *   carries the timings. A plain answer (`stream: false`) is one object.
 * - `think`: Off → `false`, On → `true` for Qwen3 (a model known to think;
 *   other models keep their default, because `think: true` is an error for a
 *   model without the thinking capability). Ollama documents that a model
 *   that cannot disable thinking uses its lowest level for `false` [O4]; when
 *   reasoning comes back anyway the request is reported as reasoning 'on'
 *   (`onReasoningApplied`) and `transport.thinkNotDisabled` is set. Level
 *   strings ("low", "medium", "high", "max") are not sent: the PERF-03
 *   contract is on/off, and a level must match the model's `/api/show` list.
 * - `options.num_ctx` is always sent (the profile's context window, PERF-25),
 *   because Ollama's documented defaults disagree (2048, 4096 or VRAM-based).
 *   Before sending, the estimated prompt must fit `num_ctx` minus the output
 *   reserve: page data is compressed (contextFit.ts), or the request fails
 *   with advice. Nothing is cut silently.
 * - `keep_alive` is the profile's value on every request (PERF-16).
 * - When the server does not speak `/api/chat` (404 that is not a missing
 *   model, 405, 501, an "unknown endpoint" error, an HTML page, a content type
 *   that is neither NDJSON nor JSON, or JSON that is not an Ollama answer), the
 *   request goes to the OpenAI-compatible endpoint instead, for the rest of
 *   the worker's life, and diagnostics say so.
 * - When `/api/chat` did answer but the answer was cut (a stream that ends
 *   before its first or final line, a JSON body cut in the middle or empty, an
 *   answer without `done`), that is a provider error with the same retry
 *   policy as the `/v1` client (a broken stream is retried; invalid JSON is
 *   reported, not resent). It is never resent to `/v1` and never disables
 *   native, so `num_ctx` and `keep_alive` are not dropped silently.
 * - A Pause (the request's abort signal) is watched from the first await: an
 *   abort before or during the request ends it with the `/v1` client's
 *   cancelled error, and nothing is sent or resent after it.
 *
 * Security is the OpenAI-compatible client's: same origin as the configured
 * base URL, the credential rules of `credentialFor`, no redirect followed,
 * the same limits (total, first token, idle, reasoning budget). Tool
 * arguments arrive as objects and are validated downstream like any other;
 * `thinking` is never parsed for tool calls. Only numbers and enums reach
 * diagnostics.
 */
import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { checkEndpoint, credentialFor, isRedirect, scrubSecrets, type BoundCredential } from '../../security/credentials';
import type { ChatMessage, CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig, RequestLimits, ServerCallMetrics, TransportInfo } from '../types';
import { fitToContext } from '../context/contextFit';
import { detectLocalProvider, ollamaOriginAdvice } from './localProviders';
import { estimateCallMetrics, parseOllamaNative } from './callMetrics';
import { nativeFallbackFor, recordNativeFallback } from './nativeFallbacks';
import { supportsNoThinkSwitch } from './modelOutput';
import {
  OpenAICompatibleProvider,
  RETRY_STATUSES,
  RequestWatch,
  ThinkCounter,
  backoff,
  cancelled,
  errMsg,
  fromWire,
  providerMessage,
  truncate,
  untilAborted,
  type FetchFn,
  type WireMessage,
  type WireToolCall,
} from './OpenAICompatibleProvider';

const log = createLogger('provider');

/** What the native transport sends per request from the performance profile (PERF-16, PERF-25). */
export interface NativeRuntime {
  numCtx: number;
  keepAliveMinutes: number;
}

/** Balanced (spec §16): used when no profile getter is given. */
export const BALANCED_RUNTIME: NativeRuntime = { numCtx: 8192, keepAliveMinutes: 10 };

/** Tokens reserved for the answer when the request sets no maxTokens (a decision, a plan or a short answer). */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 1024;

/** The value of `keep_alive`: "10m", or 0 (unload after the answer). */
export const keepAliveValue = (minutes: number): string | number => (minutes > 0 ? `${minutes}m` : 0);

/** The native `/api/chat` URL for a configured base URL (`http://localhost:11434/v1` → `http://localhost:11434/api/chat`). */
export function nativeChatUrl(baseUrl: string): string {
  return `${new URL(baseUrl).origin}/api/chat`;
}

/**
 * The `think` field for a request (PERF-03 contract → Ollama's documented values):
 * off → false; on, asked by the profile, for a model known to think (Qwen3) → true;
 * anything else → undefined (the field is left out: the model's default).
 */
export function nativeThink(model: string, req: Pick<CompletionRequest, 'reasoning' | 'reasoningControl'>): boolean | undefined {
  if (req.reasoning === 'off') return false;
  if (req.reasoningControl?.think === 'on' && supportsNoThinkSwitch(model)) return true;
  return undefined;
}

// Origins whose `/api/chat` was found unavailable live in nativeFallbacks.ts (read by the probe too).
export { nativeFallbackFor, resetNativeFallbacks } from './nativeFallbacks';

class NativeUnavailable extends Error {
  constructor(readonly reason: NonNullable<TransportInfo['fallback']>) {
    super(`native /api/chat unavailable (${reason})`);
  }
}

interface NativeToolCall {
  id?: string;
  function?: { name?: string; arguments?: Record<string, unknown> | string; index?: number };
}

interface NativeChunk {
  message?: { role?: string; content?: string; thinking?: string; tool_calls?: NativeToolCall[] };
  done?: boolean;
  done_reason?: string;
  error?: string | { message?: string };
}

function argsObject(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** One message in Ollama's native shape: text content, base64 images, tool calls with object arguments, tool results by name. */
function toNative(m: ChatMessage, toolNames: ReadonlyMap<string, string>): Record<string, unknown> {
  let content = '';
  const images: string[] = [];
  if (typeof m.content === 'string') content = m.content;
  else if (m.content) {
    content = m.content.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
    for (const p of m.content) {
      if (p.type !== 'image_url') continue;
      const data = /^data:image\/[a-z0-9.+-]+;base64,(.+)$/i.exec(p.image_url.url)?.[1];
      if (data) images.push(data);
    }
  }
  const out: Record<string, unknown> = { role: m.role, content };
  if (images.length) out.images = images;
  if (m.toolCalls?.length) out.tool_calls = m.toolCalls.map((c) => ({ function: { name: c.name, arguments: argsObject(c.arguments) } }));
  if (m.role === 'tool' && m.toolCallId) {
    const name = toolNames.get(m.toolCallId);
    if (name) out.tool_name = name;
  }
  return out;
}

/** One answer, assembled from a JSON body or an NDJSON stream. */
interface NativeAnswer {
  message: WireMessage;
  doneReason?: string;
  metrics?: ServerCallMetrics;
}

function toolCallsOf(calls: NativeToolCall[] | undefined, offset: number): WireToolCall[] {
  return (calls ?? []).flatMap((c, i) => {
    const name = c.function?.name;
    if (!name) return [];
    const call: WireToolCall = { id: c.id || `call_${offset + i}`, type: 'function', function: { name, arguments: c.function?.arguments ?? {} } };
    return [call];
  });
}

/** An Ollama chat object: it carries `done` or a `message`. Anything else (an HTML page, another API) is not native. */
const isNativeObject = (v: unknown): v is NativeChunk => typeof v === 'object' && v !== null && !Array.isArray(v) && ('done' in v || 'message' in v || 'error' in v);

/** An error that says the server has no such endpoint (another server on the port), not a failure of /api/chat itself. */
const UNKNOWN_ENDPOINT = /unknown (?:endpoint|route|path|url)|no (?:such )?(?:route|endpoint|handler)|(?:endpoint|route|path|url) (?:is )?not (?:found|supported|implemented)|404 page not found|cannot post/i;

/** A body that is plainly not Ollama's (an HTML page). */
const looksHtml = (text: string): boolean => /^\s*</.test(text);

/** The error text of a native object, if it carries one. */
const errorText = (c: NativeChunk): string | undefined => (c.error === undefined ? undefined : typeof c.error === 'string' ? c.error : (c.error.message ?? 'unknown error'));

/** The answer was an Ollama one but it was cut or incomplete: a provider error, never a fallback. */
class NativeCut extends Error {}

/**
 * Whether a 200 answer is in a shape `/api/chat` may give: NDJSON or JSON, or no content type at all.
 * HTML, plain text and server-sent events (an OpenAI-style server) are positive evidence of another server.
 */
const nativeContentType = (contentType: string): boolean => !contentType.trim() || /ndjson|jsonl|json/i.test(contentType);

async function readNativeJson(res: Response, signal: AbortSignal, scrub: (s: string) => string): Promise<NativeAnswer> {
  const text = await untilAborted(res.text(), signal);
  if (looksHtml(text)) throw new NativeUnavailable('not_native');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // The server sent JSON (or said it would) and it does not parse: the answer was cut (as /v1 reports it).
    throw new AgentError('MODEL_ERROR', text.trim() ? 'Model provider returned invalid JSON (the answer was cut off).' : 'Model provider returned an empty answer.', true, { reason: 'invalid_json' });
  }
  if (!isNativeObject(json)) throw new NativeUnavailable('not_native');
  const err = errorText(json);
  if (err !== undefined) {
    if (UNKNOWN_ENDPOINT.test(err)) throw new NativeUnavailable('not_native');
    throw new AgentError('MODEL_ERROR', `The model provider reported an error while answering: ${truncate(scrub(err), 300)}`, true, { reason: 'stream_error' });
  }
  if (json.done !== true) throw new AgentError('MODEL_ERROR', 'The model provider returned an incomplete answer (no final "done").', true, { reason: 'invalid_output' });
  return answerOf(json.message, json, toolCallsOf(json.message?.tool_calls, 0));
}

function answerOf(msg: NativeChunk['message'] | undefined, final: NativeChunk, calls: WireToolCall[], content?: string, thinking?: string): NativeAnswer {
  const c = content ?? msg?.content ?? '';
  const t = thinking ?? msg?.thinking ?? '';
  const message: WireMessage = { role: 'assistant', content: c || null };
  if (t) message.reasoning = t;
  if (calls.length) message.tool_calls = calls;
  const out: NativeAnswer = { message };
  if (final.done_reason) out.doneReason = final.done_reason;
  const metrics = parseOllamaNative(final);
  if (metrics) out.metrics = metrics;
  return out;
}

/** Reads an NDJSON stream: progress and limits are fed as lines arrive; the `done` line carries the timings. */
async function readNativeStream(res: Response, watch: RequestWatch, signal: AbortSignal, scrub: (s: string) => string): Promise<NativeAnswer> {
  const reader = res.body!.getReader();
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', onAbort, { once: true });
  const decoder = new TextDecoder();
  const content = new ThinkCounter();
  let thinking = '';
  const calls: WireToolCall[] = [];
  let toolCallChars = 0;
  let final: NativeChunk | undefined;
  let sawNative = false;
  let buffer = '';
  const handle = (line: string) => {
    const t = line.trim();
    if (!t) return;
    let chunk: unknown;
    try {
      chunk = JSON.parse(t);
    } catch {
      if (!sawNative) {
        // A JSON line cut off (the stream ended inside it): native spoke. Anything else (HTML, text): another server.
        if (t.startsWith('{')) throw new NativeCut('the stream ended inside its first line');
        throw new NativeUnavailable('not_native');
      }
      return;
    }
    if (!isNativeObject(chunk)) {
      if (!sawNative) throw new NativeUnavailable('not_native');
      return;
    }
    const err = errorText(chunk);
    if (err !== undefined && !sawNative && UNKNOWN_ENDPOINT.test(err)) throw new NativeUnavailable('not_native');
    sawNative = true;
    if (err !== undefined) {
      throw new AgentError('MODEL_ERROR', `The model provider reported an error while answering: ${truncate(scrub(err), 300)}`, true, { reason: 'stream_error' });
    }
    const m = chunk.message;
    if (typeof m?.content === 'string' && m.content) content.push(m.content);
    if (typeof m?.thinking === 'string') thinking += m.thinking;
    const more = toolCallsOf(m?.tool_calls, calls.length);
    for (const c of more) toolCallChars += (c.function?.name?.length ?? 0) + JSON.stringify(c.function?.arguments ?? {}).length;
    calls.push(...more);
    if (chunk.done === true) final = chunk;
    if (m?.content || m?.thinking || more.length) watch.update({ reasoningChars: thinking.length + content.reasoningChars, contentChars: content.contentChars, toolCallChars });
  };
  try {
    while (!final) {
      const { value, done } = await reader.read();
      if (signal.aborted) break;
      if (done) {
        buffer += decoder.decode();
        if (buffer) handle(buffer);
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const l of lines) {
        handle(l);
        if (final) break;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (final || signal.aborted) void reader.cancel().catch(() => undefined);
  }
  if (signal.aborted) throw new DOMException('aborted', 'AbortError');
  // The server said NDJSON (Ollama's streaming type) and then closed: a cut answer, retried like a broken /v1 stream.
  if (!sawNative) throw new NativeCut('the stream ended before its first line');
  if (!final) throw new NativeCut('the stream ended before the final line');
  return answerOf(undefined, final, calls, content.raw, thinking);
}

/** Characters of an answer (content, reasoning and tool calls), for the estimate when the server reports no counts. */
const outputChars = (m: WireMessage): number =>
  (typeof m.content === 'string' ? m.content.length : 0) + (typeof m.reasoning === 'string' ? m.reasoning.length : 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0);

export interface OllamaNativeOptions {
  /** The profile's num_ctx and keep_alive, read per request. Default: Balanced. */
  runtime?: () => NativeRuntime | Promise<NativeRuntime>;
  maxRetries?: number;
  extensionOrigin?: string;
  /** The OpenAI-compatible client used when /api/chat is unavailable (default: one for the same config). */
  fallback?: ModelProvider;
}

/** Client for Ollama's native `/api/chat` with fallback to its OpenAI-compatible `/v1`. */
export class OllamaNativeProvider implements ModelProvider {
  private readonly fallback: ModelProvider;
  private readonly origin: string;

  constructor(
    private readonly config: ModelProviderConfig,
    private readonly apiKey: string | BoundCredential | undefined,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
    private readonly opts: OllamaNativeOptions = {},
  ) {
    this.origin = new URL(config.baseUrl).origin;
    // Local servers keep generating after a timeout: a timed-out request is never resent (as createProvider does).
    this.fallback = opts.fallback ?? new OpenAICompatibleProvider(config, apiKey, fetchFn, opts.maxRetries ?? 2, false, opts.extensionOrigin);
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const known = nativeFallbackFor(this.origin);
    if (known) return this.viaFallback(req, known);
    const attempts = { timeouts: 0, retries: 0 };
    const startedAt = Date.now();
    try {
      return await this.completeNative(req, attempts);
    } catch (e) {
      if (e instanceof NativeUnavailable) {
        // Paused while the answer was read: a cancel, never a resend and never a recorded fallback.
        if (req.signal?.aborted) throw cancelled();
        recordNativeFallback(this.origin, e.reason);
        log.warn('Ollama native /api/chat unavailable; using the OpenAI-compatible endpoint', { reason: e.reason });
        return this.viaFallback(req, e.reason, { ...attempts, retries: attempts.retries + 1 }, Date.now() - startedAt);
      }
      if (e instanceof AgentError && (attempts.retries || attempts.timeouts > 1)) (e as { details?: Record<string, unknown> }).details = { ...e.details, attempts: { ...attempts } };
      throw e;
    }
  }

  private async viaFallback(
    req: CompletionRequest,
    fallback: NonNullable<TransportInfo['fallback']>,
    prior?: NonNullable<CompletionResponse['attempts']>,
    priorMs = 0,
  ): Promise<CompletionResponse> {
    const mergeAttempts = (after?: NonNullable<CompletionResponse['attempts']>) => ({
      timeouts: (prior?.timeouts ?? 0) + (after?.timeouts ?? 0),
      retries: (prior?.retries ?? 0) + (after?.retries ?? 0),
    });
    try {
      const res = await this.fallback.complete(req);
      const timing = res.timing;
      return {
        ...res,
        ...(prior && { attempts: mergeAttempts(res.attempts) }),
        ...(timing?.firstTokenMs !== undefined && { timing: { ...timing, firstTokenMs: priorMs + timing.firstTokenMs } }),
        transport: { kind: 'openai_compatible', fallback },
      };
    } catch (err) {
      if (prior && err instanceof AgentError) {
        const after = err.details?.attempts as CompletionResponse['attempts'];
        (err as { details?: Record<string, unknown> }).details = {
          ...err.details,
          attempts: mergeAttempts(after ?? { timeouts: err.details?.timeout ? 1 : 0, retries: 0 }),
        };
      }
      throw err;
    }
  }

  private credential(): BoundCredential | undefined {
    if (!this.apiKey) return undefined;
    if (typeof this.apiKey !== 'string') return this.apiKey;
    const c = checkEndpoint(this.config.baseUrl);
    return 'origin' in c ? { secret: this.apiKey, origin: c.origin } : undefined;
  }

  private async completeNative(req: CompletionRequest, attempts: { timeouts: number; retries: number }): Promise<CompletionResponse> {
    const url = nativeChatUrl(this.config.baseUrl);
    if (req.signal?.aborted) throw cancelled();
    const limits: RequestLimits = req.limits ?? { totalMs: this.config.timeoutMs };
    // The Pause signal is watched from the first await: a runtime getter that is slow (or never settles) cannot hide it.
    const runtime = await this.untilCancelled(Promise.resolve(this.opts.runtime?.() ?? BALANCED_RUNTIME), req.signal);
    if (req.signal?.aborted) throw cancelled();
    const think = nativeThink(this.config.model, { reasoning: req.reasoning ?? (this.config.reasoning === 'off' ? 'off' : 'default'), ...(req.reasoningControl && { reasoningControl: req.reasoningControl }) });
    const tools = req.toolChoice === 'none' ? [] : (req.tools ?? []);

    // PERF-25: the prompt must fit num_ctx minus what the answer (and a budgeted reasoning) needs.
    // A budgeted reasoning (#144) is part of the answer: its characters are reserved too (3.5 characters a token, as compress.ts).
    const reasoningReserve = think !== false && limits.reasoningChars ? Math.ceil(limits.reasoningChars / 3.5) : 0;
    const budgetTokens = runtime.numCtx - (req.maxTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS) - reasoningReserve;
    const fit = fitToContext(req.messages, tools, budgetTokens);
    const transport: TransportInfo = { kind: 'ollama_native', numCtx: runtime.numCtx, keepAliveMinutes: runtime.keepAliveMinutes, ...(think !== undefined && { think }) };
    if (fit.originalChars) transport.contextFit = { estimatedTokens: fit.estimatedTokens, budgetTokens, originalChars: fit.originalChars, keptChars: fit.keptChars };
    if (!fit.fits) {
      throw new AgentError(
        'MODEL_ERROR',
        `The request needs about ${fit.fittedTokens.toLocaleString('en')} prompt tokens${fit.originalChars ? ' even after compressing the page' : ''}, but the model's context window is ${runtime.numCtx.toLocaleString('en')} tokens with ${(runtime.numCtx - budgetTokens).toLocaleString('en')} kept for the answer. It was not sent, so nothing was cut silently. Raise "Context window" in Settings → Performance, or ask about a smaller part of the page.`,
        false,
        { reason: 'context_overflow', contextFit: { estimatedTokens: fit.estimatedTokens, fittedTokens: fit.fittedTokens, budgetTokens, numCtx: runtime.numCtx } },
      );
    }

    const toolNames = new Map<string, string>();
    for (const m of fit.messages) for (const c of m.toolCalls ?? []) toolNames.set(c.id, c.name);
    const wantStream = !!req.onProgress && this.config.stream !== false;
    const options: Record<string, number> = { num_ctx: runtime.numCtx, temperature: req.temperature ?? 0 };
    if (req.maxTokens) options.num_predict = req.maxTokens;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: fit.messages.map((m) => toNative(m, toolNames)),
      stream: wantStream,
      keep_alive: keepAliveValue(runtime.keepAliveMinutes),
      options,
    };
    if (think !== undefined) body.think = think;
    if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));

    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const cred = this.credential();
    const decision = credentialFor(cred, url);
    if (decision.send) headers.authorization = `Bearer ${decision.secret}`;
    else if (decision.reason) throw new AgentError('PROVIDER_NOT_CONFIGURED', `The API key was not sent. ${decision.reason}`, false);
    const scrub = (text: string) => scrubSecrets(text, [cred?.secret]);
    const payload = JSON.stringify(body);
    const offeredTools = tools.map((t) => t.name);
    const maxRetries = this.opts.maxRetries ?? 2;

    const firstSendAt = Date.now();
    for (let attempt = 0; ; attempt++) {
      // Re-checked before every send (first attempt and each retry): nothing is sent after a Pause.
      if (req.signal?.aborted) throw cancelled();
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      req.signal?.addEventListener('abort', onAbort);
      const watch = new RequestWatch(limits, wantStream, () => ctrl.abort(), wantStream ? req.onProgress : undefined);
      // Never resent after a timeout (a local server keeps generating); the reasoning budget is reported as it is.
      const limitFired = (): never => {
        attempts.timeouts++;
        throw watch.error();
      };
      try {
        let res: Response;
        try {
          res = await this.fetchFn(url, { method: 'POST', headers, body: payload, signal: ctrl.signal, redirect: 'manual' });
        } catch (err) {
          watch.stop();
          if (req.signal?.aborted) throw cancelled();
          if (watch.fired) limitFired();
          if (attempt < maxRetries) {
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
            limitFired();
          }
          const message = providerMessage(text);
          // A 404 that names the model is a missing model, not a missing endpoint: reported, never a fallback.
          if (res.status === 404 && !/model\b[\s\S]*not found/i.test(message)) throw new NativeUnavailable('http_404');
          if (res.status === 405) throw new NativeUnavailable('http_405');
          // Another server on the port: "not implemented", or a 400 that names an unknown endpoint.
          if (res.status === 501 || (res.status === 400 && UNKNOWN_ENDPOINT.test(message))) throw new NativeUnavailable('not_native');
          if (RETRY_STATUSES.has(res.status) && attempt < maxRetries) {
            const retryAfter = Number(res.headers.get('retry-after'));
            attempts.retries++;
            await backoff(attempt, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined, req.signal);
            continue;
          }
          throw new AgentError('MODEL_ERROR', `Model provider returned HTTP ${res.status}.${this.statusHint(res.status)} ${truncate(scrub(message), 300)}`.trim(), RETRY_STATUSES.has(res.status), { status: res.status, reason: 'http' });
        }
        const contentType = res.headers.get('content-type') ?? '';
        if (!nativeContentType(contentType)) {
          watch.stop();
          throw new NativeUnavailable('not_native');
        }
        const isStream = wantStream && !!res.body && /ndjson|jsonl/i.test(contentType);
        watch.headers(isStream);
        let answer: NativeAnswer;
        try {
          answer = isStream ? await readNativeStream(res, watch, ctrl.signal, scrub) : await readNativeJson(res, ctrl.signal, scrub);
        } catch (err) {
          watch.stop();
          if (req.signal?.aborted) throw cancelled();
          if (err instanceof NativeUnavailable) throw err;
          if (watch.fired) limitFired();
          if (err instanceof AgentError) throw err;
          if (isStream && attempt < maxRetries) {
            log.warn('model stream broke off, retrying', { attempt });
            attempts.retries++;
            await backoff(attempt, undefined, req.signal);
            continue;
          }
          throw new AgentError('MODEL_ERROR', `The connection to the model provider broke off: ${scrub(errMsg(err))}`, true, { reason: 'offline' });
        }
        watch.finish();
        if (req.signal?.aborted) throw cancelled();
        if (watch.fired) limitFired();

        const parsed = fromWire(answer.message, offeredTools);
        const dr = answer.doneReason;
        const out: CompletionResponse = {
          message: parsed.message,
          finishReason: dr === 'length' ? 'length' : dr === 'stop' || dr === undefined ? (parsed.message.toolCalls?.length ? 'tool_calls' : 'stop') : 'unknown',
        };
        if (parsed.recovered) {
          out.recoveredToolCalls = true;
          log.info('tool call recovered from the answer text', { tools: parsed.message.toolCalls?.map((c) => c.name) });
        }
        if (parsed.cutOffInReasoning) out.reasoningCutOff = true;
        // Server-reported figures (no `estimated` flag), else an estimate from lengths (flagged `estimated`).
        const metrics = answer.metrics ?? estimateCallMetrics(JSON.stringify(body.messages).length + (body.tools ? JSON.stringify(body.tools).length : 0), outputChars(answer.message));
        out.serverMetrics = metrics;
        if (!metrics.estimated) out.usage = { inputTokens: metrics.promptTokens, outputTokens: metrics.outputTokens };
        const firstTokenMs = watch.firstTokenSince(firstSendAt);
        out.timing = { streamed: isStream, ...(isStream && firstTokenMs !== undefined && { firstTokenMs }) };
        if (attempts.timeouts || attempts.retries) out.attempts = { ...attempts };
        // think:false on a model that cannot disable thinking runs at its lowest level [O4]: report what happened.
        if (think === false && parsed.message.reasoning?.trim()) {
          transport.thinkNotDisabled = true;
          req.onReasoningApplied?.({ think: 'on' });
        }
        out.transport = transport;
        return out;
      } finally {
        watch.stop();
        req.signal?.removeEventListener('abort', onAbort);
      }
    }
  }

  /** Resolves with `p`, or rejects with the cancelled error as soon as the signal aborts. */
  private untilCancelled<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return p;
    return untilAborted(p, signal).catch((e: unknown) => {
      if (signal.aborted) throw cancelled();
      throw e;
    });
  }

  private statusHint(status: number): string {
    if (status === 403) return ` ${ollamaOriginAdvice(this.opts.extensionOrigin)}`;
    if (status === 401) return ' The local server refused the request; check its access settings.';
    if (status === 404) return ` Check the base URL and that the model is installed (\`ollama pull ${this.config.model}\`).`;
    return '';
  }
}

/** Whether a base URL selects the native transport: an Ollama detected by its port on this machine. */
export const usesOllamaNative = (baseUrl: string): boolean => detectLocalProvider(baseUrl)?.kind === 'ollama';
