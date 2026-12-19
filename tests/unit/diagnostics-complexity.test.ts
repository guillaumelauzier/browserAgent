/** #174, PERF-11: the diagnostics export carries the task's cost class and rationale (names and a fixed sentence only). */
import { describe, expect, it } from 'vitest';
import { buildDiagnostics } from '../../src/background/diagnostics';
import { classifyByRules, taskComplexity } from '../../src/agent/complexity';
import { decideScope } from '../../src/agent/scope';
import type { TaskRecord } from '../../src/agent/types';
import { DEFAULT_SETTINGS } from '../../src/shared/types/settings';

const BUILD = { version: '0.1.0', commit: 'abc123def456', dirty: false, buildDate: '2026-12-19T00:00:00Z', dateSource: 'commit' as const };

describe('diagnostics export: task complexity', () => {
  it('exports class, cost, source, route kind and read-only flag, without the instruction', async () => {
    const instruction = 'Open https://synthetic-canary-0000.example.test/private';
    const scope = decideScope({ instruction, tab: { id: 1, url: 'https://shop.example.test/', title: 'Synthetic' } });
    const task: TaskRecord = {
      id: 'task_1',
      instruction,
      status: 'completed',
      mode: 'autonomous',
      variables: {},
      completed: [],
      log: [],
      stats: { actions: 0, verified: 0, unverified: 0, failed: 0, modelCalls: 0 },
      createdAt: 1,
      updatedAt: 2,
      scope,
      complexity: taskComplexity(classifyByRules(scope, instruction)),
    };
    const f = await buildDiagnostics({
      build: BUILD,
      now: () => Date.UTC(2026, 11, 19, 15),
      getSettings: async () => DEFAULT_SETTINGS,
      providerStatus: async () => ({ configured: false, kind: 'ollama', baseUrl: '', model: '', localOnly: true, status: 'not_configured', problems: [] }) as never,
      listTasks: async () => [task],
      recentLogs: () => [],
      userAgent: 'Mozilla/5.0 Chrome/143.0.0.0',
    });
    const t = (JSON.parse(f.json) as { tasks: Record<string, unknown>[] }).tasks[0]!;
    expect(t.complexity).toMatchObject({ complexity: 'simple', taskClass: 'simple_interaction', source: 'rules', routeKind: 'navigate', readOnly: false });
    expect(f.json).not.toMatch(/canary/i);
  });
});
