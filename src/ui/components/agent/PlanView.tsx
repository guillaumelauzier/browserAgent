import type { PlanStep, TaskRecord } from '../../../agent/types';

type StepState = 'done' | 'current' | 'pending';

function stateOf(task: TaskRecord, key: string): StepState {
  if (task.completed.includes(key)) return 'done';
  const cur = task.currentStepKey ?? '';
  if (cur === key || cur.startsWith(`${key}/`) || cur.startsWith(`${key}[`)) return 'current';
  return 'pending';
}

function Steps({ task, steps, prefix }: { task: TaskRecord; steps: PlanStep[]; prefix: string }) {
  return (
    <ol className="plan">
      {steps.map((s) => {
        const key = `${prefix}${s.id}`;
        const st = stateOf(task, key);
        const iterations = s.kind === 'loop' ? task.completed.filter((k) => k.startsWith(`${key}[`) && /\[\d+\]$/.test(k)).length : 0;
        const listLen = s.kind === 'loop' && Array.isArray(task.variables[s.over]) ? (task.variables[s.over] as unknown[]).length : undefined;
        return (
          <li key={key} className={`plan-step plan-${st}`}>
            <span className="plan-mark" aria-label={st} />
            <div className="plan-body">
              <div className="plan-desc">{s.description}</div>
              {s.kind === 'subgoal' && s.needs && <div className="plan-meta">{s.needs.length ? `needs ${s.needs.join(', ')}` : 'needs no other step'}</div>}
              {task.setAside?.[key] && <div className="plan-meta">set aside: you will be asked about it</div>}
              {s.kind === 'condition' && <div className="plan-meta">if: {s.when}</div>}
              {s.kind === 'loop' && (
                <div className="plan-meta">
                  for each {s.as} in {s.over}
                  {listLen !== undefined && ` · ${iterations}/${listLen} done`}
                </div>
              )}
              {s.kind === 'ask_user' && <div className="plan-meta">asks you: {s.question}</div>}
              {s.kind === 'condition' && <Steps task={task} steps={s.then} prefix={`${key}/`} />}
              {s.kind === 'condition' && s.else && <Steps task={task} steps={s.else} prefix={`${key}/`} />}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** Plan with per-step progress. Loop bodies are summarised by their iteration count. */
export function PlanView({ task }: { task: TaskRecord }) {
  if (!task.plan) return null;
  return <Steps task={task} steps={task.plan.steps} prefix="" />;
}

export function topLevelProgress(task: TaskRecord): { done: number; total: number } {
  const steps = task.plan?.steps ?? [];
  return { done: steps.filter((s) => task.completed.includes(s.id)).length, total: steps.length };
}
