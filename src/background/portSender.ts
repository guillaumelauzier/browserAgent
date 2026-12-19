/**
 * EventHub port sender check (#44). The background pushes task, loop and CRM
 * events, which can carry private configuration, to every attached event
 * port. Only the extension's own pages (side panel, extension tabs, offscreen
 * documents) may attach. A content script runs inside a web page: its sender
 * has `tab` set and the page's (web) URL, so the origin check refuses it, as
 * it refuses another extension and a sender without a URL.
 */
export interface PortSenderLike {
  id?: string;
  url?: string;
  tab?: unknown;
}

export function isExtensionPageSender(sender: PortSenderLike | undefined, runtimeId: string, extensionOrigin: string): boolean {
  if (!sender || !runtimeId || !extensionOrigin) return false;
  if (sender.id !== runtimeId) return false;
  if (typeof sender.url !== 'string' || !sender.url.startsWith(extensionOrigin)) return false;
  return true;
}
