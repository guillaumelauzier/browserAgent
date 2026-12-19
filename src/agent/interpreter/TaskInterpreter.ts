import { INTERPRETER_SYSTEM } from '../prompts';
import { requestToolCall } from '../llm';
import { ToolArgumentError } from '../tools/browserTools';
import type { ModelProvider, TaskSpec, ToolCall, ToolDefinition } from '../types';

export const SUBMIT_TASK_TOOL: ToolDefinition = {
  name: 'submit_task',
  description: 'Submit the structured task specification.',
  parameters: {
    type: 'object',
    properties: {
      goal: { type: 'string' },
      inputs: { type: 'object', description: 'Named values from the instruction.' },
      constraints: { type: 'array', items: { type: 'string' } },
      success_criteria: { type: 'array', items: { type: 'string' } },
      read_only: { type: 'boolean', description: 'true when the task only reads, inspects, lists or summarises pages and must not click, type, submit or navigate.' },
    },
    required: ['goal', 'inputs', 'constraints', 'success_criteria'],
  },
};

const strings = (v: unknown, name: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new ToolArgumentError(`"${name}" must be an array of strings.`);
  return (v as string[]).map((s) => s.trim()).filter(Boolean).slice(0, 20);
};

export function parseTaskSpec(call: ToolCall): TaskSpec {
  let a: Record<string, unknown>;
  try {
    a = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
  } catch {
    throw new ToolArgumentError('Arguments are not valid JSON.');
  }
  if (typeof a.goal !== 'string' || !a.goal.trim()) throw new ToolArgumentError('"goal" must be a non-empty string.');
  const inputs = a.inputs && typeof a.inputs === 'object' && !Array.isArray(a.inputs) ? (a.inputs as Record<string, unknown>) : {};
  return { goal: a.goal.trim(), inputs, constraints: strings(a.constraints, 'constraints'), successCriteria: strings(a.success_criteria, 'success_criteria'), ...(a.read_only === true && { readOnly: true }) };
}

/** Natural-language instruction → TaskSpec. The instruction is the user's own text (trusted). */
export class TaskInterpreter {
  constructor(private readonly provider: ModelProvider) {}

  async interpret(instruction: string, context: { activeUrl?: string; activeTitle?: string }, signal?: AbortSignal, onCall?: (round: number) => void): Promise<TaskSpec> {
    const where = context.activeUrl ? `\nThe user is currently on: ${context.activeUrl}${context.activeTitle ? ` (${context.activeTitle})` : ''}` : '';
    const { value } = await requestToolCall({
      provider: this.provider,
      messages: [
        { role: 'system', content: INTERPRETER_SYSTEM },
        { role: 'user', content: `Instruction:\n${instruction}${where}` },
      ],
      tools: [SUBMIT_TASK_TOOL],
      parse: parseTaskSpec,
      ...(signal && { signal }),
      ...(onCall && { onCall }),
    });
    return value;
  }
}
