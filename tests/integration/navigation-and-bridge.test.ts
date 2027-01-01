import { describe, expect, it, vi } from 'vitest';
import { NavigationController } from '../../src/browser/navigation/NavigationController';
import { TabManager, type TabsApi } from '../../src/browser/tabs/TabManager';
import { ContentBridge, type ChromeForBridge } from '../../src/browser/content-bridge/ContentBridge';
import { ScreenshotController } from '../../src/browser/screenshots/ScreenshotController';
import { AgentError } from '../../src/shared/types/results';
import { tab } from './fakes';

type Listener = (id: number, info: chrome.tabs.OnUpdatedInfo, t: chrome.tabs.Tab) => void;

/** Simulates Chrome tab loading: loading → (url) → complete. */
function fakeTabsApi(opts: { neverStarts?: boolean } = {}) {
  const listeners = new Set<Listener>();
  const t = { id: 7, windowId: 1, url: 'https://a.test/', title: 'A', active: true, status: 'complete' } as chrome.tabs.Tab;
  const fire = (info: chrome.tabs.OnUpdatedInfo) => listeners.forEach((l) => l(7, info, t));
  const load = (url: string) => {
    if (opts.neverStarts) return;
    setTimeout(() => {
      t.status = 'loading';
      fire({ status: 'loading' });
      t.url = url;
      fire({ url });
    }, 10);
    setTimeout(() => {
      t.status = 'complete';
      fire({ status: 'complete' });
    }, 40);
  };
  const api: TabsApi = {
    get: async (id) => {
      if (id !== 7) throw new Error('No tab with id');
      return { ...t };
    },
    query: async () => [{ ...t }],
    create: async (p) => ({ ...t, id: 8, url: p.url }),
    update: async (_id, p) => {
      if (p.url) load(p.url);
      return { ...t };
    },
    remove: async () => undefined,
    goBack: async () => load('https://a.test/prev'),
    goForward: async () => undefined,
    reload: async () => load(t.url!),
    onUpdated: { addListener: (l) => void listeners.add(l), removeListener: (l) => void listeners.delete(l) },
  };
  return api;
}

const session = () => {
  const d: Record<string, unknown> = {};
  return { get: async (k: string) => ({ [k]: d[k] }), set: async (i: Record<string, unknown>) => void Object.assign(d, i) };
};

