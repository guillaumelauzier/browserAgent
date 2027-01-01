import type { RawPage } from './pageReader';

/** Call only after the project has authorized reading the exact address. */
export async function readContentFromTab(tabId: number, url: string): Promise<RawPage | undefined> {
  const target = { tabId, frameIds: [0] };
  await chrome.scripting.executeScript({ target, files: ['qa-content.js'] });
  const [answer] = await chrome.scripting.executeScript({
    target,
    func: (expected: string) => (globalThis as { __biaReadQaContent?: (value: string) => RawPage | null }).__biaReadQaContent?.(expected) ?? null,
    args: [url],
  });
  return answer?.result ?? undefined;
}
