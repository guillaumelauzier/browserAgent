import type { TransportInfo } from '../types';

/**
 * Origins whose Ollama `/api/chat` was found unavailable, with the reason, kept
 * for the worker's life (#174 PERF-02). Its own module so the probe
 * (localProviders.ts) can tell which transport is in use without an import
 * cycle through OllamaNativeProvider.ts.
 *
 * Only a server that does not speak `/api/chat` is recorded here (404/405, a
 * non-NDJSON/JSON content type, an HTML body, an "unknown endpoint" error). A
 * native answer that was cut off is a provider error and never recorded.
 */
const nativeUnavailable = new Map<string, NonNullable<TransportInfo['fallback']>>();

/** Records that an origin's `/api/chat` is unavailable. */
export function recordNativeFallback(origin: string, reason: NonNullable<TransportInfo['fallback']>): void {
  nativeUnavailable.set(origin, reason);
}

/** Tests: forget every recorded fallback. */
export function resetNativeFallbacks(): void {
  nativeUnavailable.clear();
}

/** The recorded fallback for an origin, if any. */
export const nativeFallbackFor = (origin: string): TransportInfo['fallback'] => nativeUnavailable.get(origin);
