import { allSitesBuild, expect, FIXTURE, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { ApprovalRequest } from '../../src/shared/types/messages';

// Screenshots need access to all sites (Chrome's rule for captureVisibleTab).
test.use({ extPath: allSitesBuild() });

const offscreenDocs = (panel: import('@playwright/test').Page) =>
  panel.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).map((c) => c.documentUrl));

test.describe('Local OCR (real extension, bundled Tesseract.js, mock text model) (#3)', () => {
  test('with local OCR consent off, click_text is not offered and no OCR runs', async ({ send, openFixture, panel }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: false } });
    // Screenshot sharing on, local OCR off (the default): the two consents are separate.
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/ocr.html');
    await page.bringToFront();

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'OCRTEXT: press Pay on the drawing', tabId });
    expect(started.ok).toBe(true);
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('awaiting_user');
    const task = await send<TaskRecord>({ type: 'getTask', id });
    const log = task.ok ? task.data.log.map((e) => e.text).join('\n') : '';
    expect(log).toContain('click_text not offered');
    expect(log).not.toContain('Local OCR');
    // No offscreen document (the OCR engine's host) was ever created, and nothing was clicked.
    expect(await offscreenDocs(panel)).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { payHits: number }).payHits)).toBe(0);
    await expect(page.locator('#status')).toHaveText('');
  });

  test('with local OCR on, the agent finds "Pay" drawn on a canvas on this device and clicks it after approval', async ({ send, openFixture, panel }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000', supportsVision: false } });
    // Screenshot sharing stays off: local OCR does not need it.
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true, allowExternalModelScreenshots: false, allowLocalOcr: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/ocr.html');
    await page.bringToFront();
    expect(await offscreenDocs(panel)).toEqual([]);

    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'OCRTEXT: press Pay on the drawing', tabId });
    const id = started.ok ? started.data.id : '';

    // The text is on a canvas, so the target is a point: every point click asks first, even in autonomous mode.
    let approval: ApprovalRequest | undefined;
    await expect
      .poll(async () => {
        const r = await send<ApprovalRequest[]>({ type: 'getPendingApprovals' });
        approval = r.ok ? r.data[0] : undefined;
        if (!approval) {
          const t = await send<TaskRecord>({ type: 'getTask', id });
          if (t.ok && t.data.status !== 'running') return `task ${t.data.status}: ${t.data.log.map((e) => e.text).join(' | ').slice(-600)}`;
        }
        return approval?.action.type;
      }, { timeout: 60_000 })
      .toBe('clickAt');
    expect(approval!.summary).toMatch(/^Click at \(\d+, \d+\): Pay \[hits .* "canvas"\]/);
    // The engine ran in the offscreen document, inside the extension.
    expect((await offscreenDocs(panel)).map((u) => new URL(u!).pathname)).toEqual(['/offscreen/ocr.html']);
    expect(await page.evaluate(() => (window as unknown as { payHits: number }).payHits)).toBe(0);

    await send({ type: 'resolveApproval', id: approval!.id, approved: true });
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');
    expect(await page.evaluate(() => (window as unknown as { payHits: number }).payHits)).toBe(1);
    await expect(page.locator('#status')).toHaveText('Synthetic payment sent');

    const task = await send<TaskRecord>({ type: 'getTask', id });
    const log = task.ok ? task.data.log.map((e) => e.text).join('\n') : '';
    expect(log).toMatch(/Local OCR \(tesseract\.js 7\.0\.0, on this device; the screenshot was not sent anywhere\): \d+ text item\(s\) read, 1 match\(es\)/);
    expect(JSON.stringify(task)).not.toContain('data:image');
  });
});
