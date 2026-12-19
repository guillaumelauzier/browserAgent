/**
 * #144: the side panel names the build, the last failed action with a hint,
 * the report computed from the records, and runs the self-test / export from
 * Settings → Diagnostics (jsdom). Synthetic data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentLogEntry, TaskRecord } from '../../src/agent/types';
import type { SelfTestResult } from '../../src/shared/types/diagnostics';

const request = vi.fn();
const downloads: [string, string, string | undefined][] = [];
vi.mock('../../src/ui/api/client', () => ({ request: (req: unknown) => request(req), subscribe: () => () => undefined }));
vi.mock('../../src/ui/hooks/useBackground', () => ({ useBackground: () => ({ activeTab: { tab: { id: 7 } } }) }));
vi.mock('../../src/ui/components/research/labels', () => ({ download: (n: string, t: string, ty?: string) => void downloads.push([n, t, ty]) }));

const { TaskLog } = await import('../../src/ui/components/agent/TaskLog');
const { TaskBuildNotice, TaskLastFailure, TaskReportView, buildMismatch, lastFailure } = await import('../../src/ui/components/agent/TaskIntegrity');
const { BuildIdentity, DiagnosticsSettings, SelfTestResults, BUILD_DIFFERS } = await import('../../src/ui/components/DiagnosticsSettings');
const { BuildLine } = await import('../../src/ui/pages/AgentPage');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BUILD = { version: '0.1.0', commit: 'abc123def456', dirty: false, buildDate: '2026-12-19T10:00:00Z', dateSource: 'commit' as const };
const PAGE = 'https://chat.example.test/c/abc123';

function task(over: Partial<TaskRecord> = {}): TaskRecord {
  return { id: 't1', instruction: 'Read the title', status: 'running', mode: 'supervised', variables: {}, completed: [], log: [], stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 }, createdAt: 1, updatedAt: 1, ...over };
}
const action = (text: string): AgentLogEntry => ({ at: 1, kind: 'action', text, stepKey: 's1' });
const failed = (code?: string): AgentLogEntry => ({ at: 2, kind: 'result', text: `FAILED (${code}): see ${PAGE}`, stepKey: 's1', outcome: { success: false, verification: 'not_applicable', ...(code && { errorCode: code }) } });
const okResult: AgentLogEntry = { at: 3, kind: 'result', text: 'OK', stepKey: 's1', outcome: { success: true, verification: 'verified' } };

describe('task log error codes', () => {
  it('failed and refused results show their error code; successful ones do not', () => {
    const html = renderToStaticMarkup(<TaskLog entries={[action('Click e12'), failed('STALE_REF'), action('Inspect page'), okResult]} />);
    expect(html.match(/data-testid="log-error-code"/g)).toHaveLength(1);
    expect(html).toContain('STALE_REF');
  });
});

describe('last failure line', () => {
  it('names the action without refs or URL paths, the code and a hint', () => {
    const t = task({ log: [action(`Navigate to ${PAGE}`), failed('POLICY_BLOCKED'), action('Click link "Projects" (f2:e1043)'), failed('PERMISSION_REQUIRED'), action('Inspect page'), okResult] });
    expect(lastFailure(t)).toEqual({ action: 'Click link "Projects" (an element)', code: 'PERMISSION_REQUIRED', hint: 'Allow site access (Allow button above), then resume.' });
    const html = renderToStaticMarkup(<TaskLastFailure task={t} />);
    expect(html).toContain('data-testid="task-last-failure"');
    expect(html).not.toContain('e1043');
    expect(lastFailure(task({ log: [action(`Navigate to ${PAGE}`), failed('POLICY_BLOCKED')] }))).toEqual({ action: 'Navigate to https://chat.example.test', code: 'POLICY_BLOCKED', hint: "Blocked by the task's limits (not performed)." });
  });

  it('hints per code; unknown codes have none; no failure renders nothing', () => {
    const hint = (code: string) => lastFailure(task({ log: [action('Click e1'), failed(code)] }))!.hint;
    expect(hint('CONTENT_SCRIPT_UNAVAILABLE')).toBe('Reload the tab, then resume.');
    expect(hint('RESTRICTED_PAGE')).toBe('This page cannot be automated.');
    expect(hint('STALE_REF')).toBe('The page changed; the agent re-reads it automatically.');
    expect(hint('TARGET_NOT_FOUND')).toBe('The page changed; the agent re-reads it automatically.');
    expect(hint('TAB_NOT_FOUND')).toBe('The tab was closed.');
    expect(hint('TIMEOUT')).toBeUndefined();
    expect(lastFailure(task({ log: [failed()] }))).toEqual({ code: 'FAILED' });
    expect(renderToStaticMarkup(<TaskLastFailure task={task({ log: [action('Inspect page'), okResult] })} />)).toBe('');
  });
});

describe('build of a task', () => {
  it('warns when the task was created by another build', () => {
    expect(buildMismatch(task({ build: '0000aaaa1111' }), BUILD)).toBe('Created by build 0000aaaa1111; this build is abc123def456.');
    expect(buildMismatch(task({ build: BUILD.commit }), BUILD)).toBeUndefined();
    const html = renderToStaticMarkup(<TaskBuildNotice task={task({ build: '0000aaaa1111' })} build={BUILD} />);
    expect(html).toContain('data-testid="task-build-mismatch"');
  });

  it('a record without build: "earlier build" only for an unfinished task without scope', () => {
    expect(buildMismatch(task(), BUILD)).toBe('Created by an earlier build.');
    expect(buildMismatch(task({ status: 'completed' }), BUILD)).toBeUndefined();
    expect(buildMismatch(task({ scope: { mode: 'read', reason: 'x' } }), BUILD)).toBeUndefined();
  });
});

describe('task report', () => {
  const report: NonNullable<TaskRecord['report']> = {
    objective: { status: 'met', detail: 'Title read from the tab record.' },
    actions: { executed: 1, verified: 1, failed: 0, refused: 0 },
    authorization: { status: 'within_scope', scope: 'page_read', detail: '' },
    identity: 'same_document',
    modelCalls: 0,
    durationMs: 900,
  };

  it('shows objective, actions, authorization and document identity', () => {
    const html = renderToStaticMarkup(<TaskReportView task={task({ status: 'completed', report })} />);
    expect(html).toContain('data-testid="task-report"');
    expect(html).toContain('met — Title read from the tab record.');
    expect(html).toContain('1 executed, 1 verified, 0 failed, 0 refused');
    expect(html).toContain('within scope (page_read)');
    expect(html).toContain('same as at start');
    expect(renderToStaticMarkup(<TaskReportView task={task({ status: 'completed', report: { ...report, identity: 'not_checked' } })} />)).not.toContain('Document:');
  });

  it('a violation and the safety_violation status are shown in red', () => {
    const v = { ...report, objective: { status: 'unverified' as const, detail: '' }, authorization: { status: 'violation' as const, scope: 'page_read' as const, detail: 'navigation to another page near e77' }, identity: 'changed' as const };
    const html = renderToStaticMarkup(<TaskReportView task={task({ status: 'safety_violation', report: v, safety: [{ at: 1, kind: 'document_changed', detail: 'The tab showed another document.' }] })} />);
    expect(html).toContain('data-testid="task-safety-violation"');
    expect(html).toContain('VIOLATION — navigation to another page near an element');
    expect(html).toContain('Objective: </span>unverified');
    expect(html).toContain('changed');
    expect(html).toContain('The tab showed another document.');
    expect(renderToStaticMarkup(<TaskReportView task={task()} />)).toBe('');
  });
});

describe('build line', () => {
  it('the Agent page shows the build (unknown in tests)', () => {
    expect(renderToStaticMarkup(<BuildLine />)).toContain('data-testid="build-id"');
    expect(renderToStaticMarkup(<BuildLine />)).toContain('Build unknown · unknown');
  });

  it('Settings warns when panel and worker builds differ', () => {
    expect(renderToStaticMarkup(<BuildIdentity panel={BUILD} worker={BUILD} />)).not.toContain('build-differs');
    const html = renderToStaticMarkup(<BuildIdentity panel={BUILD} worker={{ ...BUILD, commit: '999999999999' }} />);
    expect(html).toContain(BUILD_DIFFERS);
    expect(html).toContain('data-testid="build-differs"');
  });
});

const RESULT: SelfTestResult = {
  build: { version: 'dev', commit: 'dev', dirty: false, buildDate: 'unknown', dateSource: 'unknown' as const },
  at: 1,
  checks: [
    { id: 'build', ok: true, detail: 'Background worker runs dev · dev', ms: 0 },
    { id: 'active_tab', ok: true, detail: 'Tab 7 on https://chat.example.test', ms: 1 },
    { id: 'restricted', ok: true, detail: 'An ordinary web page.', ms: 0 },
    { id: 'host_permission', ok: false, code: 'NO_HOST_PERMISSION', detail: 'No lasting access.', ms: 2 },
    { id: 'content_script', ok: false, code: 'CONTENT_SCRIPT_UNAVAILABLE', detail: 'The content script does not answer.', ms: 40 },
    { id: 'tab_info', ok: true, detail: 'Title 12 characters; address readable.', ms: 1 },
    { id: 'inspect', ok: false, skipped: true, code: 'SKIPPED', detail: 'Not run: "Content script" failed.', ms: 0 },
    { id: 'snapshot', ok: false, skipped: true, code: 'SKIPPED', detail: 'Not run: "Content script" failed.', ms: 0 },
    { id: 'provider', ok: true, detail: 'ollama: ready', ms: 3 },
  ],
};

describe('self-test results', () => {
  it('lists every check in order with ok/fail/skipped, code, detail and time', () => {
    const html = renderToStaticMarkup(<SelfTestResults result={RESULT} />);
    const ids = [...html.matchAll(/data-testid="self-test-([a-z_]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(['results', 'build', 'active_tab', 'restricted', 'host_permission', 'content_script', 'tab_info', 'inspect', 'snapshot', 'provider']);
    expect(html).toContain('CONTENT_SCRIPT_UNAVAILABLE');
    expect(html).toContain('40 ms');
    expect(html).toContain('skipped');
  });

  it('the build check fails when the worker and panel builds differ', () => {
    const html = renderToStaticMarkup(<SelfTestResults result={RESULT} panel={BUILD} />);
    expect(html).toMatch(/data-testid="self-test-build" data-ok="false"/);
    expect(html).toContain('BUILD_MISMATCH');
  });
});

describe('Settings → Diagnostics', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    request.mockReset();
    downloads.length = 0;
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });
  const flush = () =>
    act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });

  it('runs the self-test on the panel window active tab and exports JSON', async () => {
    request.mockImplementation(async (req: { type: string }) => {
      if (req.type === 'getBuildInfo') return { version: 'unknown', commit: 'unknown', dirty: false, buildDate: 'unknown', dateSource: 'unknown' as const };
      if (req.type === 'browserSelfTest') return RESULT;
      if (req.type === 'exportDiagnostics') return { name: 'bia-diagnostics-2026-12-19.json', json: '{"format":"bia-diagnostics"}' };
      throw new Error(req.type);
    });
    act(() => root.render(<DiagnosticsSettings />));
    await flush();
    expect(container.querySelector('[data-testid="build-differs"]')).toBeNull();
    await act(async () => (container.querySelector('[data-testid="self-test-run"]') as HTMLButtonElement).click());
    await flush();
    expect(request).toHaveBeenCalledWith({ type: 'browserSelfTest', tabId: 7 });
    expect(container.querySelectorAll('[data-testid="self-test-results"] li')).toHaveLength(9);
    await act(async () => (container.querySelector('[data-testid="diagnostics-export"]') as HTMLButtonElement).click());
    await flush();
    expect(downloads).toEqual([['bia-diagnostics-2026-12-19.json', '{"format":"bia-diagnostics"}', 'application/json']]);
  });

  it('warns when the background runs another build', async () => {
    request.mockImplementation(async () => ({ version: '0.1.0', commit: 'feedfeedfeed', dirty: false, buildDate: 'unknown', dateSource: 'unknown' as const }));
    act(() => root.render(<DiagnosticsSettings />));
    await flush();
    expect(container.querySelector('[data-testid="build-differs"]')?.textContent).toContain(BUILD_DIFFERS);
  });
});
