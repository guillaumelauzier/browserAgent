import { ACTOR_SYSTEM, CONDITION_SYSTEM } from '../prompts';
import { requestToolCall } from '../llm';
import { renderContext } from '../context/ContextManager';
import { parseDecision, toolsFor } from '../tools/browserTools';
import type { AgentContext, AgentDecision, ChatMessage, ModelProvider, ToolCall } from '../types';

/** A call to a tool that exists for this step but was pruned from the offer (PERF-05). It is never parsed or run. */
class PrunedToolCall extends Error {
  constructor(readonly call: ToolCall) {
    super(`Tool "${call.name}" was not offered.`);
    this.name = 'PrunedToolCall';
  }
}

/** Chooses the next decision for a step with one stateless model call. */
export class ActionSelector {
  /** Steps whose pruned tool set turned out too small: their later decisions get every tool. */
  private readonly widened = new Set<string>();

  constructor(private readonly provider: ModelProvider) {}

  /**
   * `onRefused` is told when the model called a tool that was pruned from this
   * step (PERF-05): the call is refused, never run, and the same decision is
   * asked again with the step's full tool set (the set offered before pruning).
   */
  async decide(ctx: AgentContext, signal?: AbortSignal, onCall?: (round: number) => void, onRefused?: (tool: string) => void): Promise<AgentDecision> {
    const opts = { vision: !!ctx.vision, screenshot: !!ctx.screenshot, ocr: !!ctx.ocr, delegate: !!ctx.delegation, readOnly: !!ctx.readOnly };
    const all = toolsFor(ctx.stepKind, opts);
    const pruned = ctx.toolNeeds && !this.widened.has(ctx.currentStep) ? toolsFor(ctx.stepKind, { ...opts, needs: ctx.toolNeeds }) : all;
    const text = renderContext(ctx);
    // A screenshot goes with this one decision only, after the text that explains it.
    const content: ChatMessage['content'] = ctx.screenshot ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: ctx.screenshot.image } }] : text;
    const messages: ChatMessage[] = [
      { role: 'system', content: ctx.stepKind === 'condition' ? CONDITION_SYSTEM : ACTOR_SYSTEM },
      { role: 'user', content },
    ];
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
      return (await ask(pruned, messages)).value;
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
