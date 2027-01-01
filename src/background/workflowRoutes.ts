import type { UiRequest, UiResponseMap } from '../shared/types/messages';
import { AgentError } from '../shared/types/results';
import type { WorkflowDefinitionRepository } from '../workflows/WorkflowDefinitionRepository';
import type { WorkflowRunner } from '../workflows/WorkflowRunner';
import { draftFromTask } from '../workflows/authoring';
import { compileTask } from '../workflows/compile';
import type { TaskRecord } from '../agent/types';

export interface WorkflowDeps {
  definitions: WorkflowDefinitionRepository;
  runner: WorkflowRunner;
  /** Runtime startup reconciliation before any saved run is read or changed. */
  recovered?: Promise<unknown>;
  /** The tab a run starts in when none is named: the active tab. */
  activeTabId: () => Promise<number | undefined>;
  /** Reads an agent task, for "Save as workflow" (phase 5.3). */
  getTask?: (taskId: string) => Promise<TaskRecord>;
}

type WorkflowRequest = Extract<UiRequest, { type: `wf${string}` }>;

export function isWorkflowRequest(req: UiRequest): req is WorkflowRequest {
  return req.type.startsWith('wf');
}

const DECISIONS = ['mark_done', 'repeat', 'stop', 'verify'] as const;

/** Reusable workflows (Milestone 5). Pure dispatch: behaviour lives in the runner and the repository. */
export async function routeWorkflow(req: WorkflowRequest, d: WorkflowDeps): Promise<UiResponseMap[WorkflowRequest['type']]> {
  if (req.type.startsWith('wfRun')) await d.recovered;
  const r = d.runner;
  switch (req.type) {
    case 'wfList':
      return d.definitions.list();
    case 'wfGet': {
      const def = await d.definitions.get(req.workflowId, req.version);
      if (!def) throw new AgentError('NOT_FOUND', `Workflow ${req.workflowId} not found.`, false);
      return def;
    }
    case 'wfPublish': {
      const p = await d.definitions.publish(req.definition);
      return { workflowId: p.record.workflowId, version: p.record.version, unchanged: p.kind === 'unchanged' };
    }
    case 'wfRuns':
      return r.list();
    case 'wfRunStart': {
      const tabId = req.tabId ?? (await d.activeTabId());
      if (tabId === undefined) throw new AgentError('TAB_NOT_FOUND', 'Open the page to run the workflow in first.', false);
      return r.start({ workflowId: req.workflowId, ...(req.version !== undefined && { version: req.version }), inputs: req.inputs ?? {}, tabId });
    }
    case 'wfRunGet':
      return r.get(req.runId);
    case 'wfRunPause':
      return r.pause(req.runId);
    case 'wfRunResume':
      return r.resume(req.runId);
    case 'wfRunStop':
      return r.stop(req.runId);
    case 'wfRunContinue':
      return r.continue(req.runId);
    case 'wfRunResolve':
      if (!DECISIONS.includes(req.decision)) throw new AgentError('INVALID_ACTION', 'Unknown decision.', false);
      return r.resolve(req.runId, req.decision);
    case 'wfRunDelete':
      await r.remove(req.runId);
      return true as const;
    case 'wfRunExport':
      return r.export(req.runId);
    case 'wfDraftFromTask': {
      // A draft only: the person reviews it in the editor and publishes it themselves.
      if (!d.getTask) throw new AgentError('INVALID_STATE', 'Saving a task as a workflow is not available here.', false);
      const task = await d.getTask(req.taskId);
      const existing = new Set((await d.definitions.list()).map((w) => w.workflowId));
      // PERF-12: a fully verified task is compiled, with typed page checks on its steps; any other task gives the
      // plain draft, with the reasons it was not compiled.
      const compiled = compileTask(task, existing);
      if (compiled.ok) return compiled.compiled;
      const draft = draftFromTask(task, existing);
      return { ...draft, notes: [`Not compiled with page checks: ${compiled.refused.join(' ')}`, ...draft.notes] };
    }
  }
}
