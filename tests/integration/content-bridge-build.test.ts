/**
 * The content script of another build is replaced (#144); a busy page is
 * pinged again before anything is re-injected; a build without content.js
 * says so. Fake chrome APIs only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContentBridge, type ChromeForBridge } from '../../src/browser/content-bridge/ContentBridge';
import { BUILD_INFO } from '../../src/shared/buildInfo';
import { TIMEOUTS } from '../../src/shared/constants';
import { RefRegistry } from '../../src/browser/dom/DOMInspector';
import { PageController } from '../../src/browser/content-side/PageController';

const info = (build?: string) => ({ ok: true, data: { url: 'https://a.example.test/', title: '', readyState: 'complete', documentId: 'd', ...(build !== undefined && { build }) } });

function fake(opts: { build?: string | null; pings?: ('hang' | 'reply' | 'gone')[] } = {}) {
  const seen: string[] = [];
  let build = opts.build === undefined ? BUILD_INFO.commit : opts.build;
  const pings = [...(opts.pings ?? [])];
  const api: ChromeForBridge = {
    sendMessage: (_t, msg) => {
      const type = (msg as { type: string }).type;
      seen.push(type);
      if (type === 'ping') {
        const p = pings.shift() ?? 'reply';
        if (p === 'hang') return new Promise(() => undefined);
        if (p === 'gone') return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
        return Promise.resolve(info(build ?? undefined));
      }
      return Promise.resolve(info());
    },
    executeScript: async () => {
      seen.push('inject');
      build = BUILD_INFO.commit;
    },
    getTabUrl: async () => 'https://a.example.test/',
  };
  return { api, seen };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('content script build identity', () => {
  it('the content script answers a ping with its build (pageInfo does not carry it)', async () => {
    const c = new PageController(document);
    expect(await c.handle({ channel: 'bia', type: 'ping' })).toMatchObject({ ok: true, data: { build: BUILD_INFO.commit } });
    const info = (await c.handle({ channel: 'bia', type: 'pageInfo' })) as { data: Record<string, unknown> };
    expect(info.data.build).toBeUndefined();
  });

  it('a content script of this build is used as is', async () => {
    const f = fake();
    await new ContentBridge(f.api).ensureInjected(1);
    expect(f.seen).toEqual(['ping']);
  });

  it('a content script of another build, or one that reports none, is re-injected', async () => {
    for (const build of ['0123456789ab', null]) {
      const f = fake({ build });
      await new ContentBridge(f.api).ensureInjected(1);
      expect(f.seen).toEqual(['ping', 'inject', 'ping']);
    }
  });

  it('Live Test 05 regression: a worker of another build than content.js on disk re-injects once, not on every request', async () => {
    // The extension was rebuilt while a task kept the worker alive: the file on disk is newer than the worker.
    const disk = 'fedcba9876543210';
    const seen: string[] = [];
    let running: string | undefined = '0123456789ab'; // the page still runs an even older script
    const api: ChromeForBridge = {
      sendMessage: (_t, msg) => {
        const type = (msg as { type: string }).type;
        seen.push(type);
        return Promise.resolve(type === 'ping' ? info(running) : info());
      },
      executeScript: async () => {
        seen.push('inject');
        running = disk;
      },
      getTabUrl: async () => 'https://a.example.test/',
    };
    const bridge = new ContentBridge(api);
    await bridge.request(1, { type: 'snapshot' } as never, 1000);
    await bridge.request(1, { type: 'perform' } as never, 1000);
    await bridge.request(1, { type: 'snapshot' } as never, 1000);
    // One injection: the snapshot's element registry survives to the click.
    expect(seen.filter((x) => x === 'inject')).toHaveLength(1);
    expect(seen).toEqual(['ping', 'inject', 'ping', 'snapshot', 'ping', 'perform', 'ping', 'snapshot']);
    // A page that still runs the old script is replaced as before.
    running = '0123456789ab';
    await bridge.ensureInjected(1);
    expect(seen.filter((x) => x === 'inject')).toHaveLength(2);
  });

  it('a channel error re-injects at once', async () => {
    const f = fake({ pings: ['gone'] });
    await new ContentBridge(f.api).ensureInjected(1);
    expect(f.seen).toEqual(['ping', 'inject', 'ping']);
  });

  it('a ping timeout (busy page) is retried once with three times the timeout before re-injecting', async () => {
    vi.useFakeTimers();
    const answered = fake({ pings: ['hang', 'reply'] });
    const p1 = new ContentBridge(answered.api).ensureInjected(1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.contentPing + 10);
    await p1;
    expect(answered.seen).toEqual(['ping', 'ping']);

    const silent = fake({ pings: ['hang', 'hang', 'reply'] });
    const p2 = new ContentBridge(silent.api).ensureInjected(1);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.contentPing + 10);
    expect(silent.seen).toEqual(['ping', 'ping']);
    // The second ping waits three times as long.
    await vi.advanceTimersByTimeAsync(TIMEOUTS.contentPing * 2);
    expect(silent.seen).toEqual(['ping', 'ping']);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.contentPing + 10);
    await p2;
    expect(silent.seen).toEqual(['ping', 'ping', 'inject', 'ping']);
  });

  it('probe reports the build, a timeout, or absence', async () => {
    expect(await new ContentBridge(fake({ build: 'x1' }).api).probe(1)).toEqual({ state: 'ok', build: 'x1' });
    expect(await new ContentBridge(fake({ pings: ['gone'] }).api).probe(1)).toEqual({ state: 'absent' });
    expect(await new ContentBridge(fake().api).probe(1, 0, 10).then((p) => p.state)).toBe('ok');
    vi.useFakeTimers();
    const p = new ContentBridge(fake({ pings: ['hang'] }).api).probe(1, 0, 50);
    await vi.advanceTimersByTimeAsync(60);
    expect(await p).toEqual({ state: 'timeout' });
  });

  it('a build without content.js names the fix and is not retried', async () => {
    const f = fake({ pings: ['gone'] });
    const b = new ContentBridge({
      ...f.api,
      executeScript: async () => {
        throw new Error("Could not load file: 'content.js'.");
      },
    });
    await expect(b.ensureInjected(1)).rejects.toMatchObject({
      code: 'CONTENT_SCRIPT_UNAVAILABLE',
      retryable: false,
      message: 'The extension build is incomplete (content script missing): run npm run build and reload the extension.',
    });
  });
});

describe('element references after re-injection', () => {
  it('each content-script instance numbers refs from its own random base, so an old ref is unknown to a new instance', () => {
    const el = document.createElement('button');
    document.body.append(el);
    const first = new RefRegistry();
    const ref = first.refFor(el);
    expect(ref).toMatch(/^e\d+$/);
    expect(Number(ref.slice(1))).toBeGreaterThan(1000);
    // A new instance (re-injected script) does not know the old ref, even for elements it numbers itself.
    let collisions = 0;
    for (let i = 0; i < 20; i++) {
      const next = new RefRegistry();
      const others = Array.from({ length: 30 }, () => next.refFor(document.createElement('a')));
      if (others.includes(ref) || next.has(ref)) collisions++;
    }
    expect(collisions).toBeLessThanOrEqual(1);
    el.remove();
  });

  it('a start value gives fixed numbering for tests', () => {
    const r = new RefRegistry(0);
    expect(r.refFor(document.createElement('a'))).toBe('e1');
    expect(r.refFor(document.createElement('a'))).toBe('e2');
  });
});