describe('NavigationController', () => {
  it('waits for the load to complete and reports the final URL', async () => {
    const api = fakeTabsApi();
    const nav = new NavigationController(api, new TabManager(api, session()));
    const t = await nav.navigate(7, 'https://b.test/page', 2000);
    expect(t).toMatchObject({ url: 'https://b.test/page', status: 'complete' });
  });

  it('reload requires a loading transition even though the URL is unchanged', async () => {
    const api = fakeTabsApi();
    const nav = new NavigationController(api, new TabManager(api, session()));
    expect((await nav.reload(7, 2000)).status).toBe('complete');
  });

  it('reports NAVIGATION_FAILED when nothing happens (e.g. no history)', async () => {
    const api = fakeTabsApi({ neverStarts: true });
    const nav = new NavigationController(api, new TabManager(api, session()));
    await expect(nav.forward(7, 200)).rejects.toMatchObject({ code: 'NAVIGATION_FAILED' });
  });

  it('classifies a no-start navigation at the exact deadline, not at a later poll', async () => {
    vi.useFakeTimers();
    try {
      const api = fakeTabsApi({ neverStarts: true });
      const nav = new NavigationController(api, new TabManager(api, session()));
      let result: unknown;
      const settled = nav.forward(7, 200).catch((error: unknown) => { result = error; });
      await vi.advanceTimersByTimeAsync(200);
      expect(result).toMatchObject({ code: 'NAVIGATION_FAILED' });
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it('prefers in-page history navigation and falls back to tabs.goBack', async () => {
    const api = fakeTabsApi();
    const calls: number[] = [];
    const viaPage = new NavigationController(api, new TabManager(api, session()), async (_id, d) => {
      calls.push(d);
      await api.goBack(7); // simulate the page navigating
      return true;
    });
    expect((await viaPage.back(7, 2000)).url).toBe('https://a.test/prev');
    expect(calls).toEqual([-1]);
    const api2 = fakeTabsApi();
    const fallback = new NavigationController(api2, new TabManager(api2, session()), async () => false);
    expect((await fallback.back(7, 2000)).url).toBe('https://a.test/prev');
  });

  it('unknown tabs surface as TAB_NOT_FOUND', async () => {
    const api = fakeTabsApi();
    const nav = new NavigationController(api, new TabManager(api, session()));
    await expect(nav.navigate(99, 'https://x.test', 200)).rejects.toMatchObject({ code: 'TAB_NOT_FOUND' });
  });
});

describe('TabManager', () => {
  it('persists the working tab across instances (service worker restarts)', async () => {
    const api = fakeTabsApi();
    const s = session();
    await new TabManager(api, s).setWorkingTab(7);
    expect(await new TabManager(api, s).getWorkingTabId()).toBe(7);
  });
});

describe('ContentBridge', () => {
  function bridge(over: Partial<ChromeForBridge> & { injectedAfter?: boolean } = {}) {
    let injected = false;
    const api: ChromeForBridge = {
      sendMessage: async (_t, msg) => {
        if (!injected) throw new Error('Could not establish connection. Receiving end does not exist.');
        const m = msg as { type: string };
        if (m.type === 'ping') return { ok: true, data: { url: '', title: '', readyState: 'complete', documentId: 'x' } };
        return { ok: false, error: { code: 'TARGET_NOT_FOUND', message: 'nope', retryable: true } };
      },
      executeScript: async () => {
        injected = true;
      },
      getTabUrl: async () => 'https://a.test/',
      ...over,
    };
    return new ContentBridge(api);
  }

  it('injects on demand then relays structured errors', async () => {
    await expect(bridge().request(1, { type: 'resolve', target: { name: 'x' } }, 500)).rejects.toMatchObject({ code: 'TARGET_NOT_FOUND', retryable: true });
  });

  it('maps missing host permission to PERMISSION_REQUIRED with the origin pattern', async () => {
    const b = bridge({
      executeScript: async () => {
        throw new Error('Cannot access contents of the page. Extension manifest must request permission to access the respective host.');
      },
    });
    const err = (await b.ensureInjected(1).catch((e: unknown) => e)) as AgentError;
    expect(err.code).toBe('PERMISSION_REQUIRED');
    expect(err.details?.pattern).toBe('https://a.test/*');
  });

  it('addresses frames: injects into and messages the frame, and names it in errors', async () => {
    const seen: [string, number][] = [];
    let injected = false;
    const api: ChromeForBridge = {
      sendMessage: async (_t, msg, o) => {
        seen.push([(msg as { type: string }).type, o.frameId]);
        if (!injected) throw new Error('Receiving end does not exist.');
        return { ok: true, data: { url: 'https://pay.test/', title: '', readyState: 'complete', documentId: 'p' } };
      },
      executeScript: async (_t, _f, frameId) => {
        seen.push(['inject', frameId]);
        injected = true;
      },
      getTabUrl: async () => 'https://a.test/',
    };
    await new ContentBridge(api).request(1, { type: 'pageInfo' }, 500, { frameId: 5, urlHint: 'https://pay.test/' });
    expect(seen).toEqual([
      ['ping', 5],
      ['inject', 5],
      ['ping', 5],
      ['pageInfo', 5],
    ]);

    const denied = bridge({
      executeScript: async () => {
        throw new Error('Cannot access contents of url "https://pay.test/". Extension manifest must request permission to access this host.');
      },
    });
    await expect(denied.ensureInjected(1, { frameId: 5, urlHint: 'https://pay.test/x' })).rejects.toMatchObject({
      code: 'PERMISSION_REQUIRED',
      message: 'Access to pay.test (an embedded frame) has not been granted.',
      details: { pattern: 'https://pay.test/*', frameId: 5 },
    });
    const gone = bridge({
      executeScript: async () => {
        throw new Error('No frame with id 5 in tab 1.');
      },
    });
    await expect(gone.ensureInjected(1, { frameId: 5 })).rejects.toMatchObject({ code: 'STALE_REF' });
  });

  it('refuses restricted pages without attempting injection', async () => {
    let attempted = false;
    const b = bridge({ getTabUrl: async () => 'chrome://settings/', executeScript: async () => void (attempted = true) });
    await expect(b.ensureInjected(1)).rejects.toMatchObject({ code: 'RESTRICTED_PAGE' });
    expect(attempted).toBe(false);
  });
});

describe('ScreenshotController', () => {
  it('only captures active tabs and spaces out calls', async () => {
    const times: number[] = [];
    const sc = new ScreenshotController(async () => {
      times.push(Date.now());
      return 'data:image/png;base64,AA';
    }, 100);
    await expect(sc.capture(tab({ active: false }), {})).rejects.toMatchObject({ code: 'TARGET_NOT_INTERACTABLE' });
    await Promise.all([sc.capture(tab(), {}), sc.capture(tab(), {})]);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(95);
  });

  it('records the tab and the image size read from the capture, and omits an unreadable size', async () => {
    // Synthetic 4×2 PNG header (signature + IHDR), no real screenshot.
    const header = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 2, 8, 6, 0, 0, 0];
    const png = `data:image/png;base64,${btoa(String.fromCharCode(...header))}`;
    const ok = new ScreenshotController(async () => png, 0);
    await expect(ok.capture(tab(), {})).resolves.toMatchObject({ tabId: tab().id, image: { width: 4, height: 2 } });
    const bad = new ScreenshotController(async () => 'data:image/png;base64,AA', 0);
    const r = await bad.capture(tab(), {});
    expect(r.image).toBeUndefined();
  });
});
