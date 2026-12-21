/** #144: the side panel shows the task's stage and timing, so a slow model is told apart from a stuck one. */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskMetricsLine, TaskStageLine } from '../../src/ui/components/agent/TaskDiagnostics';

describe('task diagnostics', () => {
  it('shows the stage and how long it has lasted', () => {
    const html = renderToStaticMarkup(<TaskStageLine stage={{ kind: 'model', label: 'Waiting for the model: choosing decision 1 for step s1 (call 3)', since: 1_000, call: 3, stepKey: 's1' }} now={13_500} />);
    expect(html).toContain('data-stage="model"');
    expect(html).toContain('Waiting for the model: choosing decision 1 for step s1 (call 3) · 13 s');
  });

  it('summarises model and browser timing, tokens, corrections and idle decisions', () => {
    const html = renderToStaticMarkup(
      <TaskMetricsLine
        metrics={{ model: { calls: 2, retries: 1, totalMs: 27_130, maxMs: 15_920, promptTokens: 4_703, completionTokens: 555, failures: 0 }, tools: { count: 1, totalMs: 40, maxMs: 40, failures: 0 }, idleDecisions: 4, firstActionMs: 1_200, recent: [] }}
      />,
    );
    expect(html).toContain('model 2 call(s), avg 14 s, max 16 s');
    expect(html).toContain('4,703 prompt / 555 completion tokens');
    expect(html).toContain('1 correction(s)');
    expect(html).toContain('browser 1 action(s), avg dispatch 40 ms (includes waits)');
    expect(html).toContain('first action after 1.2 s');
    expect(html).toContain('4 decision(s) without an action');
  });
});
