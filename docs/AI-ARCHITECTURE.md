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
| Step that only reads the page title or address | Read from the browser's tab record, with no model decision; the general read path is used while the tab is still loading, and its answer is also recorded with no summary model call |
| An action that starts a navigation (#279: a click, Enter, a select or check whose result reports "page started navigating", "page navigated to" or "URL changed to") | Before the next step, the task's own tab is polled (`navigationSettle.ts`, at most 15 s) until the new document has committed and loaded, or the address has changed in the page (history API). The settled tab (address, title) is recorded as the task's document, and field and selection references from the old document are dropped. A navigation the browser never starts (1.5 s) leaves the page as it was. One still loading when the wait ends leaves the action unverified and the document `pending`: a read waits for it again, never uses the tab record meanwhile, and never accepts a page read still at the address the task left (it asks the owner instead) |
| "Click the X link and report the resulting page title" (and its address) | Planned without the model (`deterministic/clickThenRead.ts`): the click primitive, then that read of the settled tab, with no model call at all. Any other wording or a further clause goes to the model or the compiler as before |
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

## Completion claims (#538)

A step the model reports as done is checked before it counts: against what was done, against what the page shows, and for the last step or a doubtful one by a second reading of the page. What nobody can confirm goes to the owner. Rules, records and measured results: [agent evaluation](AGENT-EVALUATION.md). The flag is `verifyClaims` in `OrchestratorDeps`, on in the extension.

## Dependencies between plan steps (#538)

A plan step can list the earlier steps it `needs` (`src/agent/planner/dependencies.ts`). Without the list it needs all of them, which is how plans always ran. A name that is unknown, or not an earlier step, makes the whole list void, so cycles cannot occur.

When a step is stuck and another step does not need it, the stuck one is set aside (`task.setAside`), the others go on, and the owner is asked afterwards. Not set aside: a step with an action that may have happened, a rejected approval, a question the model asks, and anything in a delegation tree. The plan shows the declared needs before the owner approves it.

Steps still run one at a time in one tab. Parallel reads are a separate mechanism ([read scheduling](READ-SCHEDULING.md)). Whether real models declare needs correctly has not been measured.

## Deterministic interaction engine (Milestone 02)

An instruction made only of unambiguous interactions is compiled into
primitives (`src/agent/deterministic/primitives.ts`) and run with no model
call at all: no goal, plan, decision or summary call. Every sentence must be
understood, or the whole instruction goes to the model as before. Plan steps a
planner writes are compiled the same way, provided every value and target was
written by the owner.

| Primitive | Example | Precondition | Postcondition (read from the DOM) |
|---|---|---|---|
| type | "Enter 12345 into the number input" | One visible, enabled, non-sensitive field by label, placeholder or type; the value suits the field type (number, email, url, date) | The field's `value` equals the value (numbers compared numerically). A field that already holds it is not retyped |
| select | "Select Option 2 from the dropdown" | One native `<select>` | The browser confirms the selection; an option already selected fires no event |
| check / uncheck / radio / switch | "Ensure the first checkbox is checked", "Turn off the Dark mode switch" | One toggle by label or position ("first", "second", "last") | The `checked` property (or `aria-checked`) is read first: already right → no action; otherwise one change, then read back |
| expand / collapse | "Expand the FAQ section" | One control with `aria-expanded` or a `<details>` summary | Already in that state → no action; otherwise one click, then the state is read back |
| click | "Click the Add Element button exactly once" | One visible, enabled control by role and name | Clicked the number of times asked (Live Test 05) |
| scroll, open tab, navigate | "Scroll to the bottom", "Open https://… in a new tab" | Domain rules and approvals as usual | The page moved; the tab is at that address |
| wait, count, verify | "Wait for the Delete button to appear", "Count the Delete buttons", "Verify its value" | — | Polled for up to 5 s; counted on a complete snapshot; compared with the page |

| Rule | Behavior |
|---|---|
| Constraints ("Do not submit anything", "without navigating away") | Enforced on every action of the task, from the engine or the model: Enter, a submit control and named submit buttons, or navigation, are refused before execution |
| Protected elements ("Leave the second checkbox unchanged", "Do not change the Country dropdown") | Their state is recorded before anything is done; any click, typing, selection or check on them is refused; before completion they are compared with that state, and a change keeps the task open with the before and after states. An element that cannot be identified pauses the task before anything changes |
| A toggle already in the state the owner asked for | A further click or opposite check on it is refused ("changing it again would undo that") |
| Completion gate | The values, states, selections and counts the owner named are read back from the page before the task completes. A model's claim never replaces them: a contradiction leaves the task waiting for the owner with the evidence (Live Test 06) |
| Ambiguity, failure or a check not met | The engine stops at the first uncertainty and the model continues that step (bounded recovery: an action the engine already tried and that failed is not repeated by the model) |
| A rejected approval, a policy or permission denial, an expired approval, a budget limit, or an action whose outcome is unknown | Settled by the recovery supervisor as for a model's action: a possible effect is recorded so nothing repeats it without the owner, and the others ask the owner how to continue rather than handing the step to the model. The engine does not try that step again, and the owner's answer never counts as the step being done |
| Change and protect the same element, or navigate under "do not navigate" | Not compiled: the model and the owner resolve the contradiction |
| A bare single action ("Click the Privacy link", "Scroll down": one step, nothing to verify or protect) | Left to the PERF-13 native route (`src/agent/nativeRoute.ts`, #174), which resolves the target at planning time: one parser per form. Anything with a postcondition, several steps or a protected element is compiled here |

Approvals are unchanged: in supervised mode the compiled plan is shown for
approval, and every action still goes through the browser-layer approval gate
and the security policy. Sensitive fields (passwords, codes, card numbers)
are never filled by the engine. `npm run bench:primitives` measures every
primitive and Live Tests 06–08 before and after with fakes; it is not a live
measurement.

## Proposed model routing and evaluation

Before adding a provider, test tool-schema adherence, cancellation, finish reasons, context limits, latency, usage reporting and privacy. Route only to user-approved origins; local endpoints are not automatically trusted. Track reported token usage separately from unknown usage; never infer exact cost without provider pricing. Maintain a held-out evaluation set with deterministic oracles, injection cases and recovery scenarios. Local recovery and routing remain #9; memory #10; specialized orchestration #11. The proposed M10 delegation contracts (capability narrowing, budget reservation, fenced leases, failure propagation) are specified in [multi-agent orchestration](MULTI-AGENT-ORCHESTRATION.md) and modelled by a simulation in `src/agent/multi/`; they are not runtime features.
