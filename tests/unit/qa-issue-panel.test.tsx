/** #356: the issue panel with a mocked background. The rest of the panel is covered by qa-github-issues.spec.ts. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildReport } from '../../src/qa/report/view';
import { makeRun } from '../fixtures/qa/reportRun';

const request = vi.fn();
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req) }));
const permissions = { request: vi.fn() };
vi.stubGlobal('chrome', { permissions });
const { IssuePanel } = await import('../../src/ui/components/qa/IssuePanel');
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  request.mockReset().mockImplementation(async ({ type }: { type: string }) => (type === 'qaIssueState' ? { hasToken: true, projectKey: 'qp_0', target: { repository: 'example-org/site', labels: [] }, publishable: true } : null));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const f = buildReport(await makeRun()).findings[0]!;
  await act(async () => root.render(<IssuePanel runId="run-1" f={f} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it('asks for access to the GitHub API only, on the click, and asks GitHub nothing when that is declined', async () => {
  expect(permissions.request).not.toHaveBeenCalled();
  permissions.request.mockResolvedValue(false);
  const search = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Search GitHub')!;
  await act(async () => search.click());
  expect(permissions.request).toHaveBeenCalledWith({ origins: ['https://api.github.com/*'] });
  expect(request.mock.calls.map(([r]) => (r as { type: string }).type)).toEqual(['qaIssueState']);
  expect(host.querySelector('[role=alert]')!.textContent).toContain('declined');
});
