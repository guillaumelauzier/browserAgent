import { checkedNeeds } from './dependencies';
import { INTERPRET_AND_PLAN_SYSTEM, NEEDS_RULE, PLANNER_SYSTEM } from '../prompts';
import { requestToolCall } from '../llm';
import { ToolArgumentError } from '../tools/browserTools';
import { SUBMIT_TASK_TOOL, describeActivePage, parseTaskSpec } from '../interpreter/TaskInterpreter';
import type { ModelProvider, Plan, PlanStep, TaskSpec, ToolCall, ToolDefinition } from '../types';

const STEP_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', enum: ['subgoal', 'condition', 'loop', 'ask_user'] },
    description: { type: 'string' },
    idempotent: { type: 'boolean' },
    when: { type: 'string' },
    then: { type: 'array', items: { type: 'object' } },
    else: { type: 'array', items: { type: 'object' } },
    over: { type: 'string' },
    as: { type: 'string' },
    body: { type: 'array', items: { type: 'object' } },
    question: { type: 'string' },
  },
  required: ['id', 'kind', 'description'],
};

/** With `needs` (#538); the plan of a table job is asked for without it. */
const STEP_SCHEMA_WITH_NEEDS = { ...STEP_SCHEMA, properties: { ...STEP_SCHEMA.properties, needs: { type: 'array', items: { type: 'string' } } } };

export const SUBMIT_PLAN_TOOL: ToolDefinition = {
  name: 'submit_plan',
  description: 'Submit the execution plan. Nested steps (then/else/body) use the same step shape.',
  parameters: { type: 'object', properties: { steps: { type: 'array', items: STEP_SCHEMA } }, required: ['steps'] },
};

const MAX_STEPS = 40;
const MAX_DEPTH = 3;
const VAR = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Validates and normalises model output into a well-formed plan. Throws ToolArgumentError. */
export function validatePlan(raw: unknown): PlanStep[] {
  const seen = new Set<string>();
  /** Ids of the top-level steps so far: what a later one can name in `needs`. */
  const top: string[] = [];
  let count = 0;
  const walk = (list: unknown, depth: number, path: string): PlanStep[] => {
    if (!Array.isArray(list) || list.length === 0) throw new ToolArgumentError(`${path} must be a non-empty array of steps.`);
    if (depth > MAX_DEPTH) throw new ToolArgumentError(`Steps are nested too deeply (max ${MAX_DEPTH}).`);
    return list.map((s, i): PlanStep => {
      const where = `${path}[${i}]`;
      if (!s || typeof s !== 'object') throw new ToolArgumentError(`${where} must be an object.`);
      const o = s as Record<string, unknown>;
      if (++count > MAX_STEPS) throw new ToolArgumentError(`Plan has too many steps (max ${MAX_STEPS}).`);
      let id = typeof o.id === 'string' && /^[A-Za-z0-9_-]{1,24}$/.test(o.id) ? o.id : `s${count}`;
      while (seen.has(id)) id = `${id}_${count}`;
      seen.add(id);
      const before = top.slice();
      if (depth === 0) top.push(id);
      let needs: string[] | undefined;
      const description = typeof o.description === 'string' && o.description.trim() ? o.description.trim().slice(0, 500) : '';
      if (!description) throw new ToolArgumentError(`${where}.description is required.`);
      switch (o.kind) {
        case 'subgoal':
          needs = depth === 0 ? checkedNeeds(o.needs, before) : undefined;
          return { id, kind: 'subgoal', description, ...(typeof o.idempotent === 'boolean' && { idempotent: o.idempotent }), ...(needs && { needs }) };
        case 'condition': {
          if (typeof o.when !== 'string' || !o.when.trim()) throw new ToolArgumentError(`${where}.when is required for condition steps.`);
          const step: PlanStep = { id, kind: 'condition', description, when: o.when.trim(), then: walk(o.then, depth + 1, `${where}.then`) };
          if (Array.isArray(o.else) && o.else.length) step.else = walk(o.else, depth + 1, `${where}.else`);
          return step;
        }
        case 'loop': {
          if (typeof o.over !== 'string' || !VAR.test(o.over)) throw new ToolArgumentError(`${where}.over must be a variable name.`);
          if (typeof o.as !== 'string' || !VAR.test(o.as)) throw new ToolArgumentError(`${where}.as must be a variable name.`);
          return { id, kind: 'loop', description, over: o.over, as: o.as, body: walk(o.body, depth + 1, `${where}.body`) };
        }
        case 'ask_user': {
          const question = typeof o.question === 'string' && o.question.trim() ? o.question.trim() : description;
          return { id, kind: 'ask_user', description, question };
        }
        default:
          throw new ToolArgumentError(`${where}.kind must be subgoal, condition, loop or ask_user.`);
      }
    });
  };
  return walk(raw, 0, 'steps');
}

