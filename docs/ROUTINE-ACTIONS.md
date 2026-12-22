# Routine page actions without the model (#174, #238, #239)

**Status: Implemented.** Synthetic tests and benchmarks only, measured in the Linux container. Not live-certified: no live owner measurement of this change has been recorded yet. Live measurements go in [their own section](#live-owner-measurements), never mixed with synthetic ones.

The owner's live tests showed that simple text entry and checkbox operations already ran in code. Many everyday wordings still went through model planning:

| Owner's live observation (before) | Kind of task |
|---|---|
| 17–27 ms, 0 model calls | Single text entry ("Type "Bob" into the Name field") |
| 66 ms, 0 model calls | Checkbox |
| 0 mutations, 0 model calls | Checkbox already in the asked state |
| 47 s of AI processing | Text replacement |
| 42 s, 6 model calls | Element counting |
| 40.8 s, 7 model calls | Selective element removal |
| Invalid model output, repeated retries | Dropdown inspection |
| Unnecessary complex planning, timeouts | Combined routine actions |

This change compiles these wordings in code into the same typed primitives the engine already uses (Milestone 02, `src/agent/deterministic/primitives.ts`). Each step runs through the usual checks and approvals and is verified on the page. Read-only questions are answered by the DOM query path ([DOM-QUERIES.md](DOM-QUERIES.md)).

## What you can ask

Put names and values in quotes when they contain several words, commas or unusual characters. Text inside quotes is always read literally.

| Kind | Example wordings |
|---|---|
| Replace a whole value | "Replace the text in the Name field with "Bob"" · "Change the Name field to Bob" · "Set the Name field to "Bob"" · "Update the Quantity field to 3" · "Replace the Name field's value with Bob" |
| Replace part of a value | "Replace "Call" with "Phone" in the Notes field" · "In the Notes field, replace "Call" with "Phone"". The text to replace must be quoted. |
| Clear a field | "Clear the Notes field" · "Empty the Notes field" · "Erase the text in the Notes field" · "Delete the text in the Notes field" |
| Append to a field | "Append " (urgent)" to the Notes field" · "Add "!" to the end of the Notes field" |
| Check a value | "… and verify that the Name field is "Bob"" (exact) · "… contains exactly "Bob"" (exact) · "… contains "Bo"" (part) · "… is empty" |
| Dropdown | "Set the Country dropdown to Japan" · "Change the Country dropdown to "Japan"" · "Select Japan from the Country dropdown" |
| Switch or checkbox by "set" | "Set the Dark mode switch to off" |
| First, last, numbered | "Click the 2nd Delete button" · "Click the last Delete button" · "Click Delete button number 3" · "Click the Delete button #2" · "Check checkbox 2" · "Uncheck the sixth checkbox" |
| A control named without its kind | "… then click Save" · "Click "Log in"". This matches a button or a link with exactly that name. A key ("Press Enter", "Press Ctrl+S") is never read as a control. |
| Repeat a click (at most 20 times) | "Click the Add item button 3 times and verify there are exactly 6 Delete buttons" · "Click the first Delete button twice" |
| Several steps in one sentence | "Type Bob into the Name field, check the Terms checkbox and select "Canada" from the Country dropdown" · "Fill the Name field with Bob, then click Save" |

Read-only questions about the current page, answered in code with nothing changed:

| Kind | Example wordings |
|---|---|
| Dropdown options | "What are the dropdown options?" · "List the Country dropdown options" · "What options are available in the Country dropdown?" · "Which options can I choose in the Country dropdown?" |
| Field value | "What is in the Notes field?" · "Is the Email field empty?" · "Verify that the Name field is "Alice"" · "Verify that the Notes field is blank" |
| Numbered elements | "Is checkbox 2 checked?" · "Is the Delete button #3 enabled?" |

## How it behaves

- **One plan, every step verified.** Clauses joined by commas, "and", "then" or full stops become one plan of up to 16 steps. In supervised mode you approve that plan once. Each step is read back on the page: the field's value, the checkbox state, the selected option, or the exact count. The plan only runs in code when **every** clause is understood. One clause it does not understand sends the whole instruction to the normal agent, unchanged.
- **The whole sentence is read first.** "Check the Terms and Conditions checkbox" and "Type Tom and Jerry into the Name field" stay single steps. Splitting on "and" is only tried when the whole sentence is not understood.
- **Positions** count the visible, enabled matches in page order ("the 2nd Delete button"). The position is resolved again before each click, so "Click the first Delete button twice" removes the first row and then the new first row.
- **Edits read the field first.** Append and replace compute the new value from what the field holds, write it, and read it back. The intended value is recorded before the edit is dispatched. A retried or resumed step whose field already holds it is not edited again, so an append is never applied twice. Clearing an empty field changes nothing.
- **Idempotent steps.** A checkbox, switch or field already in the asked state is not touched.
- **Prohibitions and protections still apply.** "… and do not submit" and "… and leave the Newsletter checkbox unchanged" work as clauses too. The protected element is recorded before anything changes and compared before the task completes.

### What is asked back, never guessed

The model is **not** asked to pick something else in these cases. The task waits for you, and nothing is changed:

- several visible, enabled controls have the name you gave and you gave no position ("Click the Save button" with two on the page). Nothing is clicked until you answer with a position. This holds on every path: the model cannot pick one either;
- the position is past the matches ("Click the 5th Delete button" with 3 on the page). If some clicks of a repeated step were already made, the question says how many, and they are not repeated;
- the text to replace is not in the field, or occurs more than once.

### What still goes to the normal agent

- A clause that is not one of the forms above ("… and make the form look nicer"), a condition, a loop or research.
- More than 20 repetitions of one click, or more than 16 steps.
- Removal named by content rather than by control ("Delete the first item", "Remove two items"). Name the control instead: "Click the first Delete button".
- An unquoted text to replace ("Replace Alice with Bob in the Name field"). Quote it: "Replace "Alice" with "Bob" in the Name field".
- Several controls under one verb ("Check the Terms checkbox and the Newsletter checkbox"). Repeat the verb: "Check the Terms checkbox and check the Newsletter checkbox".
- "no. 2" (the full stop ends the sentence): write "number 2" or "#2".
- Custom (ARIA) dropdowns: selection needs a native `<select>`. For reading options, see [DOM-QUERIES.md](DOM-QUERIES.md).

## How the task is reported

The routing line and the report agree. A routine compiled whole is recorded as class `deterministic_interaction` ("Routine interaction: every step compiled into deterministic primitives…"), with routing "compiled routine: deterministic primitives, no model (Milestone 02)". The plan is noted as planned in code, and the end note says either:

- **executed**: every step was carried out and verified on the page in code; no model call; or
- **fallback**: a step could not be settled in code, so the model continued it; see the model calls.

Before this change, the same task was labelled "multi-step workflow" even when it made 0 model calls.

A routine compiled whole no longer waits for the local model server's readiness probe before it starts, because it does not need the model. It still needs the consent to send page content and a configured provider, because a step that cannot be settled on the page continues with the model. A task that needs the model keeps the probe.

## Safety

Nothing about authorization changes. Each step is dispatched through the same path as a model-chosen action:

- read-only, hidden-element, tab and domain checks;
- the delegation gate;
- the BrowserController's policy and approval gate, sensitive-field refusal and manual-only checks.

Sensitive fields (password, one-time code, payment) are never typed into, cleared or appended to by code. A plan step written by the model is only run in code when its targets and values appear in your own words; edits are included in that rule. Page text stays untrusted data: names and values are only compared, never followed.

## Measured (synthetic)

`npm run bench:routine` ([tests/perf/routine-actions.perf.test.ts](../tests/perf/routine-actions.perf.test.ts)) runs each scenario 15 times through the whole pipeline. The pipeline covers scope, compile or query parse, plan, approval in supervised mode, dispatch through the **real** BrowserController and its approval gate, read-back and report. The model throws if it is called. The run asserts 0 model calls, 0 prompt tokens, 0 retries, the exact number of mutating browser actions, and a p95 under the budget for the kind:

- simple DOM query: 1 s;
- single interaction: 1 s;
- click and verify: 3 s;
- multi-step: 5 s.

It was measured in the Linux container on 2026-12-20 against a synthetic page with a simulated content script. The times are therefore the extension's own overhead, not Chrome's. They are **not** comparable one-to-one with the owner's live numbers, which include a real page and a local model.

**Before** is main @ `051d18d`, the same scenarios with a model that stops the task when it is called. "Model first" means the task went to the model before any browser action.

| Scenario | Before (main) | After: model calls | Mutations/run | Median ms | p95 ms | Budget ms | Owner's live baseline |
|---|---|---|---|---|---|---|---|
| Single text entry | in code | 0 | 1 | 1.85 | 29.75 | 1,000 | 17–27 ms, 0 calls |
| Checkbox | in code | 0 | 1 | 1.43 | 34.79 | 1,000 | 66 ms, 0 calls |
| Checkbox, already checked | in code | 0 | 0 | 0.87 | 1.13 | 1,000 | 0 mutations, 0 calls |
| Text replacement (whole) | model first (interpret) | 0 | 1 | 1.81 | 4.94 | 1,000 | 47 s of AI processing |
| Text replacement (part) | model first (interpret) | 0 | 1 | 1.17 | 1.38 | 1,000 | 47 s of AI processing |
| Clear a field | model first (interpret) | 0 | 1 | 1.28 | 1.95 | 1,000 | — |
| Append to a field | model first (interpret) | 0 | 1 | 1.11 | 1.18 | 1,000 | — |
| Element count | in code (#238) | 0 | 0 | 0.93 | 5.76 | 1,000 | 42 s, 6 calls |
| Exact value assertion | model first (interpret) | 0 | 0 | 0.79 | 1.96 | 1,000 | — |
| Dropdown options (unnamed dropdown) | model first (interpret) | 0 | 0 | 0.78 | 1.36 | 1,000 | invalid output, retries |
| Dropdown selection ("Set … to …") | model first (interpret) | 0 | 1 | 1.54 | 2.45 | 1,000 | invalid output, retries |
| Selective removal ("2nd Delete button" + exact count) | model first (decide) | 0 | 1 | 1.55 | 4.53 | 3,000 | 40.8 s, 7 calls |
| Bounded repetition + exact count | in code | 0 | 3 | 2.34 | 4.62 | 3,000 | — |
| Combined routine, 3 steps in one sentence | model first (interpret) | 0 | 3 | 2.74 | 3.84 | 5,000 | complex planning, timeouts |
| Combined routine, 5 steps in 3 sentences | model first (interpret) | 0 | 5 | 5.13 | 6.18 | 5,000 | complex planning, timeouts |

The first rows' p95 includes the first run's warm-up (module loading). On main, 10 of the 15 scenarios went to the model before any browser action. Here all 15 run with 0 model calls.

### Live owner measurements

None recorded yet for this change. To measure, repeat the owner's tasks on the M3 Pro ([PERF-M3-RUNBOOK.md](PERF-M3-RUNBOOK.md)) with these wordings and record wall time, model calls and the task's Performance section here:

- "Replace the text in the Name field with "Bob"";
- "Click the 2nd Delete button and verify there are exactly 2 Delete buttons";
- "What are the dropdown options?";
- "Type Bob into the Name field, check the Terms checkbox and select "Canada" from the Country dropdown".

## For developers

- Parsing:
  - `compileSentence`, `editSentence`, `positionalClick`, `clauses` and `compileSentenceOrClauses` in [src/agent/deterministic/primitives.ts](../src/agent/deterministic/primitives.ts) (pure);
  - the read side in `parseCore` and `parseTarget` of [src/agent/domQuery.ts](../src/agent/domQuery.ts).
- Execution: the `edit` and positional `click` cases of `ExecutionOrchestrator.execPrimitive`. The `contains` and `empty` value checks are in `checkDom`. `TaskRecord.interaction.edits` holds the result each edit intends.
- The completion gate reads checks clause by clause (`instructionPrimitives`).
- Tests:
  - [tests/unit/routine-intents.test.ts](../tests/unit/routine-intents.test.ts) is the natural-language regression corpus, positive and negative;
  - [tests/integration/routine-actions.test.ts](../tests/integration/routine-actions.test.ts) is the execution suite;
  - [tests/agent/routineFixture.ts](../tests/agent/routineFixture.ts) is the synthetic page.
  - [tests/e2e/routine-actions.spec.ts](../tests/e2e/routine-actions.spec.ts) runs replacement and clearing, removal by position and a combined routine in the real extension on Chromium. It covers 0 model calls, read-back from the real DOM and the time after approval. A click on a "Delete" button is still held at the security policy's approval bar for the owner; the deterministic path does not bypass it.
