import { ACTOR_SYSTEM, CONDITION_SYSTEM } from '../prompts';
import { requestToolCall } from '../llm';
import { renderContext } from '../context/ContextManager';
import { parseDecision, toolsFor } from '../tools/browserTools';
import type { AgentContext, AgentDecision, ModelProvider } from '../types';

/** Chooses the next decision for a step with one stateless model call. */
export class ActionSelector {
  constructor(private readonly provider: ModelProvider) {}

  async decide(ctx: AgentContext, signal?: AbortSignal, onCall?: () => void): Promise<AgentDecision> {
    const tools = toolsFor(ctx.stepKind);
    const { value } = await requestToolCall({
      provider: this.provider,
      messages: [
        { role: 'system', content: ctx.stepKind === 'condition' ? CONDITION_SYSTEM : ACTOR_SYSTEM },
        { role: 'user', content: renderContext(ctx) },
      ],
      tools,
      parse: (call) => parseDecision(call, tools),
      ...(signal && { signal }),
      ...(onCall && { onCall }),
    });
    return value;
  }
}
