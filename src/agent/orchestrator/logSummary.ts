import type { AgentLogEntry, PlanStep, TaskRecord } from '../types';
import { userFacingText } from '../pageRead';

/**
 * PERF-24 (#174): the final summary written from the verified action log, with
 * no model call, when nothing in the task needs wording.
 *
 * The summary keeps the rule of `SUMMARY_SYSTEM`: only VERIFIED results are
 * stated as having happened. It is used only when EVERY result in the log is a
 * verified success, every plan step was completed with at least one verified
 * action, and the task neither collected values nor asked a question that the
 * user expects an answer to. In every other case this returns `undefined` and
 * the model writes the summary, as before.
 *
 * The summary lists every verified action from the log (navigation included),
 * so it can never say less than the ledger records (#144: never claim "no
 * navigation" when one happened).
 */

/** Words of an instruction that ask for an answer, not only for actions: the model words those. */
const NEEDS_ANSWER =
  /\?|\b(what|which|who|whom|whose|when|where|why|whether|how (much|many|long|often)|tell|report|summari[sz]e|summary|describe|explain|list|extract|read|find out|look up|count|compare|check (if|whether|that)|verify|confirm whether|let me know|show me|give me|note|remember|collect|copy|record|answer)\b/i;

/** Log text the orchestrator writes when the model, not the page, is the source (see ExecutionOrchestrator). */
const MODEL_JUDGEMENT = /^(Remembered |Step accepted on the model's evidence only|Visual check|Question not sent to the user|Asking the user)/;

const RESULT_TARGET = /^VERIFIED on ([\w-]+) "([^"]*)"/;
const REF_TOKEN = /\bref\s*=\s*(?:f\d+:)?e\d+\b/i;

function subgoalKeys(steps: PlanStep[]): string[] | undefined {
  const keys: string[] = [];
  for (const s of steps) {
    // Conditions (a model judgement), loops (collected lists) and questions to the user need wording.
    if (s.kind !== 'subgoal') return undefined;
    keys.push(s.id);
  }
  return keys;
}

const clipName = (s: string) => (s.length > 80 ? `${s.slice(0, 79)}…` : s);

/** One line per verified action, in log order: the action as summarised by the browser layer, with its resolved target. */
function verifiedLines(log: AgentLogEntry[]): string[] {
  const lines: string[] = [];
  let action: AgentLogEntry | undefined;
  for (const e of log) {
    if (e.kind === 'action') action = e;
    else if (e.kind === 'result' && action) {
      const target = RESULT_TARGET.exec(e.text);
      let text = action.text;
      if (target && REF_TOKEN.test(text)) text = text.replace(REF_TOKEN, `${target[1]} "${clipName(target[2]!)}"`);
      text = userFacingText(text);
      lines.push(`${text} (verified)`);
      action = undefined;
    }
  }
  return lines;
}

/**
 * The summary from the verified log, or `undefined` when the model must write
 * it (any unverified, failed, refused or skipped step, any model judgement,
 * remembered value, user answer, read, or a question in the instruction).
 * `nativeRoute`: the task ran one verified native route (PERF-13), so its instruction is not read as a question.
 */
export function summaryFromVerifiedLog(task: TaskRecord, opts: { nativeRoute?: boolean } = {}): string | undefined {
  // Read and answer tasks, fast paths, helpers and workflow agent steps keep their own summary paths.
  if (task.spec?.readOnly === true || task.forceReadOnly === true || task.fastPath || task.delegation) return undefined;
  if (task.scope && task.scope.mode !== 'act') return undefined;
  if (task.spec?.outputs?.length) return undefined;
  // A verified native route (PERF-13) was parsed by rules as one imperative with no question; its words ("click the
  // Copy button") are a control's name, not a request for an answer.
  if (!opts.nativeRoute && NEEDS_ANSWER.test(task.instruction)) return undefined;
  if (task.inFlight || task.recovery?.uncertain || (task.replans ?? 0) > 0 || (task.safety ?? []).length) return undefined;
  const s = task.stats;
  if (s.actions === 0 || s.verified !== s.actions || s.unverified !== 0 || s.failed !== 0) return undefined;

  const keys = task.plan ? subgoalKeys(task.plan.steps) : undefined;
  if (!keys?.length || !keys.every((k) => task.completed.includes(k))) return undefined;

  const results = task.log.filter((e) => e.kind === 'result');
  if (results.length !== s.actions) return undefined;
  if (!results.every((e) => e.outcome?.success === true && e.outcome.verification === 'verified' && e.text.startsWith('VERIFIED'))) return undefined;
  // Every step has at least one verified action of its own.
  if (!keys.every((k) => results.some((e) => e.stepKey === k))) return undefined;
  for (const [i, e] of task.log.entries()) {
    // The first entry is the user's own instruction; any later user entry is an answer or a confirmation to word.
    if (e.kind === 'error' || (e.kind === 'user' && i > 0) || e.look || e.visual) return undefined;
    if (e.kind === 'thought' && MODEL_JUDGEMENT.test(e.text)) return undefined;
  }

  const lines = verifiedLines(task.log);
  if (lines.length !== s.actions) return undefined;
  const loads = task.pageLoads ?? 0;
  return [
    `Completed ${keys.length} plan step(s) with ${s.actions} action(s), all verified on the page:`,
    ...lines.map((l, i) => `${i + 1}. ${l}`),
    loads ? `The task loaded ${loads} page(s).` : '',
    'Written from the verified action log.',
  ]
    .filter(Boolean)
    .join('\n');
}
