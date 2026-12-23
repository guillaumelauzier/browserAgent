import { resolve } from 'node:path';
import type { CDPSession, Page } from '@playwright/test';
import { build } from 'vite';
import type { PageMeasure, VisualBrowserPort, VisualConfig } from '../../../../src/qa/visual/types';

/** One self-contained script from a source file; its exports land on `window[name]`. */
export async function bundle(entry: string, name: string): Promise<string> {
  const out = await build({
    configFile: false, logLevel: 'silent', publicDir: false,
    define: { __BIA_BUILD_INFO__: JSON.stringify({ version: '0', commit: 'test', dirty: false }), 'process.env.NODE_ENV': '"test"' },
    build: { write: false, minify: false, target: 'chrome116', lib: { entry: resolve(import.meta.dirname, '../../../..', entry), name, formats: ['iife'], fileName: name } },
  });
  const first = (Array.isArray(out) ? out[0]! : out) as { output: { code?: string }[] };
  return `${first.output[0]!.code!}\n;globalThis.${name} = ${name};`;
}

/** Drives a Playwright page, including the settings the extension cannot change. Browser zoom is emulated the way Chrome lays it out: a smaller CSS viewport and a larger pixel ratio. */
export class PlaywrightPort implements VisualBrowserPort {
  private constructor(private readonly page: Page, private readonly cdp: CDPSession, private readonly script: string) {}
  captures = 0;

  static async open(page: Page, script: string): Promise<PlaywrightPort> {
    return new PlaywrightPort(page, await page.context().newCDPSession(page), script);
  }

  async url() { return this.page.url(); }

  async configure(c: VisualConfig) {
    const zoom = c.zoom ?? 1;
    await this.page.emulateMedia({ colorScheme: c.colorScheme ?? 'light', reducedMotion: c.reducedMotion ? 'reduce' : 'no-preference' });
    await this.cdp.send('Emulation.setDeviceMetricsOverride', { width: Math.round(c.width / zoom), height: Math.round(c.height / zoom), deviceScaleFactor: (c.dpr ?? 1) * zoom, mobile: false });
    await this.page.reload();
    if (c.longStrings) {
      await this.page.evaluate(() => {
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        const nodes: Text[] = [];
        while (walk.nextNode()) if (walk.currentNode.nodeValue!.trim() && !/SCRIPT|STYLE/.test(walk.currentNode.parentElement!.tagName)) nodes.push(walk.currentNode as Text);
        // About 60% longer, as German or Finnish labels often are.
        for (const n of nodes) { const t = n.nodeValue!.trim(); n.nodeValue = `${t} ${'überaus lange '.repeat(40).slice(0, Math.max(6, Math.round(t.length * 0.6)))}`; }
      });
    }
    return { ok: true as const };
  }

  async measure(options: Parameters<VisualBrowserPort['measure']>[0]): Promise<PageMeasure> {
    if (!(await this.page.evaluate(() => 'BiaMeasure' in globalThis))) await this.page.evaluate(this.script);
    return this.page.evaluate((o) => (globalThis as unknown as { BiaMeasure: { measurePage(d: Document, o: unknown): Promise<PageMeasure> } }).BiaMeasure.measurePage(document, o), options);
  }

  async scrollTo(y: number) { await this.page.evaluate((to) => window.scrollTo({ top: to, behavior: 'instant' }), y); }

  async capture() {
    this.captures++;
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'png' });
    return `data:image/png;base64,${data}`;
  }
}
