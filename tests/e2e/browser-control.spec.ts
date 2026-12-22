import { expect, FIXTURE, test } from './fixtures';
import type { PageSnapshot } from '../../src/shared/types/results';

test.describe('browser control (real extension, real Chromium)', () => {
  test('service worker boots and the side panel renders', async ({ panel }) => {
    await expect(panel.getByText('Browser Agent')).toBeVisible();
    await expect(panel.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
  });

  test('snapshot lists interactive elements with roles, names and refs', async ({ exec, openFixture }) => {
    const { tabId } = await openFixture('/index.html');
    const r = await exec({ type: 'snapshot', tabId });
    expect(r.success).toBe(true);
    const snap = r.result as PageSnapshot;
    const byName = (n: string) => snap.elements.find((e) => e.name === n);
    expect(byName('Increment')).toMatchObject({ role: 'button', ref: expect.stringMatching(/^e\d+$/) });
    expect(byName('Contact')).toMatchObject({ role: 'link' });
    expect(byName('Full name')).toMatchObject({ role: 'textbox', editable: true });
    expect(snap.elements.find((e) => e.sensitiveField === 'password')?.value).toBeUndefined();
  });

  test('click is executed and verified by observed DOM change', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    const r = await exec({ type: 'click', tabId, target: { role: 'button', name: 'Increment' } });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified' } });
    await expect(page.locator('#count')).toHaveText('1');

    const noop = await exec({ type: 'click', tabId, target: { name: 'Does nothing' } });
    expect(noop).toMatchObject({ success: true, verification: { status: 'no_observable_change' } });
  });

  test('typing works on a React-style controlled input and is verified', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    const r = await exec({ type: 'type', tabId, target: { label: 'Full name' }, text: 'Ada Lovelace' });
    expect(r).toMatchObject({ success: true, verification: { status: 'verified' } });
    await expect(page.locator('#echo')).toHaveText('Hello, Ada Lovelace');
  });

  test('ambiguous targets are refused, nth disambiguates', async ({ exec, openFixture }) => {
    const { tabId } = await openFixture('/index.html');
    const r = await exec({ type: 'click', tabId, target: { role: 'button', name: 'Save' } });
    expect(r.error?.code).toBe('AMBIGUOUS_TARGET');
    const ok = await exec({ type: 'click', tabId, target: { role: 'button', name: 'Save', nth: 1 } });
    expect(ok.success).toBe(true);
  });

  test('select, checkbox, scroll and text extraction', async ({ exec, send, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    expect((await exec({ type: 'select', tabId, target: { label: 'Country' }, value: 'France' })).verification.status).toBe('verified');
    await expect(page.locator('#country')).toHaveValue('fr');
    // "Subscribe to newsletter" is a consequential label (#25): checking it waits for approval, like a
    // click on a "Subscribe" button (#46 audit F4). Approve it.
    const checking = exec({ type: 'check', tabId, target: { role: 'checkbox', name: 'Subscribe' }, checked: true });
    await expect.poll(async () => ((await send<{ id: string }[]>({ type: 'getPendingApprovals' })) as { ok: true; data: { id: string }[] }).data.length).toBe(1);
    const pending = (await send<{ id: string }[]>({ type: 'getPendingApprovals' })) as { ok: true; data: { id: string }[] };
    await send({ type: 'resolveApproval', id: pending.data[0]!.id, approved: true });
    expect((await checking).verification.status).toBe('verified');
    await expect(page.locator('#news')).toBeChecked();

    const down = await exec({ type: 'scroll', tabId, direction: 'down' });
    expect(down.verification.status).toBe('verified');
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(100);
    const toFooter = await exec({ type: 'scroll', tabId, target: { text: 'End of page' } });
    expect(toFooter.verification.status).toBe('verified');

    const text = await exec({ type: 'extractText', tabId, target: { text: 'Count:' } });
    expect(text.success).toBe(true);
  });

  test('navigation, link clicks across pages, back and forward', async ({ exec, openFixture }) => {
    const { tabId } = await openFixture('/index.html');
    const click = await exec({ type: 'click', tabId, target: { role: 'link', name: 'Contact' } });
    expect(click).toMatchObject({ success: true, verification: { status: 'verified' } });
    const wait = await exec({ type: 'waitFor', tabId, condition: { kind: 'text', text: 'Contact us' } });
    expect(wait.success).toBe(true);
    const text = await exec({ type: 'extractText', tabId });
    expect((text.result as { text: string }).text).toContain('hello@acme.test');

    // Back after an agent click must return to the previous page, not skip it
    // (chrome.tabs.goBack would, because synthetic clicks carry no user activation).
    const backHome = await exec({ type: 'back', tabId });
    expect((backHome.result as { url: string }).url).toBe(`${FIXTURE}/index.html`);

    expect((await exec({ type: 'navigate', tabId, url: `${FIXTURE}/results.html?q=x` })).success).toBe(true);
    const nav = await exec({ type: 'navigate', tabId, url: `${FIXTURE}/contact.html` });
    expect(nav).toMatchObject({ success: true, verification: { status: 'verified' } });
    const back = await exec({ type: 'back', tabId });
    expect(back).toMatchObject({ success: true, verification: { status: 'verified' } });
    expect((back.result as { url: string }).url).toBe(`${FIXTURE}/results.html?q=x`);
    const fwd = await exec({ type: 'forward', tabId });
    expect((fwd.result as { url: string }).url).toBe(`${FIXTURE}/contact.html`);
    const reload = await exec({ type: 'reload', tabId });
    expect(reload).toMatchObject({ success: true, verification: { status: 'verified' } });
  });

  test('a wait started while a slow page is still loading continues on the new page', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    // The old document stays alive (and receives the wait) until the slow response arrives and replaces it.
    await page.route('**/contact.html', async (route) => {
      await new Promise((r) => setTimeout(r, 1_500));
      await route.continue();
    });
    expect((await exec({ type: 'click', tabId, target: { role: 'link', name: 'Contact' } })).success).toBe(true);
    expect(page.url()).toBe(`${FIXTURE}/index.html`);
    const wait = await exec({ type: 'waitFor', tabId, condition: { kind: 'text', text: 'Contact us' } });
    expect(wait.error).toBeUndefined();
    expect(wait).toMatchObject({ success: true, verification: { status: 'verified' } });
    expect(page.url()).toBe(`${FIXTURE}/contact.html`);
  });

  test('form submission via Enter requires approval and runs once approved', async ({ exec, send, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    const pending = exec({ type: 'type', tabId, target: { name: 'Search query' }, text: 'widgets', pressEnter: true });
    // The panel UI shows the approval prompt.
    await expect(panel.getByTestId('approval-bar')).toBeVisible();
    const list = await send<{ id: string }[]>({ type: 'getPendingApprovals' });
    expect(list.ok && list.data).toHaveLength(1);
    await panel.getByRole('button', { name: 'Approve' }).click();
    const r = await pending;
    expect(r.success).toBe(true);
    await page.waitForURL(/results\.html\?q=widgets/);
  });

  test('rejected sensitive click is never performed', async ({ exec, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    const pending = exec({ type: 'click', tabId, target: { name: 'Delete account' } }, 'agent');
    await expect(panel.getByTestId('approval-bar')).toContainText('Delete account');
    await panel.getByRole('button', { name: 'Reject' }).click();
    const r = await pending;
    expect(r.error?.code).toBe('APPROVAL_REJECTED');
    await expect(page.locator('#deleted')).toHaveText('');
  });

  test('an approval does not carry over to a reloaded page (#24)', async ({ exec, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    const pending = exec({ type: 'click', tabId, target: { name: 'Delete account' } }, 'agent');
    await expect(panel.getByTestId('approval-bar')).toContainText('Delete account');
    // While the user reads the prompt, the page reloads: refs restart in the new document.
    await page.reload();
    await panel.getByRole('button', { name: 'Approve' }).click();
    const r = await pending;
    expect(r.error?.code).toBe('APPROVAL_STALE');
    await expect(page.locator('#deleted')).toHaveText('');
  });

  test('an approval does not carry over to a changed element (#24)', async ({ exec, openFixture, panel }) => {
    const { page, tabId } = await openFixture('/index.html');
    const pending = exec({ type: 'click', tabId, target: { name: 'Delete account' } }, 'agent');
    await expect(panel.getByTestId('approval-bar')).toContainText('Delete account');
    await page.getByRole('button', { name: 'Delete account' }).evaluate((b) => (b.textContent = 'Archive account'));
    await panel.getByRole('button', { name: 'Approve' }).click();
    const r = await pending;
    expect(r.error).toMatchObject({ code: 'APPROVAL_STALE', message: expect.stringMatching(/Archive account/) });
    await expect(page.locator('#deleted')).toHaveText('');
  });

  test('typing into password fields is blocked by policy', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    const r = await exec({ type: 'type', tabId, target: { label: 'Password' }, text: 'hunter2' });
    expect(r.error?.code).toBe('POLICY_BLOCKED');
    await expect(page.locator('#pw')).toHaveValue('');
  });

  test('occluded targets are reported instead of clicked blindly', async ({ exec, openFixture }) => {
    const { page, tabId } = await openFixture('/index.html');
    await page.evaluate(() => {
      const o = document.getElementById('overlay')!;
      o.style.display = 'block';
      o.style.top = '0';
      o.style.height = '100vh';
    });
    const r = await exec({ type: 'click', tabId, target: { name: 'Increment' } });
    expect(r.error?.code).toBe('TARGET_OCCLUDED');
    await expect(page.locator('#count')).toHaveText('0');
  });

  test('LinkedIn is manual-only: navigate and openTab are refused with the link, no tab opened, no request sent', async ({ context, exec, openFixture }) => {
    // Any request to a manual-only host would be recorded here (and never reach the network).
    const requests: string[] = [];
    await context.route(/linkedin\.com|lnkd\.in/i, (route) => {
      requests.push(route.request().url());
      return route.abort();
    });
    const { page, tabId } = await openFixture('/index.html');
    const before = context.pages().length;
    for (const initiator of ['agent', 'user'] as const) {
      for (const url of ['https://www.linkedin.com/in/synthetic-example', 'lnkd.in/example0000']) {
        for (const r of [await exec({ type: 'navigate', tabId, url }, initiator), await exec({ type: 'openTab', url }, initiator)]) {
          expect(r).toMatchObject({ success: false, error: { code: 'POLICY_BLOCKED', retryable: false } });
          expect(r.error!.message).toContain('Open this page yourself: https://');
        }
      }
    }
    expect(page.url()).toContain('/index.html');
    expect(context.pages()).toHaveLength(before);
    expect(requests).toEqual([]);
  });

  test('tabs: open, list, switch, close; audit log records actions without typed text', async ({ exec, send }) => {
    const opened = await exec({ type: 'openTab', url: `${FIXTURE}/contact.html` });
    expect(opened).toMatchObject({ success: true, verification: { status: 'verified' } });
    const id = (opened.result as { id: number }).id;
    const list = await exec({ type: 'listTabs' });
    expect((list.result as { id: number }[]).some((t) => t.id === id)).toBe(true);
    expect((await exec({ type: 'switchTab', tabId: id })).success).toBe(true);
    // closeTab is sensitive (may discard work): approve it.
    const closing = exec({ type: 'closeTab', tabId: id });
    await expect.poll(async () => ((await send<{ id: string }[]>({ type: 'getPendingApprovals' })) as { ok: true; data: { id: string }[] }).data.length).toBe(1);
    const pending = (await send<{ id: string }[]>({ type: 'getPendingApprovals' })) as { ok: true; data: { id: string }[] };
    await send({ type: 'resolveApproval', id: pending.data[0]!.id, approved: true });
    expect((await closing).success).toBe(true);

    const second = await exec({ type: 'openTab', url: `${FIXTURE}/index.html` });
    const secondId = (second.result as { id: number }).id;
    const typed = await exec({ type: 'type', tabId: secondId, target: { label: 'Full name' }, text: 'TopSecretValue' });
    expect(typed.success).toBe(true);
    const audit = await send<unknown[]>({ type: 'getAuditLog', limit: 50 });
    expect(audit.ok).toBe(true);
    const json = JSON.stringify(audit);
    expect(json).toContain('openTab');
    expect(json).not.toContain('TopSecretValue');
  });

  test('screenshot requires <all_urls>/activeTab; a per-site grant yields a clear PERMISSION_REQUIRED', async ({ exec, openFixture }) => {
    // The e2e build only holds a per-origin grant for 127.0.0.1, mirroring a user who allowed one site.
    // (With <all_urls> granted, capture succeeds; verified manually, see docs/DEVELOPMENT.md.)
    const { page, tabId } = await openFixture('/index.html');
    await page.bringToFront();
    const r = await exec({ type: 'screenshot', tabId });
    expect(r.error?.code).toBe('PERMISSION_REQUIRED');
    expect(r.error?.message).toMatch(/all sites/);
  });
});
