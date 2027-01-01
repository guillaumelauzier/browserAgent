import { expect, FIXTURE, test } from './fixtures';
import { CAPABILITY, INBOX_CHANNEL, type InboxCommand, type InboxResult } from '../../src/mcp/inbox';

test('local MCP proposal survives worker restart and exposes only an owner-released observation', async ({ context, panel, openFixture, send }) => {
  const saved = await send({
    type: 'projectSave', active: true,
    config: {
      name: 'Inbox test project', roles: [], icp: [], worksheets: [],
      limits: { maxPages: 3, maxActions: 3, maxMinutes: 3, maxModelCalls: 0 },
      environments: [{ id: 'test', label: 'Test', kind: 'test', sites: [{ origin: FIXTURE }], excludedPaths: ['/admin'], allow: ['observe'] }],
    },
  });
  expect(saved.ok).toBe(true);
  await panel.getByRole('tab', { name: 'Settings' }).click();
  await panel.getByRole('button', { name: 'Open inbox' }).click();
  await expect(panel.getByLabel('Conversation UUID')).toBeVisible();

  const { page } = await openFixture('/index.html');
  await page.bringToFront();
  expect(await page.title()).not.toBe('');
  const command = async (value: InboxCommand) => {
    const response = await send<InboxResult>({ channel: INBOX_CHANNEL, command: value });
    if (!response.ok) throw new Error(response.error.message);
    return response.data;
  };
  const clientId = 'c3cdf382-ade8-4ed0-98ba-03b28debbbee';
  const requestId = 'e3b2b424-eb14-4930-a111-286ae9008a87';
  const { target } = await command({ operation: 'preview' });
  expect(target?.address).toBe(page.url());
  const { pairing } = await command({ operation: 'pair', clientId, target: target! });
  const call = (operation: string) => command({ operation: 'import', text: JSON.stringify({
    version: 1, clientId, grantId: pairing!.grantId, requestId, operation,
    ...(operation === 'propose_task' && { capability: CAPABILITY }),
  }) });
  expect((await call('propose_task')).reply?.status).toBe('pending');

  const cdp = await context.newCDPSession(panel);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();

  expect((await call('get_task_status')).reply?.status).toBe('pending');
  expect((await command({ operation: 'approve', requestId, grantId: pairing!.grantId })).reply).toEqual({ status: 'verified', requestId });
  expect((await call('get_released_result')).reply?.status).toBe('not_released');
  await command({ operation: 'release', requestId, grantId: pairing!.grantId });
  expect((await call('get_released_result')).reply).toEqual({ status: 'verified', requestId, evidence: 'title_present' });
  await page.reload();
  expect((await call('get_released_result')).reply?.status).toBe('unavailable');
});
