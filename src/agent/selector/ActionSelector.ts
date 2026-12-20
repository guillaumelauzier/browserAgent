import { ACTOR_SYSTEM, CONDITION_SYSTEM } from '../prompts';
import { DEFAULT_TOOL_CALL_TOKENS, requestToolCall } from '../llm';
import { contextSections, renderContext, renderFollowUp, sentContext, sentFrom, type SentContext } from '../context/ContextManager';
import { DEFAULT_CONTEXT_TOKENS, estimateTokens } from '../context/compress';
import { parseDecision, toolsFor } from '../tools/browserTools';
import type { AgentContext, AgentDecision, ChatMessage, ModelProvider, ToolCall, ToolDefinition } from '../types';
import type { BrowserAction } from '../../shared/types/actions';
import type { ActionResult } from '../../shared/types/results';

/**
 * PERF-08 (#174): consecutive decisions on one document continue one conversation, so the page
 * already sent is not sent again (`unchanged`) or only its changes are (a delta).
 */
export interface DecisionThreadOptions {
  /** The model's runtime context in tokens (Ollama's num_ctx), when known; default 4,096. */
  contextTokens?: () => Promise<number | undefined>;
  /**
   * Model requests made for the task so far, by any component. A follow-up is only sent when no
   * other request went out since this conversation's last one, so a local server's prompt cache
   * (one slot) still holds the conversation.
   */
  requests: () => number;
}

/** A follow-up is sent only when it saves at least this share, and this many tokens, of what a stateless message would add. */
export const MIN_SAVING_SHARE = 0.25;
export const MIN_SAVING_TOKENS = 128;

/** Follow-up messages per conversation before it starts again with a stateless message. */
export const MAX_FOLLOW_UPS = 8;

/** What a PERF-08 follow-up sent (diagnostics and tests). */
export type DecisionTurn = { kind: 'stateless'; reason: string } | { kind: 'follow_up'; page: 'unchanged' | 'delta' | 'full' | 'none' };

/**
 * PERF-08 safety points: after one of these, the next decision starts a new conversation with the full view,
 * whatever the page looks like (never `unchanged` or a delta).
 * - `navigation`: a page load or a tab change, even when the document id and address look the same;
 * - `failure`: an action that ran and failed (a stale ref, a timeout, a refused approval, an error);
 * - `uncertain`: an action that ran without the expected change (`no_observable_change`) or with a contradicted one;
 * - `approval`: an action the owner approved (time passed, and the page may have changed in other ways).
 * A refusal before dispatch is not one of them: nothing ran, the refused ref is no longer listed, and the
 * reason is in the next message.
 */
export type FreshViewReason = 'navigation' | 'failure' | 'uncertain' | 'approval';

/** Actions after which the page is another page, or another tab's. */
const NAVIGATION_ACTIONS: ReadonlySet<BrowserAction['type']> = new Set(['navigate', 'back', 'forward', 'reload', 'openTab', 'switchTab', 'closeTab']);

/** PERF-08: whether the decision after this action result must see the full view (see FreshViewReason). */
export function freshViewAfter(action: Pick<BrowserAction, 'type'>, result: Pick<ActionResult, 'success' | 'verification' | 'approved'>): FreshViewReason | undefined {
  if (!result.success) return 'failure';
  if (result.approved) return 'approval';
  if (NAVIGATION_ACTIONS.has(action.type)) return 'navigation';
  if (result.verification.status === 'no_observable_change' || result.verification.status === 'failed') return 'uncertain';
  return undefined;
}

interface Thread {
  kind: AgentContext['stepKind'];
  tools: string;
  messages: ChatMessage[];
  sent: SentContext;
  followUps: number;
  /** `requests()` right after this conversation's last request. */
  requestsAfter: number;
}

