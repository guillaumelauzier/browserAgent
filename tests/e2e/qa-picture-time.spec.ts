import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from './fixtures';
import type { CapabilityOverview, CapabilityRunView } from '../../src/capabilities/types';
import type { ProjectProfile } from '../../src/projects/types';

/** The owner's time limit for pictures (#352, #371): real loads in Chromium with the installed extension, pictures the browser may store. */
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="teal"/></svg>';
/** How long the server holds the picture of each page, per request; the last one repeats. */
const DELAYS: Record<string, number[]> = { quick: [0], slow: [900], once: [900, 0] };

test('a picture that is slow each time is found; one that was slow once, or is stored, is not taken for it', async ({ context, panel, send }) => {
  test.setTimeout(120_000);
  const asked: Record<string, number> = {};
  const server = createServer((req, res) => {
    const [, name = '', file] = req.url!.split('/');
    if (!(name in DELAYS)) return void res.writeHead(404).end();
    if (file !== 'picture.svg') return void res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!DOCTYPE html><html lang="en"><title>${name}</title><h1>${name}</h1><img src="/${name}/picture.svg" width="320" height="200" alt="A teal field">`);
    const n = asked[name] = (asked[name] ?? 0) + 1;
    const delays = DELAYS[name]!;
    setTimeout(() => res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'max-age=3600' }).end(SVG), delays[Math.min(n, delays.length) - 1]);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const saved = await send<ProjectProfile>({
      type: 'projectSave', active: true,
      config: {
        name: 'Synthetic pictures', roles: [], icp: [], worksheets: [], limits: { maxPages: 40, maxActions: 80, maxMinutes: 10, maxModelCalls: 0 },
        environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin }], excludedPaths: [], allow: ['observe', 'navigate'] }],
      },
    });
    if (!saved.ok) throw new Error(saved.error.message);
    const page = await context.newPage();
    await page.goto(`${origin}/quick/`);
    await page.bringToFront();
    const tabId = await panel.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)!.id!, page.url());
    const run = async (name: string, pictureSeconds?: number): Promise<CapabilityRunView> => {
      const review = await send<{ preview: { plan: { id: string; digest: string } } }>({ type: 'capabilityReview', capability: 'quick_smoke', projectId: saved.data.id, environmentId: 'test', startUrls: [`${origin}/${name}/`], settings: { watchSeconds: 1, ...(pictureSeconds && { pictureSeconds }) } });
      if (!review.ok) throw new Error(review.error.message);
      const { id: planId, digest } = review.data.preview.plan;
      const started = await send({ type: 'capabilityStart', planId, digest, tabId });
      if (!started.ok) throw new Error(started.error.message);
      let view: CapabilityRunView | undefined;
      await expect.poll(async () => {
        const o = await send<CapabilityOverview>({ type: 'capabilityOverview' });
        view = o.ok ? o.data.runs.find((r) => r.planId === planId) : undefined;
        return view?.status === 'finished' && !!view.report;
      }, { timeout: 30_000 }).toBe(true);
      return view!;
    };
    const slow = (v: CapabilityRunView) => v.defects.filter((d) => d.title === 'Picture loads slowly').length;
    const fresh = (name: string) => { asked[name] = 0; };

    // Stored by the visit above, so it is fetched once more to be timed.
    fresh('quick');
    expect(slow(await run('quick', 0.5))).toBe(0);
    expect(asked.quick).toBe(1);

    expect(slow(await run('slow'))).toBe(0);
    // Now the browser has it stored: only loads without the store show the time.
    fresh('slow');
    expect(slow(await run('slow', 0.5))).toBe(1);
    expect(asked.slow).toBe(2);

    fresh('once');
    expect(slow(await run('once', 0.5))).toBe(0);
    expect(asked.once).toBe(3);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
