/** #174, PERF-11: the task diagnostics show the cost class and its rationale, with no content. */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskComplexityLine } from '../../src/ui/components/agent/TaskDiagnostics';
import { classifyByRules, taskComplexity } from '../../src/agent/complexity';
import { decideScope } from '../../src/agent/scope';

describe('task complexity line', () => {
  it('shows the class, cost, source and route kind, never the instruction', () => {
    const instruction = 'Click the SYNTHETIC-CANARY-0000 button';
    const c = taskComplexity(classifyByRules(decideScope({ instruction, tab: { id: 1, url: 'https://shop.example.test/', title: 'Synthetic' } }), instruction));
    const html = renderToStaticMarkup(<TaskComplexityLine complexity={c} />);
    expect(html).toContain('data-complexity="simple"');
    expect(html).toContain('Classification: simple interaction (simple, by rules, route click_named)');
    expect(html).not.toMatch(/canary/i);
  });
});
