import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { exactLoop } from '../integration/exactHarness';

const { request, state } = vi.hoisted(() => ({ request: vi.fn(), state: { loops: [] as unknown[], activeTab: { tab: { url: '' } }, tasks: [], loopRev: 0, refreshLoops: vi.fn(), setPage: vi.fn() } }));
vi.mock('../../src/ui/api/client', () => ({ request }));
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => state }));
const { WorkflowImport } = await import('../../src/ui/components/workflows/WorkflowImport');
const { PoolLaunchCard } = await import('../../src/ui/components/loop/PoolLaunchCard');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let h: Awaited<ReturnType<typeof exactLoop>>;
const permissions = { contains: vi.fn(), request: vi.fn() };
beforeEach(async () => {
  h = await exactLoop();
  state.loops = [(await h.engine.view(h.id)).project];
  state.activeTab.tab.url = h.coord;
  request.mockReset().mockImplementation(async (req) => {
    if (req.type === 'orchList') return [h.rp];
    if (req.type === 'loopLaunchPool') return h.engine.launchPool(req.id, req.input);
    throw Error('Unexpected UI request: ' + req.type);
  });
  permissions.request.mockReset().mockResolvedValue(true);
  permissions.contains.mockReset().mockResolvedValue(true);
  vi.stubGlobal('chrome', { permissions });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const button = (text: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
const paste = async (value: string) => act(async () => {
  const el = host.querySelector<HTMLTextAreaElement>('[aria-label="Workflow definition (JSON)"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
it('routes pasted legacy JSON to a reviewed launch without workflow validation, publication or automatic sends', async () => {
  await act(async () => root.render(<WorkflowImport onPublished={vi.fn()} />));
  await act(async () => button('JSON')!.click());
  await paste(JSON.stringify({ type: 'research_config', project: h.rp.name, drive_folder: h.rp.drive.folderId, perplexity_url: h.rp.researchers[0]!.conversationUrl, gemini_url: h.rp.researchers[4]!.conversationUrl }));
  expect(host.textContent).toContain('Research configuration detected');
  expect(host.querySelector('[data-testid="wf-form-problems"]')).toBeNull();
  expect(button('Publish')).toBeUndefined();
  expect(button('Approve and launch')).toBeDefined();
  expect(request.mock.calls.map(([r]) => r.type)).toEqual(['orchList']);
  expect(permissions.request).not.toHaveBeenCalled();
  await paste('{ invalid');
  expect(button('Approve and launch')).toBeUndefined();
  expect(h.typed()).toEqual([]);
});
it('launches directly from a matching coordinator tab only after permission verification and a click', async () => {
  await act(async () => root.render(<PoolLaunchCard onlyActive />));
  expect(button('Approve and launch')).toBeDefined();
  permissions.contains.mockResolvedValueOnce(false);
  await act(async () => button('Approve and launch')!.click());
  expect(host.textContent).toContain('Nothing was sent');
  expect(request.mock.calls.map(([r]) => r.type)).not.toContain('loopLaunchPool');
  await act(async () => button('Approve and launch')!.click());
  expect(request.mock.calls.map(([r]) => r.type)).toContain('loopLaunchPool');
  expect(host.textContent).toContain('Launch accepted');
  expect(h.typed()).toEqual([]);
});
it('does not launch from an unrelated tab', async () => {
  state.activeTab.tab.url = 'https://example.test/';
  await act(async () => root.render(<PoolLaunchCard onlyActive />));
  expect(host.textContent).toBe('');
  expect(request).not.toHaveBeenCalled();
});
