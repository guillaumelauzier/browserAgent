/**
 * Model warm-up when the side panel opens (#174 PERF-16).
 *
 * Ollama loads a model, without generating anything, for a chat request with
 * an empty `messages` array; the answer's `done_reason` is "load" [O1] [O2]
 * (docs/PERFORMANCE-RESEARCH.md §2.2 item 5). The request carries the
 * profile's `keep_alive` and `options.num_ctx`, the same values every task
 * request sends, so the loaded model is the one the task uses (a different
 * `num_ctx` would make Ollama reload it).
 *
 * Guards (tested in tests/unit/ollama-warmup.test.ts):
 * - only when the profile's `warmUpOnPanelOpen` is on and `keep_alive` is
 *   above 0;
 * - only an Ollama on a loopback host (127.0.0.1, localhost, [::1]; the same
 *   hosts PERF-23's `assertLoopback` accepts), never a remote provider and
 *   never another local server;
 * - the body is fixed: the model name, no messages, `keep_alive`, `num_ctx`.
 *   No page content, instruction or user text exists here to send;
 * - no credential header, no redirect followed;
 * - debounced: at most one request in flight, none within 30 s of the last
 *   attempt, and none while the model was loaded with the same context
 *   (`/api/ps` `expires_at` more than a minute ahead, or a warm-up of ours
 *   inside the keep-alive window).
 */
import type { ModelProviderConfig } from '../types';
import { detectLocalProvider } from './localProviders';
import { keepAliveValue, type NativeRuntime } from './OllamaNativeProvider';

/** Hosts a warm-up may reach, as `URL.hostname` spells them (PERF-23's loopback list). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** True for http(s) on a loopback host with no credentials in the URL. */
export function isLoopbackUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && LOOPBACK_HOSTS.has(u.hostname);
}

/** No second attempt within this time, whatever the outcome. */
export const WARM_UP_DEBOUNCE_MS = 30_000;
/** A loaded model whose keep-alive ends sooner than this is warmed again. */
const EXPIRY_MARGIN_MS = 60_000;
/** Loading a large model from disk can take a while. */
const WARM_UP_TIMEOUT_MS = 120_000;

export type WarmUpReason =
  | 'disabled'
  | 'keep_alive_zero'
  | 'not_configured'
  | 'not_ollama'
  | 'not_loopback'
  | 'debounced'
  | 'in_flight'
  | 'already_loaded'
  | 'loaded'
  | 'http_error'
  | 'failed';

export interface WarmUpOutcome {
  sent: boolean;
  reason: WarmUpReason;
  /** Server-reported load time of the warm-up (Ollama `load_duration`), in milliseconds. */
  loadMs?: number;
}

export interface WarmUpDeps {
  getConfig: () => Promise<Pick<ModelProviderConfig, 'baseUrl' | 'model'>>;
  /** The active profile: whether to warm up, and the keep-alive and context the task requests will send. */
  getProfile: () => Promise<NativeRuntime & { warmUpOnPanelOpen: boolean }>;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameModel = (a: string, b: string) => a === b || a === `${b}:latest` || b === `${a}:latest`;

export class ModelWarmUp {
  private lastAttempt = new Map<string, number>();
  private lastLoaded = new Map<string, number>();
  private inFlight?: Promise<WarmUpOutcome>;

  constructor(private readonly d: WarmUpDeps) {}

  /** Called when the side panel opens. Never throws. */
  onPanelOpen(): Promise<WarmUpOutcome> {
    if (this.inFlight) return Promise.resolve({ sent: false, reason: 'in_flight' });
    const p = this.run().catch((): WarmUpOutcome => ({ sent: false, reason: 'failed' }));
    this.inFlight = p;
    void p.finally(() => {
      if (this.inFlight === p) this.inFlight = undefined;
    });
    return p;
  }

  private async run(): Promise<WarmUpOutcome> {
    const [config, profile] = await Promise.all([this.d.getConfig(), this.d.getProfile()]);
    if (!profile.warmUpOnPanelOpen) return { sent: false, reason: 'disabled' };
    if (!(profile.keepAliveMinutes > 0)) return { sent: false, reason: 'keep_alive_zero' };
    if (!config.baseUrl || !config.model.trim()) return { sent: false, reason: 'not_configured' };
    const local = detectLocalProvider(config.baseUrl);
    if (local?.kind !== 'ollama') return { sent: false, reason: 'not_ollama' };
    if (!isLoopbackUrl(local.origin)) return { sent: false, reason: 'not_loopback' };
    const now = this.d.now ?? (() => Date.now());
    const key = `${local.origin}|${config.model}|${profile.numCtx}`;
    const t = now();
    const last = this.lastAttempt.get(key);
    if (last !== undefined && t - last < WARM_UP_DEBOUNCE_MS) return { sent: false, reason: 'debounced' };
    const loadedAt = this.lastLoaded.get(key);
    if (loadedAt !== undefined && t - loadedAt < profile.keepAliveMinutes * 60_000 - EXPIRY_MARGIN_MS) return { sent: false, reason: 'already_loaded' };
    this.lastAttempt.set(key, t);
    const fetchFn = this.d.fetchFn ?? ((u, i) => fetch(u, i));

    if (await this.loadedWithContext(fetchFn, local.origin, config.model, profile.numCtx, t)) {
      this.lastLoaded.set(key, t);
      return { sent: false, reason: 'already_loaded' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), WARM_UP_TIMEOUT_MS);
    try {
      // Fixed body: no messages, so nothing from a page or the user can be in it.
      const body = { model: config.model, messages: [] as never[], keep_alive: keepAliveValue(profile.keepAliveMinutes), options: { num_ctx: profile.numCtx }, stream: false };
      const res = await fetchFn(`${local.origin}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual', signal: ctrl.signal });
      const text = await res.text().catch(() => '');
      if (!res.ok) return { sent: true, reason: 'http_error' };
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return { sent: true, reason: 'http_error' };
      }
      this.lastLoaded.set(key, now());
      const load = isObj(json) && typeof json.load_duration === 'number' && json.load_duration >= 0 ? json.load_duration / 1e6 : undefined;
      return { sent: true, reason: 'loaded', ...(load !== undefined && { loadMs: load }) };
    } catch {
      return { sent: true, reason: 'failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** `/api/ps`: the model is loaded with this context and stays loaded for more than a minute. */
  private async loadedWithContext(fetchFn: NonNullable<WarmUpDeps['fetchFn']>, origin: string, model: string, numCtx: number, t: number): Promise<boolean> {
    try {
      const res = await fetchFn(`${origin}/api/ps`, { method: 'GET', redirect: 'manual' });
      if (!res.ok) return false;
      const body = (await res.json()) as unknown;
      if (!isObj(body) || !Array.isArray(body.models)) return false;
      const m = body.models.find((x) => isObj(x) && (sameModel(String(x.name ?? ''), model) || sameModel(String(x.model ?? ''), model)));
      if (!isObj(m)) return false;
      if (typeof m.context_length === 'number' && m.context_length !== numCtx) return false;
      const expires = typeof m.expires_at === 'string' ? Date.parse(m.expires_at) : Number.NaN;
      return Number.isFinite(expires) && expires - t > EXPIRY_MARGIN_MS;
    } catch {
      return false;
    }
  }
}
