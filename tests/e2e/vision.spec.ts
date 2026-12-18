import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { ApprovalRequest, AuditEntry, TimelineEntry } from '../../src/shared/types/messages';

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

  test('the agent clicks a point on a canvas: approved with a preview, verified from the pixels', async ({ send, openFixture, panel }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: true } });
    // Autonomous mode: the point click still asks, because every point click does.
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/canvas.html');
    await page.bringToFront();

    // Tell the mock model where the red square's centre is, as a fraction of the viewport (= of the screenshot).
    const vp = page.viewportSize()!;
    const red = await page.evaluate(() => {
      const r = document.getElementById('board')!.getBoundingClientRect();
      return { x: r.left + 80, y: r.top + 80 };
    });
    await page.request.get(`${FIXTURE}/mock-vision/target?fx=${red.x / vp.width}&fy=${red.y / vp.height}`);

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'CANVAS: press the red square', tabId });
    const id = started.ok ? started.data.id : '';

    // The approval: what the agent says, what the page says is there, and a preview of where it lands.
    let approval: ApprovalRequest | undefined;
    await expect
      .poll(async () => {
        const r = await send<ApprovalRequest[]>({ type: 'getPendingApprovals' });
        approval = r.ok ? r.data[0] : undefined;
        return approval?.action.type;
      }, { timeout: 30_000 })
      .toBe('clickAt');
    expect(approval!.summary).toMatch(/^Click at \(\d+, \d+\): the red square on the canvas \[hits .* "canvas"\] on 127\.0\.0\.1$/);
    expect(approval!.reasons.join(' ')).toContain('a point the agent chose from a screenshot');
    expect(approval!.preview).toMatch(/^data:image\/png;base64,/);
    await expect(panel.getByTestId('approval-preview')).toBeVisible();
    await expect(panel.getByTestId('approval-point')).toContainText('the red square on the canvas');
    // Nothing happens before the user answers.
    expect(await page.evaluate(() => (window as unknown as { canvasHits: number }).canvasHits)).toBe(0);

    // The preview is centred on the point, which is on the red square.
    const centre = await page.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      return Array.from(g.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data.slice(0, 3));
    }, approval!.preview!);
    expect(centre[0]).toBeGreaterThan(180);
    expect(centre[1]).toBeLessThan(90);

    // Approve through the background (clicking in the panel tab would make it the active tab and stop the capture).
    await send({ type: 'resolveApproval', id: approval!.id, approved: true });
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');
    expect(await page.evaluate(() => (window as unknown as { canvasHits: number }).canvasHits)).toBe(1);

    // The page itself showed no change (canvas drawing is not DOM); the pixels around the point did.
    const task = await send<TaskRecord>({ type: 'getTask', id });
    const result = task.ok ? task.data.log.find((e) => e.kind === 'result' && e.outcome?.verification === 'verified') : undefined;
    expect(result?.text).toBeTruthy();
    const tl = await send<TimelineEntry[]>({ type: 'getTimeline' });
    const done = tl.ok ? tl.data.find((e) => e.phase === 'completed' && e.result?.action.type === 'clickAt') : undefined;
    expect(done?.result?.verification).toEqual({ status: 'verified', evidence: [expect.stringMatching(/^pixels around the point changed \(\d+% differ\)$/)] });
    const audit = await send<AuditEntry[]>({ type: 'getAuditLog' });
    const entry = audit.ok ? audit.data.find((e) => e.actionType === 'clickAt') : undefined;
    expect(entry).toMatchObject({ risk: 'sensitive', outcome: 'success', verification: 'verified' });
  });
});
