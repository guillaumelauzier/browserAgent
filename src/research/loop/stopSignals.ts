import { AgentError } from '../../shared/types/results';
import type { ChatDriver } from './ChatDriver';

/**
 * Stop intents for research loops (#265, QA-RB-02 / QA-RB-03).
 *
 * A stop is recorded here at once, outside the project's step lock, so it
 * takes effect while a step is still running: every external side effect
 * (opening a page, typing, pressing Send, answering a confirmation) passes a
 * checkpoint first, and browser operations already in flight stop being
 * waited for. The latch is never cleared: a stopped loop is terminal.
 *
 * What the checkpoints guarantee:
 *   - nothing is typed or sent once the stop was requested;
 *   - a typing that was in flight is abandoned before Send (nothing went out);
 *   - a Send that was in flight is reported as unclear (`inFlight`), never as
 *     "not sent", so it is reconciled on the page before any retry.
 */
export class StopSignals {
  private readonly controllers = new Map<string, AbortController>();

  private controller(id: string): AbortController {
    let c = this.controllers.get(id);
    if (!c) {
      c = new AbortController();
      this.controllers.set(id, c);
    }
    return c;
  }

  /** Records the stop intent. Returns false when it was already recorded. */
  request(id: string): boolean {
    const c = this.controller(id);
    if (c.signal.aborted) return false;
    c.abort(new StopRequestedError(false));
    return true;
  }

  requested(id: string): boolean {
    return this.controllers.get(id)?.signal.aborted ?? false;
  }

  signal(id: string): AbortSignal {
    return this.controller(id).signal;
  }

  /** Throws StopRequestedError when the project's stop was requested. */
  checkpoint(id: string): void {
    if (this.requested(id)) throw new StopRequestedError(false);
  }
}

/**
 * The owner stopped the loop. `inFlight`: the operation had already started
 * when the stop arrived, so for a Send it may or may not have gone out.
 */
export class StopRequestedError extends AgentError {
  constructor(readonly inFlight: boolean) {
    super('INVALID_STATE', inFlight ? 'Stopped by the owner while the page was still working.' : 'Stopped by the owner: nothing more is sent.', false, { stopRequested: true, inFlight });
    this.name = 'StopRequestedError';
  }
}

export function isStopRequested(e: unknown): e is StopRequestedError {
  return e instanceof StopRequestedError || (!!e && typeof e === 'object' && 'details' in e && (e as { details?: { stopRequested?: unknown } }).details?.stopRequested === true);
}

/** Whether a stop error came while the operation was already running. */
export function stoppedInFlight(e: unknown): boolean {
  return isStopRequested(e) && (e as { details?: { inFlight?: unknown } }).details?.inFlight === true;
}

/**
 * Waits for `op` unless the stop is requested first; then rejects at once with
 * an in-flight StopRequestedError. The underlying page operation is not
 * undone (it may still finish on the page); its outcome is no longer awaited.
 */
export function untilStopped<T>(signal: AbortSignal, op: () => Promise<T>): Promise<T> {
  if (signal.aborted) return Promise.reject(new StopRequestedError(false));
  const running = op();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new StopRequestedError(true));
    signal.addEventListener('abort', onAbort, { once: true });
    running.then(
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

/**
 * A ChatDriver for one project's steps: every call passes the checkpoint
 * before it starts and stops being awaited once the project is stopped.
 * `show` (the owner opening a conversation) is not a loop action and is not
 * stopped.
 */
export function stoppableChat(chat: ChatDriver, signal: AbortSignal): ChatDriver {
  const confirm = chat.confirm;
  return {
    open: (url, known) => untilStopped(signal, () => chat.open(url, known)),
    inspect: (tabId, platform, opts) => untilStopped(signal, () => chat.inspect(tabId, platform, opts?.readyUrl ? { ...opts, signal } : opts)),
    insert: (tabId, platform, text, url) => untilStopped(signal, () =>
      url === undefined ? chat.insert(tabId, platform, text) : chat.insert(tabId, platform, text, url, signal)),
    submit: (tabId, platform, text, url) => untilStopped(signal, () =>
      url === undefined ? chat.submit(tabId, platform, text) : chat.submit(tabId, platform, text, url, signal)),
    ...(confirm && { confirm: (tabId: number, platform: Parameters<typeof confirm>[1], text: string, url?: string) => untilStopped(signal, () =>
      url === undefined ? confirm.call(chat, tabId, platform, text) : confirm.call(chat, tabId, platform, text, url, signal)) }),
    show: (url, known) => chat.show(url, known),
  };
}
