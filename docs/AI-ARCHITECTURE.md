# AI architecture

Existing modules: src/agent/interpreter/TaskInterpreter.ts, planner/TaskPlanner.ts, selector/ActionSelector.ts, context/ContextManager.ts, verification/ResultVerifier.ts, recovery/ErrorRecoveryManager.ts, orchestrator/ExecutionOrchestrator.ts and providers/OpenAICompatibleProvider.ts. The background composes the provider and routes actions through BrowserController. See [architecture](ARCHITECTURE.md).

```mermaid
flowchart TD
 A[User goal] --> B[Interpreter and planner]
 B --> C[Execution orchestrator]
 C --> D[Action selector and provider]
 D --> E[BrowserController policy and approval]
 E --> F[Verification]
 F --> C
 F --> G[Recovery or user escalation]
 G --> C
```

Provider independence is the goal; current implementation is OpenAI-compatible. Page content is untrusted. Consent, validated tools, action budgets and deterministic gates remain authoritative. Local Ollama/llama.cpp evaluation, capability routing, cost accounting and persistent learning are proposed, not verified features. Track #9–#11.

## Provider and task contracts

Source: [agent types](../src/agent/types.ts), [LLM helper](../src/agent/llm.ts), [recovery manager](../src/agent/recovery/ErrorRecoveryManager.ts).

ModelProvider.complete accepts messages, optional tools, tool choice, temperature, token cap and abort signal; returns a message, finish reason and optional usage. Configuration includes base URL, model, vision capability flag and timeout. A vision flag is not evidence of a working visual engine. UI receives only key presence and hint.

TaskSpec contains goal, inputs, constraints, success criteria and required outputs. Plan has revision and nested subgoal, condition, loop and ask-user steps. TaskRecord stores status, variables, completed step keys, tab, owned and opened tabs, active running time, in-flight action, pending input, log and statistics. Tab ownership and budgets (#20) are deterministic checks in `taskGuards.ts`, applied before execution. Terminal states are completed, failed and stopped; paused and awaiting_user are not terminal.

The tool helper requests one decision per turn, validates the first tool call, ignores additional calls by design and defaults to two correction rounds. Invalid arguments receive bounded correction; failure raises MODEL_ERROR. Do not confuse a model's step_done evidence with independent verification.

## Recovery policy

| Condition | Current recovery manager behavior |
|---|---|
| Missing permission | Ask user |
| Rejected approval | Ask user |
| Stale, ambiguous or missing target | Reselect from fresh snapshot |
| Transient failure on idempotent action | Bounded retry (two retries) |
| Non-idempotent action with no observable change | Reinspect; do not blindly repeat |
| Four consecutive failures | Ask user |

## Proposed model routing and evaluation

Before adding a provider, test tool-schema adherence, cancellation, finish reasons, context limits, latency, usage reporting and privacy. Route only to user-approved origins; local endpoints are not automatically trusted. Track reported token usage separately from unknown usage; never infer exact cost without provider pricing. Maintain a held-out evaluation set with deterministic oracles, injection cases and recovery scenarios. Local recovery and routing remain #9; memory #10; specialized orchestration #11. The proposed M10 delegation contracts (capability narrowing, budget reservation, fenced leases, failure propagation) are specified in [multi-agent orchestration](MULTI-AGENT-ORCHESTRATION.md) and modelled by a simulation in `src/agent/multi/`; they are not runtime features.