export function parsePlan(call: ToolCall): PlanStep[] {
  let a: { steps?: unknown };
  try {
    a = JSON.parse(call.arguments || '{}') as { steps?: unknown };
  } catch {
    throw new ToolArgumentError('Arguments are not valid JSON.');
  }
  return validatePlan(a.steps);
}

export function outlinePlan(steps: PlanStep[], indent = ''): string {
  return steps
    .map((s) => {
      const head = `${indent}- [${s.id}] ${s.description}`;
      switch (s.kind) {
        case 'condition':
          return [`${head} (if: ${s.when})`, outlinePlan(s.then, `${indent}    then `), s.else ? outlinePlan(s.else, `${indent}    else `) : ''].filter(Boolean).join('\n');
        case 'loop':
          return [`${head} (for each ${s.as} in ${s.over})`, outlinePlan(s.body, `${indent}    `)].join('\n');
        case 'ask_user':
          return `${head} (ask user: ${s.question})`;
        default:
          return s.needs ? `${head} (${s.needs.length ? `needs ${s.needs.join(', ')}` : 'needs no other step'})` : head;
      }
    })
    .join('\n');
}

const SUBMIT_PLAN_WITH_NEEDS: ToolDefinition = { ...SUBMIT_PLAN_TOOL, parameters: { type: 'object', properties: { steps: { type: 'array', items: STEP_SCHEMA_WITH_NEEDS } }, required: ['steps'] } };

/** TaskSpec → Plan. */
export class TaskPlanner {
  constructor(private readonly provider: ModelProvider) {}

  async plan(spec: TaskSpec, context: { activeUrl?: string; feedback?: string; previous?: Plan }, signal?: AbortSignal, onCall?: (round: number) => void): Promise<Plan> {
    const parts = [
      `Goal: ${spec.goal}`,
      `Inputs: ${JSON.stringify(spec.inputs)}`,
      spec.constraints.length ? `Constraints:\n- ${spec.constraints.join('\n- ')}` : '',
      spec.successCriteria.length ? `Success criteria:\n- ${spec.successCriteria.join('\n- ')}` : '',
      spec.readOnly ? 'READ-ONLY TASK: plan only steps that read (inspect_page, extract_text, scroll). Never plan clicking, typing, submitting or navigating.' : '',
      spec.outputs?.length ? `Required outputs: the plan must remember these values (exact variable names): ${spec.outputs.join(', ')}. Placeholders like {{name}} refer to per-row input variables.` : '',
      spec.outputs?.length ? '' : NEEDS_RULE,
      context.activeUrl ? `Current page: ${context.activeUrl}` : '',
      context.previous ? `Previous plan (revise it):\n${outlinePlan(context.previous.steps)}` : '',
      context.feedback ? `Why it needs revising: ${context.feedback}` : '',
    ].filter(Boolean);
    const { value } = await requestToolCall({
      provider: this.provider,
      messages: [
        { role: 'system', content: PLANNER_SYSTEM },
        { role: 'user', content: parts.join('\n\n') },
      ],
      tools: [spec.outputs?.length ? SUBMIT_PLAN_TOOL : SUBMIT_PLAN_WITH_NEEDS],
      parse: parsePlan,
      maxTokens: 2048,
      ...(signal && { signal }),
      ...(onCall && { onCall }),
    });
    return { steps: value, revision: (context.previous?.revision ?? 0) + 1 };
  }
}

/* ------------------------------------------------------------------ */
/* PERF-10 (#174): fewer planning calls                                */
/* ------------------------------------------------------------------ */

