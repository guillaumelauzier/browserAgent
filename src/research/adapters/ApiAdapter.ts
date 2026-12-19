import { providerMessage, type FetchFn } from '../../agent/providers/OpenAICompatibleProvider';
import { checkEndpoint, credentialFor, isRedirect, scrubSecrets, type BoundCredential } from '../../security/credentials';
import { isProviderContextOverflow, measureContext } from '../limits';
import { hasConsent } from '../SessionRegistry';
import type { DispatchOutcome, DispatchRequest, ProviderReply, ResearchPlatformAdapter, ResearchSession, SessionCheck, UncertainCause } from '../types';

export interface ApiAdapterOptions {
  fetchFn?: FetchFn;
  /** The session's key with its origin. A bare string is bound to the session's API base URL. */
  getKey: (sessionId: string) => Promise<BoundCredential | string | undefined>;
  /** Retries for 429/503 only (the server says it did not process the request). */
  rateLimitRetries?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

interface WireChoice {
  message?: { content?: unknown };
  finish_reason?: string | null;
}
interface WireBody {
  choices?: WireChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  citations?: unknown;
  search_results?: unknown;
}

const MAX_CITATIONS = 100;
const MAX_RETRY_AFTER_MS = 30_000;

const defaultSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Text of a chat message: a string, or the text parts of a content array. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('');
  }
  return '';
}

/** Source links returned by search-grounded APIs (e.g. Perplexity). Kept as data; never opened automatically. */
export function extractCitations(body: WireBody): string[] {
  const raw: unknown[] = [];
  if (Array.isArray(body.citations)) raw.push(...body.citations);
  if (Array.isArray(body.search_results)) raw.push(...body.search_results.map((r) => (r && typeof r === 'object' ? (r as { url?: unknown }).url : undefined)));
  const out = new Set<string>();
  for (const c of raw) {
    if (typeof c !== 'string' || c.length > 2048) continue;
    try {
      const u = new URL(c);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) out.add(u.toString());
    } catch {
      /* not a URL */
    }
    if (out.size >= MAX_CITATIONS) break;
  }
  return [...out];
}

/**
 * Official OpenAI-compatible chat API. Unlike the agent's provider it never
 * retries after a request may have reached the server: a timeout, a broken
 * connection or an unreadable reply is `uncertain`, and only the user decides
 * whether to send it again. Only 429/503 (not processed) are retried.
 */
export class ApiAdapter implements ResearchPlatformAdapter {
  readonly transport = 'api' as const;
  private readonly fetchFn: FetchFn;
  private readonly sleep: NonNullable<ApiAdapterOptions['sleep']>;
  private readonly now: () => number;

