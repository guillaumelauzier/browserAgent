import { AgentError } from '../../shared/types/results';
import { createLogger } from '../../shared/logging/logger';
import { checkEndpoint, credentialFor, isRedirect, scrubSecrets, type BoundCredential } from '../../security/credentials';
import type { ChatMessage, CompletionRequest, CompletionResponse, ModelProvider, ModelProviderConfig, ToolCall } from '../types';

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
}

function toWire(m: ChatMessage): Record<string, unknown> {
  const out: Record<string, unknown> = { role: m.role, content: m.content };
  if (m.toolCallId) out.tool_call_id = m.toolCallId;
  if (m.toolCalls?.length) {
    out.tool_calls = m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }));
  }
  return out;
}

function fromWire(m: WireMessage | undefined): ChatMessage {
  const toolCalls: ToolCall[] = (m?.tool_calls ?? [])
    .filter((c) => c.function?.name)
    .map((c, i) => ({
      id: c.id ?? `call_${i}`,
      name: c.function!.name!,
      // Some servers return parsed objects instead of JSON strings.
      arguments: typeof c.function!.arguments === 'string' ? c.function!.arguments : JSON.stringify(c.function!.arguments ?? {}),
    }));
  const msg: ChatMessage = { role: 'assistant', content: m?.content ?? null };
  if (toolCalls.length) msg.toolCalls = toolCalls;
  return msg;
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
  ) {}

  private credential(): BoundCredential | undefined {
    if (!this.apiKey) return undefined;
    if (typeof this.apiKey !== 'string') return this.apiKey;
    const c = checkEndpoint(this.config.baseUrl);
    return 'origin' in c ? { secret: this.apiKey, origin: c.origin } : undefined;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const url = `${this.config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: req.messages.map(toWire),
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
        if (req.signal?.aborted) throw new AgentError('MODEL_ERROR', 'Model request cancelled.', false, { cancelled: true, reason: 'cancelled' });
        const timedOut = ctrl.signal.aborted;
        if (attempt < this.maxRetries && (!timedOut || this.retryTimeouts)) {
          log.warn('model request failed, retrying', { attempt, timedOut });
          await backoff(attempt);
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
          await backoff(attempt, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
          continue;
        }
        const hint = res.status === 401 || res.status === 403 ? ' Check the API key.' : res.status === 404 ? ' Check the base URL and model name.' : '';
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
      const out: CompletionResponse = {
        message: fromWire(choice.message),
        finishReason: fr === 'stop' || fr === 'tool_calls' || fr === 'length' || fr === 'content_filter' ? fr : 'unknown',
      };
      if (json.usage) out.usage = { inputTokens: json.usage.prompt_tokens ?? 0, outputTokens: json.usage.completion_tokens ?? 0 };
      return out;
    }
  }
}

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

function backoff(attempt: number, override?: number): Promise<void> {
  const ms = Math.min(override ?? 500 * 2 ** attempt, 10_000);
  return new Promise((r) => setTimeout(r, ms));
}