const TASK_PARAMS = SUBMIT_TASK_TOOL.parameters as { properties: Record<string, unknown>; required: string[] };

/** The interpreter's and the planner's arguments in one tool: the spec fields plus `steps`. */
export const SUBMIT_TASK_AND_PLAN_TOOL: ToolDefinition = {
  name: 'submit_task_and_plan',
  description: 'Submit the structured task specification and its execution plan in one call. Nested steps (then/else/body) use the same step shape.',
  parameters: { type: 'object', properties: { ...TASK_PARAMS.properties, steps: { type: 'array', items: STEP_SCHEMA_WITH_NEEDS } }, required: [...TASK_PARAMS.required, 'steps'] },
};

/** Both halves are validated exactly as the separate calls validate them (parseTaskSpec, validatePlan). */
export function parseTaskAndPlan(call: ToolCall): { spec: TaskSpec; steps: PlanStep[] } {
  const spec = parseTaskSpec(call);
  return { spec, steps: parsePlan(call) };
}

/** Interpret and plan in one model call (PERF-10). The instruction is the user's own text (trusted), as for the interpreter. */
export async function interpretAndPlan(
  provider: ModelProvider,
  instruction: string,
  context: { activeUrl?: string; activeTitle?: string },
  signal?: AbortSignal,
  onCall?: (round: number) => void,
): Promise<{ spec: TaskSpec; plan: Plan }> {
  const where = describeActivePage(context);
  const { value } = await requestToolCall({
    provider,
    messages: [
      { role: 'system', content: INTERPRET_AND_PLAN_SYSTEM },
      { role: 'user', content: `Instruction:\n${instruction}${where}` },
    ],
    tools: [SUBMIT_TASK_AND_PLAN_TOOL],
    parse: parseTaskAndPlan,
    maxTokens: 2048,
    ...(signal && { signal }),
    ...(onCall && { onCall }),
  });
  return { spec: value.spec, plan: { steps: value.steps, revision: 1 } };
}

/**
 * A single-step `simple` task (PERF-11 rules: one imperative on one named control, no condition, loop or sequence)
 * planned in code: the spec and a one-step plan whose step is the user's own instruction. Only the decision loop
 * uses the model. Not read-only here: the orchestrator applies the scope floor to it as to any spec.
 */
export const SINGLE_STEP_CRITERION = 'The one requested action is performed and verified on the page.';
export function singleStepSpecAndPlan(instruction: string): { spec: TaskSpec; plan: Plan } {
  const text = instruction.trim();
  return {
    spec: { goal: text, inputs: {}, constraints: [], successCriteria: [SINGLE_STEP_CRITERION] },
    plan: { steps: [{ id: 's1', kind: 'subgoal', description: text.length > 500 ? `${text.slice(0, 499)}…` : text, idempotent: false }], revision: 1 },
  };
}

/**
 * The plan with each step's state (Live Test 04): [done], [now] or [next], so
 * every decision knows what is finished and what follows. Keys are the
 * orchestrator's step keys ("s2", "s3[1]/s3a", "s4/s4a").
 */
export function outlinePlanProgress(steps: PlanStep[], completed: readonly string[], currentKey: string | undefined, prefix = '', indent = ''): string {
  const done = new Set(completed);
  return steps
    .map((s) => {
      const key = `${prefix}${s.id}`;
      const state = done.has(key) ? '[done]' : currentKey === key || currentKey?.startsWith(`${key}/`) || currentKey?.startsWith(`${key}[`) ? '[now]' : '[next]';
      const head = `${indent}- ${state} [${s.id}] ${s.description}`;
      switch (s.kind) {
        case 'condition':
          return [`${head} (if: ${s.when})`, outlinePlanProgress(s.then, completed, currentKey, `${key}/`, `${indent}    then `), s.else ? outlinePlanProgress(s.else, completed, currentKey, `${key}/`, `${indent}    else `) : ''].filter(Boolean).join('\n');
        case 'loop':
          return [`${head} (for each ${s.as} in ${s.over})`, outlinePlan(s.body, `${indent}    `)].join('\n');
        case 'ask_user':
          return `${head} (ask user: ${s.question})`;
        default:
          return head;
      }
    })
    .join('\n');
}
