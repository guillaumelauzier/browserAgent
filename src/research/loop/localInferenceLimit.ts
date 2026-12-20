/**
 * Local inference concurrency for research-layer code (audit item 64).
 *
 * The research loop makes no model calls for dispatch, monitoring, adapters,
 * delivery checks or scheduling: it is deterministic (tested by
 * tests/integration/research-capacity.test.ts, which counts network calls
 * during a full wave, and by an import-graph check). This limiter exists so
 * that any future research-layer caller of a local model (Ollama, LM Studio,
 * llama.cpp) runs at most `maxLocalInference` calls at once (owner decision:
 * default 1), and so the setting is in place.
 *
 * It is NOT applied to the agent's own model calls (src/agent/providers,
 * Session 01). Adopting one shared limiter there needs Session 01's sign-off.
 */
import { Semaphore, type SemaphoreStats } from './semaphore';

export const DEFAULT_MAX_LOCAL_INFERENCE = 1;

export class LocalInferenceLimiter {
  private readonly gate: Semaphore;

  constructor(max: () => number = () => DEFAULT_MAX_LOCAL_INFERENCE) {
    this.gate = new Semaphore(max);
  }

  /** Runs one local model call while holding a permit. */
  run<T>(call: () => Promise<T>): Promise<T> {
    return this.gate.run(call);
  }

  stats(): SemaphoreStats {
    return this.gate.stats();
  }
}
