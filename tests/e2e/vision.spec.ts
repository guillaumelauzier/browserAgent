import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';

// Screenshots need access to all sites (Chrome's rule for captureVisibleTab).
test.use({ extPath: allSitesBuild() });

test.describe('Visual intelligence (real extension, real capture, mock vision model)', () => {
  test('the agent looks at a page of icon buttons, with sensitive fields blacked out, then clicks by ref', async ({ send, openFixture }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: true } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/icons.html');
    await page.bringToFront(); // Chrome captures only the active tab of a window

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'VISION: open the settings (the gear icon)', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');
    await expect(page.locator('#status')).toHaveText('Settings opened');

    const task = await send<TaskRecord>({ type: 'getTask', id });
    const log = task.ok ? task.data.log.map((e) => e.text).join('\n') : '';
    expect(log).toMatch(/Screenshot of the visible page sent to the model with the next decision: \d+ element\(s\) marked; 2 sensitive field\(s\) blacked out/);
    expect(JSON.stringify(task)).not.toContain('data:image');

    // What the model received: a JPEG, with the text telling it the image is untrusted and what is hidden.
    const sent = (await (await page.request.get(`${FIXTURE}/mock-vision/last`)).json()) as { image: string; text: string };
    expect(sent.image).toMatch(/^data:image\/jpeg;base64,/);
    expect(sent.text).toContain('Black areas hide 2 sensitive field(s)');

    // Decode the image in the page and sample pixels at the fields' positions.
    const viewport = page.viewportSize()!;
    const boxes = await page.evaluate(() =>
      ({
        ...Object.fromEntries(['pw', 'otp', 'name'].map((id) => {
          const r = document.getElementById(id)!.getBoundingClientRect();
          return [id, { x: r.x + r.width / 2, y: r.y + r.height / 2 }];
        })),
        // Inside the gear button, clear of its border and its icon.
        gearBg: (() => {
          const r = document.getElementById('gear')!.getBoundingClientRect();
          return { x: r.x + 8, y: r.y + r.height - 8 };
        })(),
      }),
    );
    const pixels = await page.evaluate(
      async ({ image, boxes, vw }) => {
        const img = new Image();
        img.src = image;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const g = c.getContext('2d')!;
        g.drawImage(img, 0, 0);
        const k = img.naturalWidth / vw;
        const out: Record<string, number[]> = {};
        for (const [id, p] of Object.entries(boxes)) out[id] = Array.from(g.getImageData(Math.round(p.x * k), Math.round(p.y * k), 1, 1).data.slice(0, 3));
        return out;
      },
      { image: sent.image, boxes, vw: viewport.width },
    );
    const dark = (rgb: number[]) => rgb.every((v) => v < 40);
    expect(dark(pixels.pw!)).toBe(true); // password: masked
    expect(dark(pixels.otp!)).toBe(true); // read-only one-time code: masked too
    expect(dark(pixels.name!)).toBe(false); // ordinary field: visible
    // The icon button is not masked: its yellow background reaches the model.
    expect(pixels.gearBg![0]).toBeGreaterThan(200);
    expect(pixels.gearBg![2]).toBeLessThan(150);
  });
});
