import { AgentError, type ActionError } from '../../shared/types/results';
import type { BackgroundEvent, Envelope, UiRequest, UiResponseMap } from '../../shared/types/messages';
import { EVENT_PORT_NAME } from '../../shared/types/messages';

/** Typed request to the background worker. Throws AgentError on failure envelopes. */
export async function request<R extends UiRequest>(req: R): Promise<UiResponseMap[R['type']]> {
  const res = (await chrome.runtime.sendMessage(req)) as Envelope<UiResponseMap[R['type']]> | undefined;
  if (!res) throw new AgentError('INTERNAL', 'Background did not respond.', true);
  if (!res.ok) {
    const e: ActionError = res.error;
    throw new AgentError(e.code, e.message, e.retryable, e.details);
  }
  return res.data;
}

const HEARTBEAT_MS = 20_000;

/**
 * Subscribes to background events. Reconnects if the service worker restarts
 * (the port disconnects when the worker is terminated).
 */
export function subscribe(onEvent: (e: BackgroundEvent) => void, onReconnect?: () => void): () => void {
  let port: chrome.runtime.Port | null = null;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const connect = () => {
    if (closed) return;
    port = chrome.runtime.connect({ name: EVENT_PORT_NAME });
    port.onMessage.addListener((m: unknown) => onEvent(m as BackgroundEvent));
    port.onDisconnect.addListener(() => {
      port = null;
      if (!closed) {
        setTimeout(() => {
          connect();
          onReconnect?.();
        }, 500);
      }
    });
  };
  connect();
  heartbeat = setInterval(() => {
    try {
      port?.postMessage({ type: 'heartbeat' });
    } catch {
      /* reconnect handled by onDisconnect */
    }
  }, HEARTBEAT_MS);

  return () => {
    closed = true;
    clearInterval(heartbeat);
    port?.disconnect();
  };
}
