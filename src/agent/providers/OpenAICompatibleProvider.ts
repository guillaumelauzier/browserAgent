import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { checkEndpoint, credentialFor, isRedirect, scrubSecrets, type BoundCredential } from '../../security/credentials';
import type { ChatMessage, CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig, ToolCall } from '../types';
import { detectLocalProvider, ollamaOriginAdvice } from './localProviders';
import { NO_THINK, normalizeArguments, recoverToolCalls, splitReasoning, supportsNoThinkSwitch } from './modelOutput';

const log = createLogger('provider');

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

interface WireToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string | Record<string, unknown> };
}

interface WireMessage {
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
function fromWire(m: WireMessage | undefined, offeredTools: readonly string[]): { message: ChatMessage; recovered: boolean; cutOffInReasoning: boolean } {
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

/** Appends Qwen3's /no_think switch to the last user message (text only). */
function withNoThink(messages: ChatMessage[]): ChatMessage[] {
  const i = messages.map((m) => m.role).lastIndexOf('user');
  if (i < 0) return messages;
  const m = messages[i]!;
  const content = typeof m.content === 'string' ? `${m.content}\n\n${NO_THINK}` : [...(m.content ?? []), { type: 'text' as const, text: NO_THINK }];
  return messages.map((x, k) => (k === i ? { ...m, content } : x));
}

const RETRY_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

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
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    if (req.signal?.aborted) throw cancelled();
    const noThink = this.config.reasoning === 'off' && supportsNoThinkSwitch(this.config.model);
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
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const cred = this.credential();
    const decision = credentialFor(cred, url);
    if (decision.send) headers.authorization = `Bearer ${decision.secret}`;
    else if (decision.reason) throw new AgentError('PROVIDER_NOT_CONFIGURED', `The API key was not sent. ${decision.reason}`, false);
    const scrub = (text: string) => scrubSecrets(text, [cred?.secret]);

    for (let attempt = 0; ; attempt++) {
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      req.signal?.addEventListener('abort', onAbort);
      const timer = setTimeout(() => ctrl.abort(), this.config.timeoutMs);
      let res: Response;
      try {
        res = await this.fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal, redirect: 'manual' });
      } catch (err) {
        if (req.signal?.aborted) throw cancelled();
        const timedOut = ctrl.signal.aborted;
        if (attempt < this.maxRetries && (!timedOut || this.retryTimeouts)) {
          log.warn('model request failed, retrying', { attempt, timedOut });
          await backoff(attempt, undefined, req.signal);
          continue;
        }
        throw new AgentError('MODEL_ERROR', timedOut ? `Model request timed out after ${this.config.timeoutMs} ms.` : `Cannot reach the model provider: ${scrub(errMsg(err))}`, true, { reason: timedOut ? 'timeout' : 'offline' });
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }

      if (isRedirect(res)) {
        throw new AgentError('MODEL_ERROR', 'The model provider redirected the request elsewhere; it was not followed and the API key was not sent there. Check the base URL.', false, { redirect: true });
      }
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (RETRY_STATUSES.has(res.status) && attempt < this.maxRetries) {
          const retryAfter = Number(res.headers.get('retry-after'));
          await backoff(attempt, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined, req.signal);
          continue;
        }
        const hint = this.statusHint(res.status);
        throw new AgentError('MODEL_ERROR', `Model provider returned HTTP ${res.status}.${hint} ${truncate(scrub(providerMessage(text)), 300)}`.trim(), RETRY_STATUSES.has(res.status), { status: res.status, reason: 'http' });
      }

      let json: { choices?: { message?: WireMessage; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
      try {
        json = (await res.json()) as typeof json;
      } catch {
        throw new AgentError('MODEL_ERROR', 'Model provider returned invalid JSON.', true, { reason: 'invalid_json' });
      }
      const choice = json.choices?.[0];
      if (!choice) throw new AgentError('MODEL_ERROR', 'Model provider returned no choices.', true, { reason: 'no_choices' });
      const fr = choice.finish_reason;
      const parsed = fromWire(choice.message, (req.tools ?? []).map((t) => t.name));
      const out: CompletionResponse = {
        message: parsed.message,
        finishReason: fr === 'stop' || fr === 'tool_calls' || fr === 'length' || fr === 'content_filter' ? fr : 'unknown',
      };
      if (parsed.recovered) {
        out.recoveredToolCalls = true;
        log.info('tool call recovered from the answer text', { tools: parsed.message.toolCalls?.map((c) => c.name) });
      }
      if (parsed.cutOffInReasoning) out.reasoningCutOff = true;
      if (json.usage) out.usage = { inputTokens: json.usage.prompt_tokens ?? 0, outputTokens: json.usage.completion_tokens ?? 0 };
      return out;
    }
  }
}

/** A cancelled request: never retried, never resent. */
const cancelled = () => new AgentError('MODEL_ERROR', 'Model request cancelled.', false, { cancelled: true, reason: 'cancelled' });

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

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Waits before a retry; a cancel during the wait ends it at once (nothing is sent after a cancel). */
function backoff(attempt: number, override?: number, signal?: AbortSignal): Promise<void> {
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
