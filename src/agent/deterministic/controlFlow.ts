import { describeTarget, evaluateDomQuery, isAssertion, parseDomQuery, type DomQuery } from '../domQuery';
import type { PageSnapshot } from '../../shared/types/results';
import { compileSentence, describePrimitive, protectedOf, sentences, type Primitive } from './primitives';

export const MAX_CONTROL_ITERATIONS = 20;
type CountCheck = Extract<DomQuery, { kind: 'count_assert' }>;
type Effect = Extract<Primitive, { kind: 'click' | 'check' | 'select' }>;

export type ControlFlow =
  | { kind: 'if'; condition: DomQuery; conditionText: string; effect: Effect }
  | { kind: 'while' | 'until'; condition: CountCheck; effect: Extract<Effect, { kind: 'click' }>; limit: number };

function singleEffect(text: string): Effect | undefined {
  // Keep sequence and alternative markers outside quoted labels out of the
  // primitive compiler. A body in this route is exactly one effect.
  const words = text.replace(/"[^"]*"|“[^”]*”|'[^']*'/g, '');
  if (/\b(?:and|or|then|if|unless|until|while|before|after)\b|[;,.!?]/i.test(words)) return undefined;
  const parsed = compileSentence(text.trim());
  if (!Array.isArray(parsed) || parsed.length !== 1) return undefined;
  const p = parsed[0]!;
  if (p.kind === 'click') return p.target.role === 'button' && p.times === 1 ? p : undefined;
  if (p.kind === 'check' || p.kind === 'select') return p;
  return undefined;
}

/** Parse only control flow. The existing compilers own the condition and action phrases. */
export function compileControlFlow(instruction: string): ControlFlow | undefined {
  if (instruction.length > 600) return undefined;
  // `sentences` also splits on "then", so keep the conditional clause intact.
  const [main, ...rest] = instruction.trim().split(/(?<=[.!?;])\s+|\n+/);
  if (!main || rest.some((s) => {
    const [clause, ...extra] = sentences(s);
    return extra.length > 0 || !clause || !(protectedOf(clause) || /^do not (?:submit(?: the form| anything)?|navigate(?: away)?)$/i.test(clause));
  })) return undefined;
  const text = main.trim().replace(/[.!?;]+$/, '');
  const conditional = /^if\s+(.+?)(?:,\s*(?:then\s+)?|\s+then\s+)(.+)$/i.exec(text);
  if (conditional) {
    const condition = parseDomQuery(`Verify that ${conditional[1]}`);
    const effect = singleEffect(conditional[2]!);
    if (effect && condition && isAssertion(condition) &&
        ['state', 'exists', 'count_assert', 'options'].includes(condition.kind)) {
      return { kind: 'if', condition, conditionText: conditional[1]!, effect };
    }
    return undefined;
  }

  const prefix = /^while\s+(.+?),\s*(.+)$/i.exec(text);
  const suffix = /^(.+?)\s+(until|while)\s+(.+)$/i.exec(text);
  if (!prefix && !suffix) return undefined;
  const kind = prefix || suffix![2]!.toLowerCase() === 'while' ? 'while' : 'until';
  const effect = singleEffect(prefix ? prefix[2]! : suffix![1]!);
  if (effect?.kind !== 'click') return undefined;
  const predicate = prefix ? prefix[1]! : suffix![3]!;
  let condition: DomQuery | undefined;
  if (kind === 'while') {
    const below = /^there\s+(?:are|is)\s+(?:fewer|less)\s+than\s+(.+)$/i.exec(predicate);
    condition = below ? parseDomQuery(`Verify there are at least ${below[1]}`) : undefined;
  } else {
    const count = /^(?:there\s+(?:are|is)\s+)?exactly\s+(.+?)(?:\s+(?:are|is)\s+visible)?$/i.exec(predicate);
    condition = count ? parseDomQuery(`Verify there are exactly ${count[1]}`) : undefined;
  }
  if (condition?.kind !== 'count_assert' || condition.target.filter === 'hidden') return undefined;
  return { kind, condition, effect, limit: MAX_CONTROL_ITERATIONS };
}

export function describeControlFlow(step: ControlFlow): string {
  if (step.kind === 'if') return `If ${step.conditionText}, ${describePrimitive(step.effect)}`;
  const count = `${step.condition.expected} visible ${describeTarget(step.condition.target, true)}`;
  const stop = step.kind === 'until' ? `exactly ${count}` : `at least ${count}`;
  return `${describePrimitive(step.effect)} until there are ${stop}. Check after each click, up to ${step.limit} clicks.`;
}

/** An unreadable or ambiguous state must not be treated as a false predicate. */
export function evaluateCondition(condition: DomQuery, snapshot: PageSnapshot) {
  const result = evaluateDomQuery(condition, { snapshot });
  if (result.outcome === 'failed' && 'assert' in condition) {
    const question = evaluateDomQuery({ ...condition, assert: false }, { snapshot });
    if (question.outcome === 'inconclusive') return question;
  }
  return result;
}
