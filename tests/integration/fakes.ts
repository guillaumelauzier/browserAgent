import type { ContentPort, FrameTarget } from '../../src/browser/content-bridge/ContentBridge';
import type { NavigationPort } from '../../src/browser/navigation/NavigationController';
import type { ScreenshotPort } from '../../src/browser/screenshots/ScreenshotController';
import type { TabsPort } from '../../src/browser/tabs/TabManager';
import { AgentError, type ResolvedElement, type TabInfo } from '../../src/shared/types/results';
import type { ContentRequestBody, ContentResponseMap } from '../../src/shared/types/messages';

export function tab(p: Partial<TabInfo> = {}): TabInfo {
  return { id: 1, windowId: 1, url: 'https://example.com/', title: 'Example', active: true, status: 'complete', agentControlled: false, ...p };
}

export function element(p: Partial<ResolvedElement> = {}): ResolvedElement {
  return { ref: 'e1', role: 'button', name: 'Next', tag: 'button', type: 'button', editable: false, visible: true, inViewport: true, box: { x: 0, y: 0, width: 10, height: 10 }, ...p };
}

export class FakeTabs implements TabsPort {
  tabs = new Map<number, TabInfo>([[1, tab()]]);
  working: number | undefined;
  async get(id: number) {
    const t = this.tabs.get(id);
    if (!t) throw new AgentError('TAB_NOT_FOUND', `no tab ${id}`);
    return { ...t };
  }
  async getActive() {
    const t = [...this.tabs.values()].find((x) => x.active);
    return t ? { ...t } : null;
  }
  async list() {
    return [...this.tabs.values()];
  }
  async open(url: string, active: boolean) {
    const t = tab({ id: this.tabs.size + 1, url, active, status: 'loading', agentControlled: true });
    this.tabs.set(t.id, t);
    return t;
  }
  async close(id: number) {
    this.tabs.delete(id);
  }
  async activate(id: number) {
    for (const t of this.tabs.values()) t.active = t.id === id;
    return this.get(id);
  }
  async getWorkingTabId() {
    return this.working;
  }
  async setWorkingTab(id: number) {
    this.working = id;
  }
}

export class FakeNavigation implements NavigationPort {
  constructor(private readonly tabs: FakeTabs) {}
  async navigate(id: number, url: string) {
    const t = this.tabs.tabs.get(id)!;
    t.url = url;
    t.status = 'complete';
    return { ...t };
  }
  async back(id: number) {
    return { ...(await this.tabs.get(id)), url: 'https://example.com/previous' };
  }
  async forward(id: number) {
    return this.tabs.get(id);
  }
  async reload(id: number) {
    return this.tabs.get(id);
  }
  async waitForLoad(id: number) {
    const t = this.tabs.tabs.get(id)!;
    t.status = 'complete';
    return { ...t };
  }
}

type Handler = { [K in keyof ContentResponseMap]?: (body: never, frameId: number) => ContentResponseMap[K] | Promise<ContentResponseMap[K]> };

export class FakeContent implements ContentPort {
  /** frameId is 0 for the top document. */
  calls: { type: string; body: unknown; frameId: number }[] = [];
  constructor(public handlers: Handler = {}) {}
  async request<K extends keyof ContentResponseMap>(_tabId: number, body: Extract<ContentRequestBody, { type: K }>, _timeoutMs?: number, frame?: FrameTarget): Promise<ContentResponseMap[K]> {
    const frameId = frame?.frameId ?? 0;
    this.calls.push({ type: body.type, body, frameId });
    const h = this.handlers[body.type as K] as ((b: unknown, f: number) => ContentResponseMap[K]) | undefined;
    if (!h) throw new AgentError('INTERNAL', `no fake handler for ${body.type}`);
    return h(body, frameId);
  }
}

export const fakeScreenshots: ScreenshotPort = {
  capture: async (t) => ({ dataUrl: 'data:image/png;base64,AAAA', format: 'png', url: t.url, tabId: t.id, capturedAt: 0 }),
};
