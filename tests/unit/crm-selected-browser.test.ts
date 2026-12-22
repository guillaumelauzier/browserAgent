import { afterEach, expect, it, vi } from 'vitest';
import { readContactDialog, readSelectedProfile } from '../../src/browser/selectedProfile';
import type { TabsPort } from '../../src/browser/tabs/TabManager';

const url = 'https://www.linkedin.com/in/synthetic-example';
function harness(granted = true, current = url, active = false) {
  const tabs = {
    open: vi.fn(async () => ({ id: 12 })),
    get: vi.fn(async () => ({ id: 12, url: current, status: 'complete', active })),
    close: vi.fn(async () => undefined),
  };
  const evidence = { url, complete: true, professional: '' };
  const executeScript = vi.fn(async () => [{ result: evidence }]);
  vi.stubGlobal('chrome', { permissions: { contains: async () => granted }, scripting: { executeScript } });
  const read = (input = url, allowed = true) => readSelectedProfile(tabs as unknown as TabsPort, input, async () => allowed);
  return { tabs, executeScript, read, evidence };
}
afterEach(() => vi.unstubAllGlobals());

it('only opens a normalized, permitted selection and closes its own inactive tab', async () => {
  const { tabs, read, executeScript, evidence } = harness();
  expect(await read(url, false)).toBeNull();
  expect(await read(url + '/details')).toBeNull();
  expect(await read('https://example.test/in/synthetic-example')).toBeNull();
  expect(tabs.open).not.toHaveBeenCalled();
  expect(await read()).toEqual(evidence);
  expect(tabs.open).toHaveBeenCalledWith(url, false, { makeWorking: false });
  expect(executeScript).toHaveBeenCalledWith({
    target: { tabId: 12 }, world: 'ISOLATED', func: readContactDialog, args: ['synthetic-example'],
  });
  expect(tabs.close).toHaveBeenCalledWith(12);
});

it('does not open a tab without host permission', async () => {
  const { tabs, read } = harness(false);
  expect(await read()).toBeNull();
  expect(tabs.open).not.toHaveBeenCalled();
});

it.each([[url + '-other', false], ['https://example.test', false], [url, true]] as const)(
  'leaves a redirected or owner-activated tab alone (%s, %s)', async (current, active) => {
    const { read, executeScript, tabs } = harness(true, current, active);
    expect(await read()).toBeNull();
    expect(executeScript).not.toHaveBeenCalled();
    expect(tabs.close).not.toHaveBeenCalled();
  },
);
