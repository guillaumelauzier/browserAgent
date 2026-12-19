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

## Plan progression (Live Test 04)

An approved multi-step plan advances on verified browser state, not on the
model's say-so alone (`src/agent/orchestrator/planAdvance.ts`):

| Situation | Behavior |
|---|---|
| Navigation-only step with its own destination ("Navigate to <url>", "Navigate to iana.org") | Opened directly, with no model decision, through the same checks as any navigation (budget, read-only, tab access, domain rules, delegation, the approval gate); done when the navigation is verified at that address. If the browser ends elsewhere, the model continues the step (hybrid) |
| A model's navigation in such a step | Done as soon as it is verified at the step's address; no further decision |
| Step that only reads the page title or address | Read from the browser's tab record, with no model decision; the general read path is used while the tab is still loading |
| Every step completed this way | The completion report is built from the verified results ("Opened … (destination verified). Page title: "…"."), with no summary model call |
| Model asks "what next?" in an act step | Not sent to the owner the first time (a note points to the plan); asked again it reaches the owner once; asked again after the owner's answer, the task pauses with the reason |
| Model asks about internal element refs | Never sent to the owner; asked again in the step, the task pauses with the reason |
| Click, typing or other page interaction in a navigation-only step with a known address | Refused before execution (POLICY_BLOCKED) |
| Step that clicks a button or link the owner named ("Click the Add Element button exactly once") | Live Test 05 click-and-verify engine (`clickVerify.ts`): one visible, enabled control with that role and accessible name on a complete DOM snapshot is clicked the number of times asked, through the same checks and approval gate, with no model decision. Several matches, no match, a truncated snapshot or a name the owner did not write → the model |
| Step or instruction that names a result ("Verify that one Delete button appears") | Checked on DOM snapshots (name, visibility, count, against the count before the click), before any screenshot or OCR; met → the step is done, no replanning |
| A further click on that named control once the asked count is reached | Refused before execution, whoever proposes it |
| "Complete the task" step after completed steps | Done with no browser action |
| A refused proposal | Its element ref is withdrawn from the page shown to the model for the rest of the step |
| The same refused proposal again (2nd time), or 4 refusals in a step | No further inference on the step: a step with its own destination is opened directly; any other step goes to the bounded plan revision (approved by the owner), then to the owner |

Every decision prompt carries the task goal, the owner's original
instruction, the authorization limits (mode, task and settings domain rules),
the plan with `[done]`/`[now]`/`[next]` markers, the verified results so far
and the owner's answers, independent of the 14-entry history window. They
come from the task's own record only: nothing carries over from another task.
`npm run bench:multistep` measures the target workflow (deterministic,
hybrid, refusal loop) with fakes; it is not a live measurement. Approval
gates, read-only enforcement and domain rules are unchanged: the shortcuts
only skip a model decision for a read or a completion check, never an
approval.

## Proposed model routing and evaluation

Before adding a provider, test tool-schema adherence, cancellation, finish reasons, context limits, latency, usage reporting and privacy. Route only to user-approved origins; local endpoints are not automatically trusted. Track reported token usage separately from unknown usage; never infer exact cost without provider pricing. Maintain a held-out evaluation set with deterministic oracles, injection cases and recovery scenarios. Local recovery and routing remain #9; memory #10; specialized orchestration #11. The proposed M10 delegation contracts (capability narrowing, budget reservation, fenced leases, failure propagation) are specified in [multi-agent orchestration](MULTI-AGENT-ORCHESTRATION.md) and modelled by a simulation in `src/agent/multi/`; they are not runtime features.
