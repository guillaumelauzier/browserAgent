import { allSitesBuild, expect, FIXTURE, FIXTURE_LOCALHOST, FIXTURE_OTHER, FIXTURE_OTHER_HOST, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { PageSnapshot } from '../../src/shared/types/results';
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

    // The gear button has neither a label nor an icon hint the policy can read, so even in
    // autonomous mode the click asks first (#25). Nothing happens on the page before approval.
    let approval: ApprovalRequest | undefined;
    await expect
      .poll(async () => {
        const r = await send<ApprovalRequest[]>({ type: 'getPendingApprovals' });
        approval = r.ok ? r.data[0] : undefined;
        return approval?.action.type;
      }, { timeout: 30_000 })
      .toBe('click');
    expect(approval!.reasons.join(' ')).toContain('no label or icon the agent can check');
    await expect(page.locator('#status')).toHaveText('');
    // Approve through the background (clicking in the panel tab would make it the active tab and stop the capture).
    await send({ type: 'resolveApproval', id: approval!.id, approved: true });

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

  test('screenshot consent is bound to the provider origin it was given for (#15)', async ({ send, openFixture }) => {
    // Consent recorded by the background for the provider at 127.0.0.1…
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: true } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous' } });
    // …then the provider moves to another origin (the same mock server, reached as localhost).
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE_LOCALHOST}/v1`, apiKey: 'test-key-0000' } });
    const { page, tabId } = await openFixture('/icons.html');
    await page.bringToFront();

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'VISION: open the settings (the gear icon)', tabId });
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('awaiting_user');
    const task = await send<TaskRecord>({ type: 'getTask', id });
    const log = task.ok ? task.data.log.map((e) => e.text).join('\n') : '';
    // look_at_page was never offered, so no screenshot was taken or sent, and nothing was clicked.
    expect(log).toContain('look_at_page not offered');
    expect(log).not.toContain('Screenshot of the visible page sent');
    await expect(page.locator('#status')).toHaveText('');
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

  test('a visual check: the model judges a canvas from its screenshot, and the panel shows what it saw', async ({ send, openFixture, panel }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: true } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/canvas.html');
    await panel.getByRole('tab', { name: 'Agent' }).click();
    await page.bringToFront();

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'SEECANVAS: check that the red square is drawn', tabId });
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');

    // Logged as the model's reading of the image, not as a page verification.
    const task = await send<TaskRecord>({ type: 'getTask', id });
    const visual = task.ok ? task.data.log.filter((e) => e.visual) : [];
    expect(visual.map((e) => e.text)).toEqual([expect.stringMatching(/^Step done \(visual check, judged from the screenshot of http:\/\/127\.0\.0\.1:\d+\/canvas\.html\): A red square/)]);
    // The image is never stored with the task.
    expect(JSON.stringify(task)).not.toContain('data:image');

    // The panel shows the badge, and on request the exact image the model received (kept in memory only).
    await expect(panel.getByTestId('visual-check')).toBeVisible({ timeout: 10_000 });
    await panel.getByTestId('show-look').click();
    const img = panel.getByTestId('look-view').locator('img');
    await expect(img).toBeVisible();
    const sent = (await (await page.request.get(`${FIXTURE}/mock-vision/last`)).json()) as { image: string };
    expect(await img.getAttribute('src')).toBe(sent.image);

    // Withdrawing screenshot consent drops it.
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelScreenshots: false } } });
    const gone = await send<unknown>({ type: 'getLastLook', taskId: id });
    expect(gone).toEqual({ ok: true, data: null });
  });

  test('frames in a screenshot: read frames are shown with their fields masked; frames not read are blacked out', async ({ send, exec, openFixture }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: true } });
    // The "ad" frame's site is on the blocklist, so it is not read.
    await send({
      type: 'updateSettings',
      patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous', domainPolicy: { mode: 'open', allow: [], block: [FIXTURE_OTHER_HOST] } },
    });
    const { page, tabId } = await openFixture('/frames.html');
    await page.frameLocator('#ad').locator('#buy').waitFor();
    await page.frameLocator('#widget').locator('#like').waitFor();
    await page.bringToFront();

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'FRAMELOOK: look at the frames', tabId });
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');

    const sent = (await (await page.request.get(`${FIXTURE}/mock-vision/last`)).json()) as { image: string; text: string };
    expect(sent.text).toContain('Black areas hide 1 sensitive field(s) and 1 embedded frame(s)');
    expect(sent.text).toMatch(/\[f\d+:e\d+\] button "Like"/);
    expect(sent.text).toContain(`frame ${FIXTURE_OTHER}/frame-ad.html: not readable: the user's site rules forbid it`);

    // Where things are, in page coordinates, from the agent's own snapshot.
    const snap = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    const centre = (b: { x: number; y: number; width: number; height: number }) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
    const pw = snap.elements.find((e) => e.sensitiveField === 'password')!;
    const name = snap.elements.find((e) => e.name === 'Name')!;
    const like = snap.elements.find((e) => e.name === 'Like')!;
    const ad = snap.frames.find((f) => f.access === 'blocked')!;
    const points = { pw: centre(pw.box), name: centre(name.box), like: { x: like.box.x + 6, y: like.box.y + like.box.height - 6 }, ad: { x: ad.box.x + 200, y: ad.box.y + 10 } };
    const vw = page.viewportSize()!.width;
    const pixels = await page.evaluate(
      async ({ image, points, vw }) => {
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
        for (const [id, p] of Object.entries(points)) out[id] = Array.from(g.getImageData(Math.round(p.x * k), Math.round(p.y * k), 1, 1).data.slice(0, 3));
        return out;
      },
      { image: sent.image, points, vw },
    );
    const dark = (rgb: number[]) => rgb.every((v) => v < 40);
    expect(dark(pixels.pw!)).toBe(true); // password inside a same-origin frame: masked
    expect(dark(pixels.name!)).toBe(false); // ordinary field in that frame: visible
    expect(pixels.like![0]).toBeGreaterThan(200); // the cross-origin widget the user allowed: visible (yellow)
    expect(pixels.like![2]).toBeLessThan(150);
    expect(dark(pixels.ad!)).toBe(true); // the blocked frame: blacked out (it is blue on the page)
  });
});
