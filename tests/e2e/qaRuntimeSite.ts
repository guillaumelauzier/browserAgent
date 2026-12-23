/** The synthetic site for the runtime checks (#352), and the bundle that drives them in the real extension page. */
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { build } from 'vite';
import type { RawObservation } from '../../src/qa/findings/contract';
import type { RuntimeCheckInput, RuntimeCheckResult } from '../../src/qa/runtime/runCheck';

const FIXTURES = resolve(import.meta.dirname, '../fixtures/qa-runtime');
const file = (name: string) => readFileSync(resolve(FIXTURES, name));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="olive"/><circle cx="90" cy="90" r="60" fill="gold"/></svg>';
const PLAIN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"><rect width="8" height="9" fill="purple"/></svg>';
const VTT = 'WEBVTT\n\n00:00.000 --> 00:06.000\nA test pattern.\n';

export interface Site {
  url: string;
  /** Added before every file of the page. A delay in this server, not a throttled network. */
  delay(ms: number): void;
  close(): Promise<void>;
}

export async function startSite(): Promise<Site> {
  let delayMs = 0;
  const assets: Record<string, [string, Buffer | string]> = {
    '/assets/box.ttf': ['font/ttf', file('box.ttf')],
    '/assets/clip.webm': ['video/webm', file('clip.webm')],
    '/assets/clip.vtt': ['text/vtt', VTT],
    '/assets/photo.svg': ['image/svg+xml', SVG],
    '/assets/plain.svg': ['image/svg+xml', PLAIN_SVG],
  };
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://site.example.test').pathname;
    if (!path.startsWith('/assets/')) {
      const html = path.endsWith('.html') ? file(path.slice(1).replace(/[^\w.-]/g, '')) : undefined;
      return void res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' }).end(html);
    }
    setTimeout(() => {
      if (path === '/assets/stall.webm') {
        // Announces the whole file, sends the first part and then nothing more.
        const clip = file('clip.webm');
        res.writeHead(200, { 'content-type': 'video/webm', 'content-length': clip.length });
        res.write(clip.subarray(0, Math.round(clip.length / 3)));
        return;
      }
      const asset = assets[path];
      if (!asset) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': asset[0], 'cache-control': 'max-age=3600' }).end(asset[1]);
    }, delayMs);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    delay: (ms) => void (delayMs = ms),
    close: () => {
      server.closeAllConnections();
      return new Promise((done) => server.close(() => done()));
    },
  };
}

let bundle: Promise<string> | undefined;
/** The same modules, minified for the same target as the extension, so the injected function is tested as it would ship. */
export function runtimeBundle(): Promise<string> {
  return (bundle ??= build({
    configFile: false,
    logLevel: 'error',
    build: { write: false, minify: true, target: 'chrome116', lib: { entry: resolve(import.meta.dirname, 'qaRuntimeEntry.ts'), formats: ['iife'], name: 'qaRuntimeBundle' } },
  }).then((out) => {
    const first = (Array.isArray(out) ? out[0]! : out) as { output: { code?: string }[] };
    return first.output[0]!.code!;
  }));
}

interface Bridge {
  check(input: RuntimeCheckInput): Promise<RuntimeCheckResult>;
  cancel(): void;
  findings(raw: RawObservation[]): Promise<string>;
}

/** Loads the runtime modules into the extension page. */
export const loadRuntime = async (panel: Page) => void (await panel.evaluate(await runtimeBundle()));

export type CheckInput = Omit<RuntimeCheckInput, 'tabId' | 'signal'>;
export const check = (panel: Page, tabId: number, input: CheckInput): Promise<RuntimeCheckResult> =>
  panel.evaluate(({ tabId: id, input: i }) => (globalThis as unknown as { qaRuntime: Bridge }).qaRuntime.check({ ...i, tabId: id }), { tabId, input });
export const cancelCheck = (panel: Page) => panel.evaluate(() => (globalThis as unknown as { qaRuntime: Bridge }).qaRuntime.cancel());
export const findingsJson = (panel: Page, raw: RawObservation[]) => panel.evaluate((r) => (globalThis as unknown as { qaRuntime: Bridge }).qaRuntime.findings(r), raw);

/** Chrome can report the new address of a tab slightly after the page has committed. */
export const tabIdOf = (panel: Page, url: string): Promise<number> =>
  panel.evaluate(async (u) => {
    for (let i = 0; i < 100; i++) {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === u);
      if (tab?.id !== undefined) return tab.id;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('The fixture tab was not found.');
  }, url);
