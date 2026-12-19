/**
 * Content script entry. Injected on demand by the background worker via
 * chrome.scripting.executeScript (see ContentBridge). Built as a single IIFE.
 */
import { PageController } from '../../src/browser/content-side/PageController';
import { CHAT_SETTLED_MESSAGE, type ContentRequest } from '../../src/shared/types/messages';

declare global {
  interface Window {
    __biaContent?: { teardown: () => void; version: string };
  }
}

const VERSION = chrome.runtime.getManifest().version;

(() => {
  // Replace an instance left over from a previous extension load in this isolated world.
  try {
    window.__biaContent?.teardown();
  } catch {
    /* previous extension context is gone */
  }

  const controller = new PageController(document, {
    // Research chat pages (#174): a dataless nudge so the loop reads a settled reply sooner.
    onChatSettled: () => void chrome.runtime.sendMessage(CHAT_SETTLED_MESSAGE).catch(() => undefined),
  });
  const listener = (msg: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): boolean | undefined => {
    const req = msg as ContentRequest;
    if (!req || req.channel !== 'bia') return undefined;
    controller.handle(req).then(sendResponse, (err: unknown) => sendResponse({ ok: false, error: { code: 'INTERNAL', message: String(err), retryable: false } }));
    return true; // async response
  };
  chrome.runtime.onMessage.addListener(listener);
  window.__biaContent = {
    version: VERSION,
    teardown: () => chrome.runtime.onMessage.removeListener(listener),
  };
})();
