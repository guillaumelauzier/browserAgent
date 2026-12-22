import { expect, FIXTURE, FIXTURE_LOCALHOST, FIXTURE_OTHER, FIXTURE_OTHER_HOST, test } from './fixtures';
import type { TaskRecord } from '../../src/agent/types';
import type { PageSnapshot } from '../../src/shared/types/results';
import type { AuditEntry } from '../../src/shared/types/messages';

// frames.html (127.0.0.1) embeds: a same-origin form, a widget from localhost (granted in the
// e2e build) and an "ad" from the ungranted fixture origin.
test.describe('embedded frames (real extension, real Chromium)', () => {
  test('snapshots read the frames the user allowed, with frame refs and page coordinates; others say why not', async ({ exec, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/frames.html');
    await page.frameLocator('#ad').locator('#buy').waitFor();
    const r = await exec({ type: 'snapshot', tabId });
    expect(r.success).toBe(true);
    const snap = r.result as PageSnapshot;
    expect(snap.frames.map((f) => [new URL(f.src).host, f.access])).toEqual([
      [new URL(FIXTURE).host, 'read'],
      [new URL(FIXTURE_LOCALHOST).host, 'read'],
      [new URL(FIXTURE_OTHER).host, 'no_permission'],
    ]);
    expect(snap.frames[2]!.reason).toBe(`Access to ${new URL(FIXTURE_OTHER).host} has not been granted.`);

    const like = snap.elements.find((e) => e.name === 'Like')!;
    expect(like.ref).toMatch(/^f\d+:e\d+$/);
    expect(like.ref.split(':')[0]).toBe(snap.frames[1]!.ref);
    // Its box is in page coordinates (the frame's border and padding included): a real mouse
    // click at its centre lands on the button. (Playwright's own boundingBox for elements in
    // frames leaves out the iframe's border and padding, so it is not used as the reference.)
    await page.mouse.click(like.box.x + like.box.width / 2, like.box.y + like.box.height / 2);
    await expect(page.frameLocator('#widget').locator('#likes')).toHaveText('Liked');
    // The same-origin form's password field is known (so screenshots can mask it), never its value.
    const pw = snap.elements.find((e) => e.sensitiveField === 'password')!;
    expect(pw.ref).toMatch(/^f\d+:e\d+$/);
    expect(pw.value).toBeUndefined();
    expect(snap.sensitive?.some((s) => Math.abs(s.box.x - pw.box.x) <= 1)).toBe(true);
    // Nothing from the frame the user did not allow.
    expect(snap.elements.find((e) => e.name === 'Buy now')).toBeUndefined();

    // The panel offers access to that frame's site (granting needs the user's click).
    await page.bringToFront();
    await expect(panel.getByTestId('frame-access-banner')).toContainText(FIXTURE_OTHER_HOST, { timeout: 10_000 });
  });

  test('acts inside frames by frame ref, with policy, and refuses refs once the frame navigated', async ({ exec, send, openFixture }) => {
    const { page, tabId } = await openFixture('/frames.html');
    await page.frameLocator('#widget').locator('#like').waitFor();
    const snap = (await exec({ type: 'snapshot', tabId })).result as PageSnapshot;
    const ref = (name: string) => snap.elements.find((e) => e.name === name)!.ref;

    // A cross-origin frame the user allowed.
    const like = await exec({ type: 'click', tabId, target: { ref: ref('Like') } }, 'agent');
    expect(like).toMatchObject({ success: true, verification: { status: 'verified' }, target: { ref: ref('Like'), name: 'Like' } });
    await expect(page.frameLocator('#widget').locator('#likes')).toHaveText('Liked');

    // The same-origin form: typing works, except into its password field.
    const name = await exec({ type: 'type', tabId, target: { ref: ref('Name') }, text: 'Ada' }, 'agent');
    expect(name).toMatchObject({ success: true, verification: { status: 'verified' } });
    await expect(page.frameLocator('#form').locator('#name')).toHaveValue('Ada');
    const pw = await exec({ type: 'type', tabId, target: { ref: snap.elements.find((e) => e.sensitiveField === 'password')!.ref }, text: 'x' }, 'agent');
    expect(pw).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED' } });

    // The audit names the frame's site, not the page's.
    const audit = await send<AuditEntry[]>({ type: 'getAuditLog' });
    expect(audit.ok && audit.data.find((e) => e.actionType === 'click' && e.outcome === 'success')?.origin).toBe(FIXTURE_LOCALHOST);

    // The widget frame reloads: its refs now belong to a different document.
    await page.evaluate((url) => {
      (document.getElementById('widget') as HTMLIFrameElement).src = url;
    }, `${FIXTURE_LOCALHOST}/frame-widget.html?v=2`);
    await page.frameLocator('#widget').locator('#like').waitFor();
    await expect.poll(() => page.frames().some((f) => f.url().endsWith('?v=2'))).toBe(true);
    const stale = await exec({ type: 'click', tabId, target: { ref: ref('Like') } }, 'agent');
    expect(stale).toMatchObject({ success: false, error: { code: 'STALE_REF', message: expect.stringMatching(/changed since it was read/) } });
    await expect(page.frameLocator('#widget').locator('#likes')).toHaveText('');
  });

  test('the agent clicks inside a cross-origin frame by its frame ref', async ({ send, openFixture }) => {
    await send({ type: 'updateProvider', patch: { baseUrl: `${FIXTURE}/v1`, model: 'mock-model', apiKey: 'test-key-0000' } });
    await send({ type: 'updateSettings', patch: { privacy: { allowExternalModelText: true }, executionMode: 'autonomous' } });
    const { page, tabId } = await openFixture('/frames.html');
    await page.frameLocator('#widget').locator('#like').waitFor();
    const started = await send<TaskRecord>({ type: 'startTask', instruction: 'FRAMES: like the post', tabId });
    const id = started.ok ? started.data.id : '';
    await expect
      .poll(async () => {
        const r = await send<TaskRecord>({ type: 'getTask', id });
        return r.ok ? r.data.status : 'error';
      }, { timeout: 30_000 })
      .toBe('completed');
    await expect(page.frameLocator('#widget').locator('#likes')).toHaveText('Liked');
  });
});
