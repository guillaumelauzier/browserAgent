/**
 * MV3 service workers are terminated after ~30 s without extension events.
 * Long model calls produce no events, so while a task runs we make a cheap
 * extension API call periodically. Returns a stop function.
 */
export function startKeepAlive(ping: () => Promise<unknown> = () => chrome.runtime.getPlatformInfo(), intervalMs = 20_000): () => void {
  const t = setInterval(() => {
    ping().catch(() => undefined);
  }, intervalMs);
  return () => clearInterval(t);
}
