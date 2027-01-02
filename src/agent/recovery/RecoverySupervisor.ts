import type { TimeoutDetails } from '../types';
import type { BrowserAction, ElementTarget } from '../../shared/types/actions';
import type { ActionResult, ResolvedElement } from '../../shared/types/results';
import type { RecoveryDecision } from '../types';
import { isIdempotent } from '../tools/browserTools';
import { classifyActionResult, classifyProviderError, type FailureClassification } from './failureTaxonomy';
import { describeLocalProvider, type LocalProviderKind } from '../providers/localProviders';

/**
 * Recovery supervisor (Milestone 8). Decides what happens after a failure, in
 * three tiers:
 *  1. deterministic: a bounded retry, only of an action that cannot duplicate an effect;
 *  2. bounded replanning: the model sees the error with a fresh page and chooses again,
 *     at most `maxReplansPerStep` times per step and `maxReplansPerTask` per task;
 *  3. escalation: the user decides.
 * It also vets what the model proposes after a failure: an action whose earlier
 * attempt may already have taken effect is never repeated without the user.
 */
export interface RecoveryLimits {
  /** Automatic retries of one idempotent action. */
  maxRetries: number;
  /** Failed actions in a row within a step before asking the user. */
  maxConsecutiveFailures: number;
  /** Failure-driven replans within one step. */
  maxReplansPerStep: number;
  /** Failure-driven replans in the whole task (reset when the user answers). */
  maxReplansPerTask: number;
  /**
   * Automatic page re-reads in one step after an element went stale (#144):
   * re-rendered, removed, or from before a navigation. Each one re-reads the
   * page and lets the model choose again; none counts as a replan.
   */
  maxStaleRefreshesPerStep: number;
}

export const DEFAULT_RECOVERY_LIMITS: RecoveryLimits = { maxRetries: 2, maxConsecutiveFailures: 4, maxReplansPerStep: 6, maxReplansPerTask: 24, maxStaleRefreshesPerStep: 3 };

/** An action that failed after it may have touched the page. */
export interface UncertainAction {
  stepKey: string;
  action: BrowserAction;
  /** What the action resolved to, if the controller got that far. */
  target?: { role: string; name: string };
  summary: string;
  code: string;
  at: number;
}

/** Persisted on the task, so limits and the uncertain action survive a restart. */
export interface RecoveryLedger {
  replans: number;
  uncertain?: UncertainAction;
  /** The owner said that this action of unknown outcome did happen: it is not done again in its step (#538). */
  happened?: UncertainAction;
}

export interface StepRecoveryState {
  stepKey: string;
  /** Attempts of this exact action so far (1 = first try). */
  attempt: number;
  /** Failed actions in a row within the current step. */
  consecutiveFailures: number;
  /** Failure-driven replans so far in this step. */
  stepReplans: number;
  /** Automatic re-reads after a stale element so far in this step (#144). */
  staleRefreshes?: number;
  summary?: string;
  now?: number;
}

export interface RecoveryOutcome {
  decision: RecoveryDecision | null;
  classification: FailureClassification | null;
  /** The decision was a replan that counted towards the limits. */
  countedReplan: boolean;
}

/** Looks up an element of the current snapshot by ref. */
export type ElementLookup = (ref: string) => Pick<ResolvedElement, 'role' | 'name'> | undefined;