  constructor(private readonly opts: ApiAdapterOptions) {
    this.fetchFn = opts.fetchFn ?? ((i, init) => fetch(i, init));
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  async check(session: ResearchSession): Promise<SessionCheck> {
    const t = this.now();
    const out = await this.dispatch(session, { assignmentId: 'check', idempotencyKey: 'check', messages: [{ role: 'user', content: 'Reply with the single word OK.' }] });
    if (out.status === 'completed' || out.status === 'incomplete') return { ok: true, at: this.now(), latencyMs: this.now() - t };
    return { ok: false, at: this.now(), message: 'reason' in out ? out.reason : out.message };
  }

  async dispatch(session: ResearchSession, req: DispatchRequest): Promise<DispatchOutcome> {
    if (session.transport !== 'api' || !session.api?.baseUrl || !session.api.model) return { status: 'failed', message: `${session.name} is not configured for API use.`, retryable: false };
    if (!hasConsent(session)) return { status: 'needs_user', reason: `Allow sending research prompts to ${session.name} in Settings → Research sessions.` };
    const url = `${session.api.baseUrl}/chat/completions`;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const raw = await this.opts.getKey(session.id);
    let cred: BoundCredential | undefined;
    if (typeof raw === 'string') {
      const c = checkEndpoint(session.api.baseUrl);
      if (raw && 'origin' in c) cred = { secret: raw, origin: c.origin };
    } else cred = raw;
    const decision = credentialFor(cred, url);
    // Not sent: nothing left this machine.
    if (!decision.send && decision.reason) return { status: 'needs_user', reason: `${session.name}: the API key was not sent. ${decision.reason}` };
    if (decision.send) headers.authorization = `Bearer ${decision.secret}`;
    const scrub = (text: string) => scrubSecrets(text, [cred?.secret]);
    const body = JSON.stringify({ model: session.api.model, messages: req.messages, stream: false });
    const retries = this.opts.rateLimitRetries ?? 2;

    for (let attempt = 0; ; attempt++) {
      // Cancelled before the request left: certainly not sent.
      if (req.signal?.aborted) return { status: 'failed', message: 'Cancelled before sending.', retryable: true };
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      req.signal?.addEventListener('abort', onAbort);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
      }, session.api.timeoutMs);
      let res: Response;
      let text: string;
      try {
        res = await this.fetchFn(url, { method: 'POST', headers, body, signal: ctrl.signal, redirect: 'manual' });
        text = await res.text();
      } catch (err) {
        // The request may have reached the server: never re-send automatically.
        const cause: UncertainCause = timedOut ? 'timeout' : req.signal?.aborted ? 'cancelled' : 'connection';
        const why = cause === 'timeout' ? `No answer within the ${Math.round(session.api.timeoutMs / 1000)} s request timeout` : cause === 'cancelled' ? 'Cancelled while waiting for the answer' : `Connection failed (${scrub(err instanceof Error ? err.message : String(err))})`;
        return { status: 'uncertain', message: `${why}. ${session.name} may still have received the prompt.`, cause };
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      }

      if (isRedirect(res)) {
        // A redirect answers instead of processing; it is not followed, so the key goes nowhere else.
        return { status: 'failed', message: `${session.name} redirected the request elsewhere (HTTP ${res.status || 'redirect'}); it was not followed and the API key was not sent there. Check the API base URL.`, retryable: false };
      }
      // The provider's full reply, kept locally when it is not a usable answer (#6). Secrets scrubbed; never sent anywhere.
      const reply: ProviderReply = { httpStatus: res.status, body: scrub(text), at: this.now() };
      if (!res.ok) {
        const detail = scrub(providerMessage(text)).slice(0, 300);
        // Too long for the model's context: refused, not answered. Reported explicitly, never shortened and re-sent (#6).
        if (isProviderContextOverflow(res.status, text)) {
          return { status: 'context_overflow', message: `${session.name} refused the request as too long for its context window (HTTP ${res.status}). ${detail}`.trim(), measuredChars: measureContext(req.messages), messages: req.messages.length, reply };
        }
        const quota = res.status === 402 || /insufficient_quota|quota|billing/i.test(detail);
        if (res.status === 401 || res.status === 403) return { status: 'needs_user', reason: `${session.name} refused the API key (HTTP ${res.status}). Check the key in Settings → Research sessions. ${detail}`.trim() };
        if (quota) return { status: 'needs_user', reason: `${session.name} reports a quota or billing limit (HTTP ${res.status}). ${detail}`.trim() };
        if ((res.status === 429 || res.status === 503) && attempt < retries) {
          const ra = Number(res.headers.get('retry-after'));
          await this.sleep(Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** attempt, MAX_RETRY_AFTER_MS), req.signal);
          if (req.signal?.aborted) return { status: 'failed', message: 'Cancelled while waiting to retry.', retryable: true };
          continue;
        }
        if (res.status === 429 || res.status === 503) return { status: 'failed', message: `${session.name} is rate limiting requests (HTTP ${res.status}). Try again later.`, retryable: true };
        // A gateway timeout may hide a processed request.
        if (res.status === 502 || res.status === 504) return { status: 'uncertain', message: `${session.name} returned HTTP ${res.status}; it may have processed the prompt.`, cause: 'gateway', reply };
        const hint = res.status === 404 ? ' Check the API base URL and model name.' : '';
        return { status: 'failed', message: `${session.name} returned HTTP ${res.status}.${hint} ${detail}`.trim(), retryable: res.status >= 500, reply };
      }

      let json: WireBody;
      try {
        json = JSON.parse(text) as WireBody;
      } catch {
        return { status: 'uncertain', message: `${session.name} answered with something that is not JSON; the answer could not be read. The full reply is kept on this device.`, cause: 'unreadable', reply };
      }
      const choice = json.choices?.[0];
      if (!choice) return { status: 'uncertain', message: `${session.name} answered without a result. The full reply is kept on this device.`, cause: 'unreadable', reply };
      const answer = contentText(choice.message?.content);
      const usage = json.usage ? { promptTokens: json.usage.prompt_tokens, completionTokens: json.usage.completion_tokens } : undefined;
      const citations = extractCitations(json);
      const fr = choice.finish_reason;
      if (fr === 'stop' && answer.trim()) {
        return { status: 'completed', text: answer, finishReason: 'stop', ...(citations.length && { citations }), ...(usage && { usage }) };
      }
      // Cut off, filtered, empty or unknown: kept, never treated as a finished answer.
      return { status: 'incomplete', text: answer, finishReason: fr === 'length' || fr === 'content_filter' ? fr : 'other' };
    }
  }
}
