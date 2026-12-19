import { ACTOR_SYSTEM, CONDITION_SYSTEM } from '../prompts';
import { requestToolCall } from '../llm';
import { renderContext } from '../context/ContextManager';
import { parseDecision, toolsFor } from '../tools/browserTools';
import type { AgentContext, AgentDecision, ChatMessage, ModelProvider } from '../types';

/** Chooses the next decision for a step with one stateless model call. */
export class ActionSelector {
  constructor(private readonly provider: ModelProvider) {}

  async decide(ctx: AgentContext, signal?: AbortSignal, onCall?: (round: number) => void): Promise<AgentDecision> {
    const tools = toolsFor(ctx.stepKind, { vision: !!ctx.vision, screenshot: !!ctx.screenshot, ocr: !!ctx.ocr, delegate: !!ctx.delegation, readOnly: !!ctx.readOnly });
    const text = renderContext(ctx);
    // A screenshot goes with this one decision only, after the text that explains it.
    const content: ChatMessage['content'] = ctx.screenshot ? [{ type: 'text', text }, { type: 'image_url', image_url: { url: ctx.screenshot.image } }] : text;
    const { value } = await requestToolCall({
      provider: this.provider,
      messages: [
        { role: 'system', content: ctx.stepKind === 'condition' ? CONDITION_SYSTEM : ACTOR_SYSTEM },
        { role: 'user', content },
      ],
      tools,
      parse: (call) => parseDecision(call, tools),
      ...(signal && { signal }),
      ...(onCall && { onCall }),
    });
    return value;
  }
}
