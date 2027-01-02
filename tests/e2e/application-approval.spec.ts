import { expect, test } from './fixtures';
import type { ActionResult, PageSnapshot } from '../../src/shared/types/results';

for (const market of ['europe', 'switzerland', 'canada', 'uae']) {
  test(`${market} records one approved application through the installed extension`, async ({ panel, openFixture }) => {
    await panel.getByRole('tab', { name: 'Applications' }).click();
    await panel.getByLabel('New profile name').fill('Alex Synthetic');
    await panel.getByRole('button', { name: 'Create', exact: true }).click();
    await panel.getByLabel('Market').selectOption(market);
    await panel.getByLabel('Job text').fill('Title: Data Engineer\nEmployer: Example Robotics GmbH\nRequisition: REQ-12');
    await panel.getByRole('button', { name: 'Compare with my facts' }).click();
    const job = panel.getByTestId('job');
    await job.locator('summary').click();
    await job.getByRole('button', { name: 'Fill in its form' }).click();
    const { page } = await openFixture(`/application-markets.html?market=${market}`);
    await page.locator('#candidate').fill('Alex Synthetic');
    await page.bringToFront();
    await panel.getByRole('button', { name: 'Use the open tab' }).evaluate((button) => (button as HTMLButtonElement).click());
    await panel.getByLabel(/I checked that .* where Example Robotics GmbH takes applications/).check();
    await panel.getByRole('button', { name: 'Last page: review and send' }).click();
    const review = panel.getByTestId('application-review');
    await expect(review).toContainText('/synthetic-application-receipt');
    await expect(review).toContainText('Alex Synthetic');
    expect(await page.locator('body').getAttribute('data-sends')).toBeNull();
    const submit = review.getByRole('button', { name: 'Submit application' });
    await expect(submit).toBeDisabled();
    const earlierSteps = 'I checked every earlier step in the form myself, or there was none';
    await review.getByText(earlierSteps, { exact: true }).click();
    await expect(review.getByLabel(earlierSteps)).toBeChecked();
    await expect(submit).toBeDisabled();
    await review.getByText('Send exactly this application to Example Robotics GmbH, once', { exact: true }).click();
    await expect(review.getByLabel(/Send exactly this application/)).toBeChecked();
    await submit.click();
    const approval = panel.getByTestId('approval-bar');
    await expect(approval).toBeVisible();
    expect(await page.locator('body').getAttribute('data-sends')).toBeNull();
    await approval.getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(page.locator('body')).toHaveAttribute('data-sends', '1');
    await expect(panel.getByTestId('application-tracker')).toContainText('confirmed');
  });
}

test('changing the employer or signed-in applicant during browser approval prevents submission', async ({ send, panel, openFixture }) => {
  const { page, tabId } = await openFixture('/application-markets.html?market=canada');
  for (const change of ['employer', 'account']) {
    const snapshot = await send<ActionResult<PageSnapshot>>({ type: 'executeAction', initiator: 'user', confidential: true,
      action: { type: 'snapshot', tabId, includeHidden: true, applicationForms: true } });
    const [submission] = snapshot.ok ? snapshot.data.result?.nativeApplications ?? [] : [];
    expect(submission).toBeDefined();
    const pending = send<ActionResult>({ type: 'executeAction', initiator: 'user', confidential: true,
      action: { type: 'click', tabId, target: { ref: submission!.ref, noRebind: true }, expectedApplication: submission!.guard } });
    const approval = panel.getByTestId('approval-bar');
    await expect(approval).toBeVisible();
    if (change === 'employer') {
      await page.locator('h1').evaluate((heading) => { heading.textContent = 'Sample Logistics GmbH'; });
    } else {
      await page.locator('#application').evaluate((form) => {
        const banner = document.createElement('p');
        banner.textContent = 'Signed in as another.synthetic@example.test';
        form.before(banner);
      });
    }
    await approval.getByRole('button', { name: 'Approve', exact: true }).click();
    const response = await pending;
    expect(response.ok && response.data.error?.code).toBe('APPROVAL_STALE');
    expect(await page.locator('body').getAttribute('data-sends')).toBeNull();
    if (change === 'employer') {
      await page.locator('h1').evaluate((heading) => { heading.textContent = 'Example Robotics GmbH'; });
    }
  }
});

for (const market of ['europe', 'switzerland', 'canada', 'uae']) {
  test(`${market} native submission is stopped if the destination changes while approval is open`, async ({ send, panel, openFixture }) => {
    const { page, tabId } = await openFixture(`/application-markets.html?market=${market}`);
    const snapshot = await send<ActionResult<PageSnapshot>>({ type: 'executeAction', initiator: 'user', confidential: true,
      action: { type: 'snapshot', tabId, includeHidden: true, applicationForms: true } });
    const [submission] = snapshot.ok ? snapshot.data.result?.nativeApplications ?? [] : [];
    expect(submission?.guard.destination).toContain('/synthetic-application-receipt');
    const pending = send<ActionResult>({ type: 'executeAction', initiator: 'user', confidential: true,
      action: { type: 'click', tabId, target: { ref: submission!.ref, noRebind: true }, expectedApplication: submission!.guard } });
    const approval = panel.getByTestId('approval-bar');
    await expect(approval).toBeVisible();
    await page.locator('#send').evaluate((button) => button.setAttribute('formaction', '/unexpected-synthetic-receiver'));
    await approval.getByRole('button', { name: 'Approve', exact: true }).click();
    const response = await pending;
    expect(response.ok && response.data.error?.code).toBe('APPROVAL_STALE');
    expect(await page.locator('body').getAttribute('data-sends')).toBeNull();
  });
}
