# Questions and checks about the current page, answered without the model (#238)

**Status: Implemented.** Synthetic benchmarks and tests only (measured in CI or the container). Not live-certified: no live owner measurement of this feature has been recorded yet. Live measurements go in [their own section](#live-owner-measurements), never mixed with synthetic ones.

Some requests only ask about what is on the page you are looking at: how many visible Delete buttons there are, whether the Save button is enabled, what the Email field contains, which options a dropdown offers. The agent answers these in code. It reads the page **once** and evaluates the question on what it read. It makes **no model call** and writes no AI summary: the answer is built from fixed templates, with the evidence listed under it.

Before this change, "count the visible Delete buttons" took 6 model calls, 8,029 prompt tokens, 29 s of planning and 13 s of inference in a live owner test, while the browser read took 5 ms.

## What you can ask

Write one sentence about the page you are on. Put names and values in quotes when they contain several words or unusual characters, for example `"Save and close"`. Text inside quotes is always read literally.

| Kind | Example phrasings |
|---|---|
| Count visible elements by name and kind | "How many visible Delete buttons are there?" · "Count the Delete buttons" · "How many links are on this page?" · "How many disabled buttons are there?" |
| Exact count (passes or fails) | "There are exactly 2 Delete buttons" · "Verify that there are exactly two Delete buttons" · "Are there exactly 3 Delete buttons?" · "Verify there are at least 1 Save buttons" |
| Existence | "Is there a Save button?" · "Does the page have a "Log out" link?" · "Verify that there is a Save button" |
| Visible, hidden, enabled, disabled | "Is the Save button visible?" · "Is the Submit button disabled?" · "The Delete button is enabled" |
| First, last, nth match | "Is the 2nd Delete button enabled?" · "Verify that the last Delete button is enabled" · "Is the first checkbox checked?" · "Is checkbox 2 checked?" · "Is the Delete button #3 enabled?" |
| Checkbox, radio button, switch | "Is the Terms checkbox checked?" · "Is the Express radio button selected?" · "Is the Dark mode switch on?" |
| Field value (by label or placeholder) | "What is the value of the Email field?" · "What is in the Notes field?" · "Does the Email field contain "example.test"?" · "Verify that the Quantity field has the value "5"" · "Verify that the Name field is "Bob"" · "Is the Notes field empty?" |
| Selected option | "Which option is selected in the Country dropdown?" · "Is "France" selected in the Country dropdown?" · "Verify that the Country dropdown is set to "France"" |
| Dropdown options | "What are the options in the Country dropdown?" · "List the options of the Country dropdown" · "List Country dropdown options" · "What are the dropdown options?" · "Which options can I choose in the Country dropdown?" · "How many options does the Country dropdown have?" · "Is 'Canada' an option in the Country dropdown?" |
| Dropdown options or selection, keeping the selection | "List Country dropdown options without changing its selected value" · "Show the Country dropdown's options, but don't change the selection" · "List the options of the Country dropdown without selecting anything" |
| Text on the page | "Verify that the page shows "Order saved"" · ""Order saved" is displayed" · "Is "Order saved" shown?" |
| Text absent from the visible page | `Verify the page does not show "Order pending"` · `Confirm that "Order pending" is not visible` |
| Exact visible text | `Verify that the page text is exactly "Order saved"` |
| Current tab URL | `Verify that the current URL equals "https://example.test/items?mode=list#details"` |
| Structured page outline | `Extract the page title, URL and headings as JSON` |

Kinds of element: button, link, checkbox, radio button, switch or toggle, field (input, text box, text area), dropdown (select, combo box, list box) and menu item.

A sentence starting with "verify", "confirm", "assert", "validate" or "check that" is an **assertion**: it passes or fails. A question ("is…?", "how many…?", "check whether…") is **answered**.

## What you get

The answer starts with the result. Under it come the matching elements, in page order: their kind, name and state (visible or hidden, enabled or disabled, checked, value or selected option). For a dropdown it lists each option with its text, value, position, group, and whether it is selected or disabled. The last line gives the time taken and "model calls: 0".

- **Visible** means what the browser rendered: the element has a box, and it is not `display: none`, `visibility: hidden` or transparent. Hidden elements are listed as evidence but never counted as visible.
- **First, 2nd, last** count the visible matches in page order. For "visible" and "hidden" questions, the hidden matches count too.
- **Names** are compared whole, ignoring case and spacing. "Delete" never matches "Delete all".
- If several elements match a question about one element ("Is the Delete button enabled?"), the agent answers when they all agree. When they differ, it says so and asks you to name one by position.

### JSON results

Add `as JSON` or `in JSON` to a supported query, such as `List Country dropdown options as JSON` or `Verify there are exactly 2 Delete buttons as JSON`. The result panel returns a JSON document and offers **Download JSON** with the private export confirmation.

The version 1 schema requires the query `kind`, `description`, `outcome`, `total`, `hidden`, `complete`, `modelCalls` and `matches`. A dropdown query can include `options`, `optionsTruncated` and `selectionKept`. The schema is checked before the result is returned and again before the download is offered. A failed assertion has `"outcome": "failed"`. Hidden matches contribute to the hidden count. Their content is excluded, and sensitive visible field values are redacted.

The `outline` result includes the title, a sanitized address and visible headings in document order with their levels. At the 60-heading limit, the result is marked incomplete. A URL check compares the browser’s current address after URL normalization, including the query and fragment, without opening the supplied address or exporting either address in the verdict.

### How the task is reported

| Result | Task status | Objective |
|---|---|---|
| A question answered | completed | met |
| An assertion that holds | completed | met |
| An assertion that does not hold | completed | **assertion failed** (never "met" or "verified") |
| The page cannot settle it (several elements differ, the element has no such state, the page has more than 2,000 controls, a closed custom dropdown) | completed | unverified, with the reason |

Actions (replace, clear, append, positions, combined routines) are in [ROUTINE-ACTIONS.md](ROUTINE-ACTIONS.md).

## What falls back to the normal agent

If the sentence is not exactly one supported question or check, nothing changes: the usual model path handles it, as before. This happens when:

- the sentence also asks for an action, for example "Count the Delete buttons and click the first one", or "Is the Save button enabled? If so, click it";
- it has more than one sentence, or a condition, a sequence or a loop;
- it states a prohibition ("do not", "never", "without", "not", "no"): the model path reads such limits whole. "Is the Save button not disabled?" and "there are no Delete buttons" therefore fall back. Write "0" or "zero" instead, as in "there are 0 Delete buttons". The standalone negative text assertions in the examples are supported because they test visible content. A dropdown option or selection query may also end with an exact clause that keeps the selection, such as "without changing its selected value" or "without selecting anything". Requests that add actions or additional prohibitions still fall back;
- it names no kind of element ("Is Delete enabled?"), or names an element vaguely ("the button near the top");
- an unquoted name contains a joining word such as "and", "or", "then" or "if" (quote it: `"Save and close"`);
- it is a find-text request ("Find "X" on this page", "Does this page contain "X"?"). That route already makes no model call (PERF-13) and is unchanged;
- it asks about tabs ("How many tabs are open?"), or about a page that is not the current one;
- it is "make sure… / ensure…", which is an action (the box is checked if needed), not a check;
- the task runs inside a table job, a workflow or a delegated helper.

Other limits:

- Only the top page is read. Elements inside embedded frames are not counted.
- A visible ARIA listbox or an open combobox linked to one can report its rendered options, selection, disabled state and group. Custom controls can virtualize options, so this inventory covers the rendered list. A closed or unlinked popup stays untouched. Native `<select>` options are read directly, up to 200, and the answer says when there are more.
- On a page with more than 2,000 controls, only the first 2,000 are read. Checks of "the last" match, of an unnumbered match, or of a match that was not found are then reported as unverified. A position that was reached ("the 2nd Delete button") is still answered, and so is "the Delete buttons are enabled" when one of them is not.
- A field's value is read up to 5,000 characters. If the unread rest could change the result, the check is unverified. The answer shows at most 200 characters of a value.
- In a list that allows several selections, each selected option counts as selected.
- Text checks search the first 50,000 characters of the visible text. A match proves presence. A truncated or missing read cannot prove absence.

## Safety

These requests are **read-only page reads**. The scope is fixed by code when the task starts: nothing can be clicked, typed, submitted or navigated. Any such action would be refused at dispatch, and a test proves it. Everything else is unchanged:

- In supervised mode, the one-step plan still needs your approval.
- The domain allow and block lists, site access, and the same-tab and same-document checks still apply.
- Page content stays untrusted data. Names, option text and values are only compared and quoted back on one line. They never decide what is done. Text on the page that tries to give instructions is just counted.
- Values of password, one-time-code and payment fields, and of fields whose name looks sensitive ("API key", "PIN", "secret"…), are shown as `[redacted]` with their length only. They are never compared.
- The diagnostics export contains only the kind of query, the outcome, counts and timings. It never contains element names, option text or values.
- No page content is sent anywhere, so these requests do not need the consent to send page content to the model provider.

## One observation for several reads (#346)

The deterministic engine ([FORM-INTERACTIONS.md](FORM-INTERACTIONS.md), [ROUTINE-ACTIONS.md](ROUTINE-ACTIONS.md)) reads the page many times: before and after each action, for each check, and again for all checks at the end. These reads now share one observation while the page stays the same. Saved workflow steps use it for their checks too.

The observation lives in the content script of its own document ([PageObservations.ts](../src/browser/observation/PageObservations.ts)). Every read still goes to the page. There, code decides whether a new scan is needed:

- **Who may share.** Only reads that ask for it, of the same kind, in the same task or workflow run. A task belongs to one project and one account. The tab, frame and document always match, because each document holds its own.
- **When it is dropped.** After every action of ours, after any change to the elements, attributes or text (open shadow roots included), on a route change or navigation, and after 10 seconds.
- **What is checked on every read.** Some changes send no notice: a value, checked state or selection set by a script, a style or media query, a scroll, a resize, a transition, a shadow root attached later. The scan therefore records every such thing it read, and each reuse reads them all again. Any difference means a new scan.
- **What never uses it.** Approvals, the check of a target right before an action (the element is looked up live on the page), the read-back made by the action itself, the page the model sees, and the final check of a task. The final check takes one new scan and judges all conditions on it.

Nothing is stored. A password is not kept, only its length.

**Waits.** When a result is not there yet, the engine used to sleep 250 ms and look again. It now asks the page to answer once it has changed and has been still for 50 ms. The total time is the same as before, so a slow page still gets it. An unchanged page is not scanned again. These waits remain:

| Wait | Why it stays |
|---|---|
| 600 ms without changes after a click (at most 2.5 s) | Nothing on the page says that a click will have no further effect. A shorter wait could count too early and click once too often. It now ends exactly when the page has been quiet that long. |
| 50 ms after a checkbox change | It is how a page that puts the old state back is noticed. |
| 40 ms between tries to match an embedded frame | Only when the frame has not answered yet, at most 4 times. |
| Polls for a page load, and the retry delays of saved steps | They already end when the condition holds. |

**Long values.** The usual read cuts a field's value at 120 characters. Reads that compare or edit a longer value now take it whole, up to 5,000 characters. Before, replacing text in a longer field could lose the rest of it. A field with more text than that is not edited. A quoted text is typed with its line breaks and spaces as written.

**Repeated forms.** Table jobs already reuse the steps of a verified row and go back to the agent when the page does not match ([WORKFLOWS.md](WORKFLOWS.md#table-job-rows-perf-12)). Fields are found again by role and name each time, so nothing about an earlier page is trusted.

`npm run bench:observation` counts scans (synthetic, jsdom, 20 runs each; the container, 2026-12-23). "Before" is the engine without sharing. The scan counts were the same on unmodified main.

| Task | Scans before | Scans after | Wall p50 / p95 before, ms | Wall p50 / p95 after, ms |
|---|---|---|---|---|
| 1 write and 7 checks | 17 | 3 | 76.6 / 205.5 | 36.1 / 44.8 |
| 6 writes, 1 protected field | 20 | 9 | 202.2 / 305.6 | 167.0 / 182.6 |
| 1 click whose result comes 90 ms late | 5 | 5 | 289.6 / 302.8 | 169.2 / 180.5 |

Correctness is counted apart from time: 600 shared reads after 200 changes (rerenders, a recycled list, values set by scripts, styles) gave 0 stale reads. The same check runs in Chromium with real layout, styles and frames ([page-observation.spec.ts](../tests/e2e/page-observation.spec.ts)).

In headless Chromium, on a synthetic page with 1,800 controls and with the message round trip included, a scan takes 39.5 ms (p95 46.4) and a checked reuse 10.9 ms (p95 22.5).

A page that changes all the time gains nothing: each read is a new scan, as before. Not tested live.

## Measured (synthetic)

`npm run bench:domquery` ([tests/perf/dom-query.perf.test.ts](../tests/perf/dom-query.perf.test.ts)) runs each kind through the orchestrator and the real BrowserController, with a simulated content script and a model that fails the run if it is called. There are 15 runs per kind. The run asserts 0 model calls, 0 retries, 0 prompt tokens, one browser read and a p95 under 1 s. Measured in the Linux container on 2026-12-20. The browser is simulated, so the times are the extension's own overhead, not Chrome's.

| Query | Model calls | Prompt tokens | Retries | Median ms | p95 ms | Evaluation in code, median ms |
|---|---|---|---|---|---|---|
| Count (2 visible + 1 hidden Delete buttons → 2) | 0 | 0 | 0 | 1.77 | 25.56 | 0.029 |
| Exact count, passes | 0 | 0 | 0 | 1.04 | 1.65 | 0.019 |
| Exact count, fails | 0 | 0 | 0 | 0.95 | 2.54 | 0.018 |
| Existence | 0 | 0 | 0 | 1.06 | 1.33 | 0.020 |
| Disabled | 0 | 0 | 0 | 1.07 | 3.06 | 0.030 |
| 2nd match | 0 | 0 | 0 | 1.04 | 2.51 | 0.028 |
| Last match (assertion) | 0 | 0 | 0 | 0.91 | 2.14 | 0.023 |
| nth out of range | 0 | 0 | 0 | 0.97 | 3.79 | 0.023 |
| Visibility | 0 | 0 | 0 | 0.81 | 1.11 | 0.021 |
| Checkbox | 0 | 0 | 0 | 0.80 | 4.44 | 0.022 |
| Radio button | 0 | 0 | 0 | 0.82 | 2.24 | 0.022 |
| Field value | 0 | 0 | 0 | 1.40 | 1.72 | 0.041 |
| Field value (assertion) | 0 | 0 | 0 | 1.38 | 1.72 | 0.035 |
| Selected option | 0 | 0 | 0 | 1.20 | 2.62 | 0.029 |
| Dropdown options: list | 0 | 0 | 0 | 1.40 | 1.78 | 0.079 |
| Dropdown options: count | 0 | 0 | 0 | 1.47 | 1.55 | 0.051 |
| Dropdown options: membership | 0 | 0 | 0 | 1.43 | 3.25 | 0.059 |
| Displayed text | 0 | 0 | 0 | 0.80 | 1.46 | 0.016 |
| Count on a ~500-element page | 0 | 0 | 0 | 2.14 | 5.20 | 0.142 |
| Exact count on a ~500-element page | 0 | 0 | 0 | 1.86 | 4.90 | 0.101 |
| 200-option dropdown (350 in all, list capped) | 0 | 0 | 0 | 2.60 | 4.79 | 0.272 |

The first row's p95 includes the first run's warm-up (module loading).

The residual checks also run 15 times each on local fixtures. Negative text verified absent, negative text proven false, and JSON dropdown extraction had median times of 0.94 ms, 0.93 ms, and 1.19 ms. Their p95 times were 1.70 ms, 1.49 ms, and 1.96 ms. Each used one read, zero model calls, zero prompt tokens and zero retries.

### Live owner measurements

The baseline is the owner's live test quoted at the top: 6 model calls, 8,029 prompt tokens, 29 s of planning and 13 s of inference. A second owner test asked about a dropdown and took 4 model calls, 2 retries, 4,563 input tokens, 752 output tokens and 30.95 s of generation on Qwen3:8b.

Live regression on build `051d18d0963e` (owner, reported 2026-12-20):

| Instruction | Result on that build |
|---|---|
| Count the visible elements | Passed in 14 ms, 0 model calls, consistent telemetry |
| An exact-count assertion that does not hold | Assertion failed in 13 ms, 0 model calls, consistent telemetry |
| "List Country dropdown options without changing its selected value" | **Gap:** sent to complex model planning with a general action scope; timed out after 30 s with no browser action |

Two things caused the gap. The noun-first wording ("Country dropdown options") was not parsed, and "without" counted as a prohibition. Both are fixed, and a synthetic end-to-end test now covers this exact instruction (`tests/e2e/dom-query.spec.ts`). It checks the listed options, the unchanged selection (no `input` or `change` event), the read-only scope and zero provider requests. The owner should run the instruction again on a build with the fix, and record the result here.

## For developers

- Parsing, evaluation, answer templates and the before/after diff live in [src/agent/domQuery.ts](../src/agent/domQuery.ts). They are pure functions. Tests: [tests/unit/domQuery.test.ts](../tests/unit/domQuery.test.ts).
- At task start, `ExecutionOrchestrator.start` gives the task the `page_read` scope with `query: 'dom'` (`domQueryScope`). This only narrows what the task may do. The scope is set when native routes are on (as in production) and the task has a tab. The page-read fast path plans one direct read-only step (`domQueryRead`): a `snapshot` with `includeHidden` (every interactive element in document order, hidden ones marked, native `<select>` options, field values up to 5,000 characters with `valueTruncated` when longer, a sensitive field's value length) or an `inspectPage` text read. `runDirect` checks the document and evaluates the query there. The snapshot itself is not kept on the task. The answer is `formatDomQueryAnswer`, and the evidence is `task.domQuery`.
- `diffDomQuery(before, after)` compares the same query on two reads. The click-and-verify postcondition ("1 new Delete button appears") logs its before/after diff through it, with no extra model call.
- Integration tests: [tests/integration/dom-query.test.ts](../tests/integration/dom-query.test.ts). Content side: [tests/unit/domQuery-snapshot.test.ts](../tests/unit/domQuery-snapshot.test.ts).
