/**
 * Live Test 05 regression benchmark: content-script injections per request when the worker and content.js on
 * disk report different builds (the extension was rebuilt while a task kept the worker alive). Before the fix,
 * every request re-injected (one injection per request, and every ref from a snapshot unknown at the click);
 * after, one injection in all. `npm run bench:bridge`. Fake chrome APIs; not a live measurement.
 */
import { describe, expect, it } from 'vitest';
import { ContentBridge, type ChromeForBridge } from '../../src/browser/content-bridge/ContentBridge';
import { BUILD_INFO } from '../../src/shared/buildInfo';

const REQUESTS = 200;

function bridge(disk: string) {
  let running: string | undefined = '0123456789ab';
  let injections = 0;
  const api: ChromeForBridge = {
    sendMessage: (_t, msg) => Promise.resolve({ ok: true, data: { url: 'https://a.example.test/', title: '', readyState: 'complete', documentId: 'd', ...((msg as { type: string }).type === 'ping' && running !== undefined && { build: running }) } }),
    executeScript: async () => {
      injections++;
      running = disk;
    },
    getTabUrl: async () => 'https://a.example.test/',
  };
  return { b: new ContentBridge(api), injections: () => injections };
}

describe('content bridge: injections per request (Live Test 05 regression)', () => {
  it('a mismatched build on disk is injected once, not once per request', async () => {
    const rows: string[] = [];
    for (const [name, disk] of [['same build on disk', BUILD_INFO.commit], ['other build on disk', 'f'.repeat(40)]] as const) {
      const f = bridge(disk);
      const t0 = performance.now();
      for (let i = 0; i < REQUESTS; i++) await f.b.request(1, { type: i % 2 ? 'perform' : 'snapshot' } as never, 1000);
      const ms = performance.now() - t0;
      expect(f.injections()).toBe(1);
      rows.push(`${name.padEnd(20)} ${REQUESTS} requests: ${f.injections()} injection(s); ${(ms / REQUESTS).toFixed(3)} ms per request (before the fix: ${disk === BUILD_INFO.commit ? 1 : REQUESTS} injections)`);
    }
    console.log(`\nContent bridge (fakes; not a live measurement)\n${rows.join('\n')}\n`);
  });
});
