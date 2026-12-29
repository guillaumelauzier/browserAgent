/** Injects the page script on demand and calls it (background only). Needs `scripting` and access to the site, which the extension already asks for. */
import type { DetectedLanguage } from './language';
import type { PageApi } from './page';
import type { A11yPagePort } from './run';
import type { FrameSeen, PageScan, ScanOptions } from './types';

export const A11Y_SCRIPT_FILE = 'qa-a11y.js';

export interface A11yScripting {
  tabUrl(tabId: number): Promise<string>;
  inject(tabId: number, file: string): Promise<void>;
  call(tabId: number, method: 'frames' | 'scan', args: unknown[]): Promise<unknown>;
  detectLanguage?(text: string): Promise<DetectedLanguage>;
}

const chromeScripting: A11yScripting = {
  tabUrl: async (tabId) => (await chrome.tabs.get(tabId)).url ?? '',
  inject: async (tabId, file) => {
    await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
  },
  call: async (tabId, method, args) => {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (m: string, a: unknown[]) => (globalThis as unknown as { __biaQaA11y?: Record<string, (...x: unknown[]) => unknown> }).__biaQaA11y?.[m]?.(...a) ?? null,
      args: [method, args],
    });
    return r?.result;
  },
  detectLanguage: (text) => chrome.i18n.detectLanguage(text),
};

export function chromeA11yPort(api: A11yScripting = chromeScripting): A11yPagePort {
  const call = async <K extends 'frames' | 'scan'>(tabId: number, method: K, ...args: Parameters<PageApi[K]>): Promise<unknown> => {
    let r = await api.call(tabId, method, args);
    if (r === null || r === undefined) {
      await api.inject(tabId, A11Y_SCRIPT_FILE);
      r = await api.call(tabId, method, args);
    }
    if (r === null || r === undefined) throw new Error('the page did not answer');
    return r;
  };
  return {
    url: (tabId) => api.tabUrl(tabId),
    frames: async (tabId) => {
      // Always this build's script, also after an extension update.
      await api.inject(tabId, A11Y_SCRIPT_FILE);
      return (await call(tabId, 'frames')) as FrameSeen[];
    },
    ...(api.detectLanguage && { detectLanguage: api.detectLanguage }),
    scan: async (tabId, options: ScanOptions) => (await call(tabId, 'scan', options)) as PageScan | { moved: string },
  };
}