const norm = (s?: string) => (s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Ways to recognise a target: its ref, and its role and name when known. */
function targetKeys(target: ElementTarget | undefined, resolved?: { role: string; name: string }): string[] {
  if (!target) return [];
  const keys: string[] = [];
  if (target.ref) keys.push(`ref:${target.ref}`);
  if (resolved && (resolved.role || resolved.name)) keys.push(`rn:${norm(resolved.role)}|${norm(resolved.name)}`);
  if (target.role || target.name) keys.push(`rn:${norm(target.role)}|${norm(target.name)}`);
  const { ref: _r, nth: _n, ...rest } = target;
  if (!target.ref && !target.role && !target.name) keys.push(`t:${canonical(rest)}`);
  return keys;
}

/** True when `b` would do what `a` did: same kind, same parameters, same element. */
export function sameEffect(a: BrowserAction, aTarget: { role: string; name: string } | undefined, b: BrowserAction, lookup?: ElementLookup): boolean {
  if (a.type !== b.type) return false;
  const params = (x: BrowserAction) => {
    const { tabId: _t, timeoutMs: _o, ...rest } = x as BrowserAction & { target?: ElementTarget };
    delete (rest as { target?: unknown }).target;
    return canonical(rest);
  };
  if (params(a) !== params(b)) return false;
  const ta = (a as { target?: ElementTarget }).target;
  const tb = (b as { target?: ElementTarget }).target;
  if (!ta && !tb) return true;
  const resolvedB = tb?.ref ? lookup?.(tb.ref) : undefined;
  const ka = new Set(targetKeys(ta, aTarget));
  return targetKeys(tb, resolvedB).some((k) => ka.has(k));
}

export class RecoverySupervisor {
  constructor(readonly limits: RecoveryLimits = DEFAULT_RECOVERY_LIMITS) {}

  /**
   * Decides after an action result. Updates `ledger` (an uncertain action is
   * recorded; counted replans are added).
   */
  afterResult(result: ActionResult, s: StepRecoveryState, ledger?: RecoveryLedger): RecoveryOutcome {
    if (result.success) {
      if (result.verification.status === 'no_observable_change' && !isIdempotent(result.action)) {
        return { decision: { kind: 'reselect', note: 'The previous action ran but nothing visibly changed. Do NOT blindly repeat it; inspect the page first.' }, classification: null, countedReplan: false };
      }
      return { decision: null, classification: null, countedReplan: false };
    }
    const c = classifyActionResult(result)!;
    const out = (decision: RecoveryDecision, countedReplan = false): RecoveryOutcome => ({ decision, classification: c, countedReplan });

    if (c.class === 'uncertain_effect' && ledger) {
      const u: UncertainAction = { stepKey: s.stepKey, action: result.action, summary: s.summary ?? result.action.type, code: c.code, at: s.now ?? Date.now() };
      if (result.target) u.target = { role: result.target.role, name: result.target.name };
      ledger.uncertain = u;
    }
    // A stale element (#144): nothing happened. The page is read again and the model chooses from what is there now, a
    // bounded number of times; the user is never asked to resolve an element reference.
    if (c.code === 'STALE_REF') {
      if ((s.staleRefreshes ?? 0) < this.limits.maxStaleRefreshesPerStep) return out({ kind: 'reselect', note: staleNote(result) });
      return out({
        kind: 'ask_user',
        question: `The page kept changing while I tried to use it: the control I chose was re-rendered or removed ${s.staleRefreshes ?? 0} times in a row, so nothing was done. Wait until the page has finished updating, then answer "continue", or stop the task.`,
      });
    }
    if (s.consecutiveFailures >= this.limits.maxConsecutiveFailures) {
      return out({ kind: 'ask_user', question: `I keep failing on this step (last error: ${c.message}). How should I proceed?` });
    }
    switch (c.class) {
      case 'permission': {
        // The host only: a full address can identify a private page or conversation (#144).
        const url = siteOf(result.error?.details?.url as string | undefined);
        return out({ kind: 'ask_user', question: c.code === 'PERMISSION_REQUIRED' ? `I need access to ${url}. Grant it with "Allow" at the top of the panel, then answer "done" to continue.` : `${c.message} Answer "done" once it is resolved.` });
      }
      case 'user_decision':
        return out({ kind: 'ask_user', question: 'You rejected that action. How would you like me to continue with this step?' });
      case 'budget':
        return out({ kind: 'ask_user', question: `${c.message} Raise the limit or tell me how to continue.` });
      case 'transient':
      case 'navigation':
        if (c.retrySafe && isIdempotent(result.action) && s.attempt <= this.limits.maxRetries) return out({ kind: 'retry', delayMs: 400 * s.attempt });
        break;
      default:
        break;
    }
    // Tier 2: bounded replanning.
    if (ledger) {
      if (s.stepReplans >= this.limits.maxReplansPerStep) {
        return out({ kind: 'ask_user', question: `I have tried ${s.stepReplans} different approaches on this step and the last one failed (${c.message}). How should I proceed?` });
      }
      if (ledger.replans >= this.limits.maxReplansPerTask) {
        return out({ kind: 'ask_user', question: `This task has needed ${ledger.replans} recoveries from failed actions, the limit for one task. Last error: ${c.message}. Tell me how to continue, or stop the task.` });
      }
      ledger.replans++;
    }
    return out({ kind: 'reselect', note: replanNote(c, s.summary) }, !!ledger);
  }

  /**
   * Checks an action the model proposes. Returns null when it may run, or the
   * decision to take instead. Repeating an action whose earlier attempt may have
   * taken effect is unsafe: the user decides.
   */
  vet(action: BrowserAction, ledger: RecoveryLedger | undefined, lookup?: ElementLookup): RecoveryDecision | null {
    const u = ledger?.uncertain;
    if (!u || !sameEffect(u.action, u.target, action, lookup)) return null;
    return {
      kind: 'ask_user',
      question: `I tried "${u.summary}" and the result is unknown (${u.code}); it may already have happened. Check the page: answer "it happened" to continue without repeating it, or "repeat it" to let me do it again.`,
    };
  }
}

/** What the model is told after a stale element: the page was read again, choose from it (#144). */
function staleNote(result: ActionResult): string {
  const reason = result.error?.details?.reason;
  const why =
    reason === 'navigated' || reason === 'unknown'
      ? 'the page moved to another address or was reloaded since it was listed'
      : reason === 'changed'
        ? 'the page re-rendered it as a different control'
        : 'the page re-rendered or removed it';
  return `Nothing was done: the element you chose is gone (${why}). The page has been read again: choose only from CURRENT PAGE below. Do not ask the user about elements.`;
}

function replanNote(c: FailureClassification, summary?: string): string {
  switch (c.class) {
    case 'uncertain_effect':
      return `The outcome of the previous action${summary ? ` ("${summary}")` : ''} is UNKNOWN (${c.code}: ${c.message}). It may already have happened. Inspect the page to find out; do NOT repeat it. If you cannot tell, ask the user.`;
    case 'restricted_page':
      return 'The current page cannot be automated (browser-internal page). Navigate to a website.';
    case 'policy':
      return `That action is blocked by policy: ${c.message}. Choose a different approach or ask the user.`;
    case 'stale_approval':
      return `The approved action was not performed: ${c.message} Look at the current page and propose the action again if it is still needed.`;
    case 'targeting':
      return `Previous action failed: ${c.message}. Use refs from the current snapshot.`;
    case 'tab_gone':
      return 'The tab no longer exists. List tabs or open a new one.';
    default:
      return `Previous action failed (${c.code}): ${c.message}.`;
  }
}

/**
 * What to do about a request that ran out of time (#144), from which limit
 * fired and what had arrived: a model that never started is a different
 * problem from one that reasons for minutes.
 */
export function timeoutAdvice(t: TimeoutDetails | undefined, localName?: string): string {
  const who = localName ?? 'The model provider';
  const where = 'Settings → Model provider → Timeouts';
  if (!t) return localName ? `${who} did not answer in time. See ${where}; a smaller model or Reasoning: Auto shortens answers.` : 'The model provider did not answer in time.';
  const s = (ms: number) => `${Math.round(ms / 1000)} s`;
  // The provider's message already says what arrived and when; this adds the likely cause and where to change it.
  switch (t.limit) {
    case 'first_token':
      return `The model was still loading or reading the prompt.${localName === 'Ollama' ? ' Check `ollama ps`: if the model is not listed it is loaded again for each request (set OLLAMA_KEEP_ALIVE); a large context size also slows the first token.' : ''} The first-token limit is in ${where}.`;
    case 'idle':
      return `The answer started${t.firstTokenMs !== undefined ? ` after ${s(t.firstTokenMs)}` : ''} and then stopped arriving (the server may be overloaded or swapping). The idle limit is in ${where}.`;
    case 'reasoning_budget':
      return `It was asked again with reasoning off and did not answer either. Set Reasoning to Off, or use a model that answers directly.`;
    default:
      return t.streamed
        ? `The answer was still arriving. Reasoning: Auto or Off shortens answers; the phase limits are in ${where}.`
        : `Turn on "Stream answers" in ${where} to see progress and to detect a stalled answer early.`;
  }
}

/** What the user is told when a model request fails; the task pauses and nothing is retried behind their back. */
export function providerEscalation(err: unknown, provider?: { kind?: LocalProviderKind; model?: string; baseUrl?: string }): { classification: FailureClassification; message: string } {
  const c = classifyProviderError(err);
  const local = provider?.kind ? describeLocalProvider(provider.kind) : undefined;
  const model = provider?.model ? `"${provider.model}"` : 'the model';
  const hint: Partial<Record<FailureClassification['class'], string>> = {
    provider_offline: local ? `${local.name} is not reachable at ${provider?.baseUrl ?? 'its address'}. ${local.startHint}` : 'The model provider cannot be reached. Check the network and the base URL.',
    provider_timeout: timeoutAdvice((err as { details?: { timeout?: TimeoutDetails } } | undefined)?.details?.timeout, local?.name),
    provider_missing_model: local ? `${local.name} does not have ${model}. ${local.pullHint(provider?.model ?? '<model>')}` : 'Check the base URL and the model name.',
    provider_auth: local ? `${local.name} refused the request (see above).` : 'The provider refused the API key.',
    provider_rate_limited: 'The provider is rate limiting requests. Wait, then resume.',
    provider_context_overflow: local ? `The conversation is longer than ${model}'s context window. ${local.contextHint}` : 'The request is longer than the model\'s context window.',
    // This is about these answers, not the model's capability (#144): Test connection checks the capability, and
    // "Test tool calling" shows what one synthetic tool request returns.
    provider_invalid_output: local
      ? `${model} answered without a usable tool call. That is a problem with these answers, not proof that the model lacks tool calling: Settings → Model provider → "Test tool calling" sends one synthetic request and shows what came back.${(err as { details?: { answer?: { callInReasoning?: boolean; finishReason?: string } } } | undefined)?.details?.answer?.callInReasoning ? ' The model wrote its tool call inside its reasoning: set Reasoning to Off.' : (err as { details?: { finishReason?: string } } | undefined)?.details?.finishReason === 'length' ? ' The answer was cut off: set Reasoning to Off, or raise the context size.' : ' Try Reasoning: Off.'}`
      : 'The model did not produce a usable answer.',
  };
  const extra = hint[c.class];
  return { classification: c, message: `${c.message}${extra ? ` ${extra}` : ''} The task is paused; fix the issue and press Resume.` };
}

/** The host of a URL for a message to the user, or "this site". */
function siteOf(url: string | undefined): string {
  if (!url) return 'this site';
  try {
    return new URL(url).host || 'this site';
  } catch {
    return 'this site';
  }
}