function commonPrefix(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

const messageTokens = (messages: readonly ChatMessage[], tools: readonly ToolDefinition[]) =>
  estimateTokens(messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')) + (m.toolCalls ? JSON.stringify(m.toolCalls) : '')).join('\n') + JSON.stringify(tools));

/** A call to a tool that exists for this step but was pruned from the offer (PERF-05). It is never parsed or run. */
class PrunedToolCall extends Error {
  constructor(readonly call: ToolCall) {
    super(`Tool "${call.name}" was not offered.`);
    this.name = 'PrunedToolCall';
  }
}

/**
 * Chooses the next decision for a step with one model call: stateless, or (PERF-08, with `threads`)
 * a follow-up message in the conversation of the decision before it on the same document.
 */
export class ActionSelector {
  /** Steps whose pruned tool set turned out too small: their later decisions get every tool. */
  private readonly widened = new Set<string>();

  /** PERF-08: the conversation the next decision may continue (absent: the next decision is stateless). */
  private thread: Thread | undefined;
  /** PERF-08: why the next decision must start again with the full view (set by `restart`). */
  private fresh: FreshViewReason | undefined;
  /** What the last decision sent (PERF-08 diagnostics and tests). */
  lastTurn: DecisionTurn | undefined;

  /** Without `threads`, every decision is one stateless call (the behaviour before PERF-08). */
  constructor(
    private readonly provider: ModelProvider,
    private readonly threads?: DecisionThreadOptions,
  ) {}

  /**
   * PERF-08: the next decision starts a new conversation with the full view (a stateless message), whatever
   * the page. The orchestrator calls this after a navigation, a failed or uncertain action, or an approval
   * (freshViewAfter). Without `threads` it changes nothing: every decision is stateless already.
   */
  restart(reason: FreshViewReason): void {
    this.thread = undefined;
    this.fresh = reason;
  }

  /**
   * PERF-08: the messages for this decision. A follow-up continues the last conversation only when
   * everything a local prompt cache needs still holds: same kind of decision (system prompt), same
   * tool set, the same document and address, no screenshot, no other model request in between, and
   * the whole conversation still fits the model's context. Otherwise: one stateless message.
   */
  private async messagesFor(ctx: AgentContext, tools: readonly ToolDefinition[], system: string): Promise<{ messages: ChatMessage[]; sent?: SentContext; followUps?: number }> {
    const stateless = (reason: string, rendered?: string) => {
      this.lastTurn = { kind: 'stateless', reason };
      // Rendered once: the text, and what a later follow-up compares against (PERF-08 only).
      const sections = this.threads && !ctx.screenshot && rendered === undefined ? contextSections(ctx) : undefined;
      const text = rendered ?? (sections ? sections.sections.map((s) => s.text).join('\n\n') : renderContext(ctx));
      // A screenshot goes with this one decision only, after the text that explains it.
      const content: ChatMessage['content'] = ctx.screenshot ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: ctx.screenshot.image } }] : text;
      return { messages: [{ role: 'system', content: system }, { role: 'user', content }] as ChatMessage[], ...(sections && { sent: sentFrom(ctx, sections) }) };
    };
    const t = this.thread;
    const fresh = this.fresh;
    this.thread = undefined;
    this.fresh = undefined;
    if (!this.threads) return stateless('off');
    if (!t) return stateless(fresh ?? 'first');
    if (ctx.screenshot) return stateless('screenshot');
    if (t.kind !== ctx.stepKind) return stateless('kind');
    if (t.tools !== tools.map((x) => x.name).join(',')) return stateless('tools');
    if (this.threads.requests() !== t.requestsAfter) return stateless('other_request');
    if (t.followUps >= MAX_FOLLOW_UPS) return stateless('length');
    const f = renderFollowUp(ctx, t.sent);
    if (!f) return stateless('document');
    const messages: ChatMessage[] = [...t.messages, { role: 'user', content: f.text }];
    // Cheaper only: what a prompt cache holding this conversation must still evaluate. A follow-up adds the last answer and the
    // new message; a stateless message shares its start with the conversation's first message (same system prompt and tools).
    const first = typeof t.messages[1]?.content === 'string' ? t.messages[1].content : '';
    const statelessNew = estimateTokens(f.stateless.slice(commonPrefix(first, f.stateless)));
    const followNew = messageTokens(messages.slice(t.messages.length - 2), []);
    const restart = (reason: string) => ({ ...stateless(reason, f.stateless), sent: f.sent });
    // Worth a longer prompt only for a clear saving (a large page that changed little); otherwise the stateless message, as before.
    if (followNew > statelessNew * (1 - MIN_SAVING_SHARE) || statelessNew - followNew < MIN_SAVING_TOKENS) return restart('not_cheaper');
    const context = (await this.threads.contextTokens?.().catch(() => undefined)) ?? DEFAULT_CONTEXT_TOKENS;
    // Room for the answer and a 10 % margin, as promptBudget leaves.
    if (messageTokens(messages, tools) > context - DEFAULT_TOOL_CALL_TOKENS - Math.ceil(context * 0.1)) return restart('context');
    this.lastTurn = { kind: 'follow_up', page: f.page };
    return { messages, sent: f.sent, followUps: t.followUps + 1 };
  }

  /**
   * `onRefused` is told when the model called a tool that was pruned from this
   * step (PERF-05): the call is refused, never run, and the same decision is
   * asked again with the step's full tool set (the set offered before pruning).
   */
  async decide(ctx: AgentContext, signal?: AbortSignal, onCall?: (round: number) => void, onRefused?: (tool: string) => void): Promise<AgentDecision> {
    const opts = { vision: !!ctx.vision, screenshot: !!ctx.screenshot, ocr: !!ctx.ocr, delegate: !!ctx.delegation, readOnly: !!ctx.readOnly };
    const all = toolsFor(ctx.stepKind, opts);
    const pruned = ctx.toolNeeds && !this.widened.has(ctx.currentStep) ? toolsFor(ctx.stepKind, { ...opts, needs: ctx.toolNeeds }) : all;
    const system = ctx.stepKind === 'condition' ? CONDITION_SYSTEM : ACTOR_SYSTEM;
    const { messages, sent, followUps } = await this.messagesFor(ctx, pruned, system);
    const before = this.threads?.requests();
    const ask = (tools: typeof all, msgs: ChatMessage[]) =>
      requestToolCall({
        provider: this.provider,
        messages: msgs,
        tools,
        parse: (call) => {
          // Known to the step but not offered: refused here, before any parsing, so it can never be executed.
          if (tools !== all && !tools.some((t) => t.name === call.name) && all.some((t) => t.name === call.name)) throw new PrunedToolCall(call);
          return parseDecision(call, tools);
        },
        ...(signal && { signal }),
        ...(onCall && { onCall }),
      });
    try {
      const { value, call } = await ask(pruned, messages);
      // Only after a single request: correction rounds are not part of the recorded conversation.
      if (this.threads && !ctx.screenshot && this.threads.requests() === (before ?? 0) + 1) {
        // PERF-08: the next decision may continue from here. The answer is acknowledged; what it did is in the next message's history.
        this.thread = {
          kind: ctx.stepKind,
          tools: pruned.map((x) => x.name).join(','),
          messages: [...messages, { role: 'assistant', content: null, toolCalls: [call] }, { role: 'tool', toolCallId: call.id, content: 'Received. Its outcome is in the next message.' }],
          sent: sent ?? sentContext(ctx),
          followUps: followUps ?? 0,
          requestsAfter: this.threads.requests(),
        };
      }
      return value;
    } catch (e) {
      if (!(e instanceof PrunedToolCall)) throw e;
      this.widened.add(ctx.currentStep);
      onRefused?.(e.call.name);
      return (
        await ask(all, [
          ...messages,
          { role: 'assistant', content: null, toolCalls: [e.call] },
          { role: 'tool', toolCallId: e.call.id, content: `Refused: "${e.call.name}" was not offered in that request, so it was not run. Every tool for this step is offered now; call exactly one.` },
        ])
      ).value;
    }
  }
}
