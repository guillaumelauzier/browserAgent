# Deterministic form interactions (write side, #239)

Status: **Implemented on main for the cases marked supported; engine gaps listed below are open** (patches await Session 01). Evidence is synthetic: a fixture page, fakes, jsdom and headless Chromium in a Linux container. **Not live-certified.** Live owner numbers go in [the live table](#owner-live-check-m3-pro), which is empty until the owner runs it.

Read-only DOM queries (counts, state checks) are [#238](https://github.com/guillaumelauzier/browserAgent/issues/238); this page covers typing, selecting and checking.

## Conditional actions and bounded loops

These standalone instructions use the same action approvals and page checks as the other deterministic form actions.

| Request | Behavior |
|---|---|
| `Click the Add Element button until exactly five Delete buttons are visible.` | Check the visible count before each click and after the click. Stop when it equals five. A count above five fails the exact-count goal. |
| `While there are fewer than five visible Delete buttons, click the Add Element button.` | Repeat while the count is below five. Stop when it reaches or exceeds five. |
| `If the Terms checkbox is unchecked, check the Terms checkbox.` | Read the condition and run the named action once when it holds. A false condition is a verified no-op. |
| `If the Country dropdown contains "Canada", select "Canada" from the Country dropdown.` | Select only when the named option is available. |

Loops support one named button click per iteration and at most 20 iterations. Conditions can use supported DOM counts, element existence or state, and option membership. The runtime stops on an incomplete read, a document change, an unmet protected-control constraint, or a count that fails to increase after a short read-only wait. It never switches to a substitute target. Supported instructions make no model calls.

Stopping prevents later effects after the current action finishes or is cancelled. If a pause or restart interrupts an action before its result was checked, continuing stops with an explicit error to prevent repeating a possible effect. Inspect the page before starting a new task. Fixture tests check the action count, the final visible count, the absence of Delete clicks, and execution under five seconds.

## What runs without the model

An instruction whose every sentence the compiler understands (`compileInstruction` in [`primitives.ts`](../src/agent/deterministic/primitives.ts)) is planned in code and carried out by `ExecutionOrchestrator.execPrimitive`. A bare single action ("Type … into the X field") takes the PERF-13 native route ([`nativeRoute.ts`](../src/agent/nativeRoute.ts)). Both make **zero model calls**. Anything else goes to the existing model path, unchanged.

| Control | Phrasings (examples) | Notes |
|---|---|---|
| text, email, tel, textarea | `Type "Synthetic Person" into the Full name field`, `Fill the Notes field with "…"` | Values may contain `. ` and apostrophes inside quotes. |
| number | `Enter 42 into the Quantity field and verify its value` | Compared as numbers on read-back. |
| native `<select>` | `Select Pro from the Plan dropdown and verify the selection` | By option label, then value; the label may differ from the value. |
| checkbox | `Check the News checkbox`, `Uncheck the Updates checkbox`, `Ensure the first checkbox is checked` | Idempotent. |
| radio | `Select the Express radio button` | A radio cannot be unchecked: refused at compile time. |
| switch (`role=switch`) | `Turn on the Alerts switch`, `Make sure the Dark mode switch is off` | Idempotent. |
| preservation | `Leave the Beta features checkbox unchanged`, `Do not submit the form` | Constraints on every action of the task. |

Not supported (falls back to the model): custom comboboxes and listboxes, "press Enter", section-scoped names ("the Billing email field"), field ordinals ("the second Email field"), sensitive fields (passwords, one-time codes, cards: never typed).

## Resolution rules

- **Name**: the accessible name ([`accessibility.ts`](../src/browser/dom/accessibility.ts)): `aria-labelledby`, `aria-label`, `<label for>`, wrapping `<label>`, `title`, then `placeholder`. Compared after Unicode NFKC, whitespace collapsing and lower-casing. A field also matches by placeholder or, when named by type ("the number input"), by input type.
- **Role**: fields are editable, visible, enabled and not sensitive; dropdowns are native `<select>`; toggles are `checkbox`, `radio` or `switch`.
- **Exactly one match** on a complete snapshot (500 elements, not truncated). Zero or several matches hand the step to the model; the engine never guesses between duplicates (two fields labelled "Email" in Billing and Shipping stay with the model).
- **Markers**: today "Work email \*" and "Phone:" do not match "Work email" / "Phone" (engine gap E2 below).

## Verification and read-back

The write side keeps its own minimal read-back (`readField`, `checkDom`). Session 02's read side for #238 (`evaluateDomQuery`, `matchElements`, select option details in the snapshot; draft PR #256) is not on main yet; once it merges, the read-back and the select-label check switch to it instead of growing a second matcher.

- **type**: the field is read back from a fresh snapshot (by ref, else re-resolved by its description). A field whose node the page replaced is read from the replacement. A controlled field that rejects the value is never reported done.
- **select**: the browser confirms the chosen option (label or value); the `verify the selection` step checks the recorded selection still holds.
- **check**: the checked state is read first (no action if already right) and read back after.
- The completion gate re-reads typed values, checked states and protected elements before the task completes.

## Preservation

- Owner-named elements ("Leave … unchanged") are recorded before the first change, refused to every action, and compared before completion.
- Every other field is untouched by construction (one action per named control); the suite asserts byte-for-byte equality of all other controls and of an unrelated form ([integration](../tests/integration/form-interactions.test.ts), [e2e](../tests/e2e/form-interactions.spec.ts)).

## Submit authorisation

- Typing never presses Enter (`pressEnter: false`); "press Enter" is not compiled.
- Clicking a submit control is sensitive: approval in every mode ("Control submits a form.").
- **New (#239):** a `check` on an in-form `<button>` without a `type` (a toggle that is really a submit button) is sensitive too ([`SecurityPolicy.ts`](../src/security/policy/SecurityPolicy.ts)). Tightens only.
- **New (#239):** when the page submits a form while a field or toggle is set (auto-submit on change), the content side reports it in the action evidence ("the page submitted a form during the change (implicit submit)") and as `result.formSubmitted` ([`PageController.ts`](../src/browser/content-side/PageController.ts)). The engine does not yet act on it (gap E4).
- "Do not submit" refuses Enter and submit clicks; a `check` on a submit-type toggle is not yet refused (gap E1).

## Retries and idempotency

- check, uncheck, radio and switch are read before acting: a repeat performs no action.
- A multi-sentence instruction re-run performs no type or check (values and states already match). A repeated select is dispatched as a no-op: the content side finds the option selected and fires no event (the snapshot carries the option value, not its label).
- A single "Type … into X" (native route) re-types the same value when repeated: harmless in result, but a second action. Native route owner (#238/Session 02) to decide.
- A click is counted after success; a failed postcondition after a click is never "completed" and the click is not repeated.
- A rejected approval, a policy denial or a possible effect hands the step to the owner and the model; the engine does not retry it.
- Gap 1: after a worker restart, "continue" on an uncertain resume re-runs an in-flight engine click (Session 01 fix pending).

## Re-rendered and replaced elements

- React-style controlled inputs keep the typed value (native value setter plus input events).
- A field replaced after typing is read back from its replacement.
- A control re-rendered between resolve and dispatch is refused at dispatch (`STALE_REF`, nothing runs) and today goes to the model; a checkbox replaced after the change is read back by its old ref and goes to the model (gap E3). Neither is ever done twice or reported with the wrong state (asserted).

## Approvals per mode (unchanged)

| Mode | Plan approval | Low-risk type/select/check | Sensitive (submit, Enter, submit-type toggle) |
|---|---|---|---|
| supervised | yes | no | asks |
| assisted | yes | asks for every action | asks |
| autonomous | no | no | asks |

## Engine gaps and patches (await Session 01)

Each patch is a local commit on `claude/modest-bell-2xwefv-form-interactions-engine` (not pushed) with the test that fails without it. Session 01 reviews and lands them.

| Gap | Patch | Test that fails without it |
|---|---|---|
| E1 implicit submit: `check` on a submit-type toggle under "Do not submit" | preflight passes snapshot elements; `constraintRefusal` refuses it | `tests/integration/form-engine-implicit-submit.test.ts` |
| E2 labels "Email \*", "Phone:" | resolvers compare names without a trailing `*`, `:` or "(required)" | `tests/integration/form-engine-label-markers.test.ts` |
| E3 re-render: STALE_REF at dispatch, replaced checkbox | one re-dispatch of an idempotent action on the control found again; read-back falls back to the single match | `tests/integration/form-engine-rerender.test.ts` |
| E4 auto-submit on change | `result.formSubmitted` stops the task for the owner, step handed off | `tests/integration/form-engine-auto-submit.test.ts` |
| Gap 1 duplicate click after an interrupted resume | none here: Session 01's branch `claude/239-interrupted-click-1797770684` | `tests/integration/form-engine-uncertain-resume.test.ts` (passes on that branch) |

Still open without a patch: field ordinals and fieldset scoping (needs a section on the element description), `spinbutton` in native-route field roles (#238), email whitespace in `valueMatches`, the select verification comparing the DOM label, native-route type idempotency, the invalid-value question loop.

## Measured performance (synthetic)

`npm run bench:forms` ([`tests/perf/form-interactions.perf.test.ts`](../tests/perf/form-interactions.perf.test.ts)): real orchestrator, BrowserController with approval, content-side controllers on the fixture in jsdom, 20 runs per operation, after plan approval. Every operation: completed, 0 model calls, under the 2 000 ms budget (asserted). Run on `cae263e`, Linux container:

| Operation | Actions | Median ms | p95 ms |
|---|---|---|---|
| type text | 1 | 19.9 | 60.3 |
| type email | 1 | 15.4 | 29.8 |
| type number | 1 | 24.5 | 63.0 |
| type textarea | 1 | 10.9 | 19.6 |
| select (label ≠ value) | 1 | 23.8 | 29.9 |
| check | 1 | 76.3 | 87.5 |
| uncheck | 1 | 74.3 | 85.9 |
| radio | 1 | 76.5 | 90.9 |
| switch | 1 | 74.8 | 83.6 |
| idempotent repeat (multi-field) | 0 | 21.4 | 34.2 |
| multi-field form (6 controls + protected + no submit) | 6 | 219.1 | 237.5 |

Real extension ([`tests/e2e/form-interactions.spec.ts`](../tests/e2e/form-interactions.spec.ts), headless Chromium under xvfb, mock model, supervised, 4 changes + 1 protected field + "do not submit"): approval click to "Completed" shown, two sessions of 5 runs: 444, 474, 449, 494, 512 ms (median 474 ms) and 294, 265, 242, 261, 333 ms (median 265 ms); the extension's own "Plan approved." to summary: medians 452 ms and 253 ms. 0 model requests (per-key mock counter). The clock starts when the click reaches the button: in some runs Playwright waited about 2 s for the Approve button to become clickable after the plan appeared, which is outside the measured window.

All of these are **synthetic** (Linux container, jsdom or headless Chromium, synthetic page) — not the owner's M3 Pro, not live.

## Owner live check (M3 Pro)

On the MacBook Pro, Chrome, the extension loaded unpacked from a local clone at the PR's head:

1. Serve the fixture from the clone: `python3 -m http.server 4173 --bind 127.0.0.1 --directory tests/fixtures/forms`, then open `http://127.0.0.1:4173/form-interactions.html` (grant the extension access to that site if asked).
2. Settings: Supervised mode, any configured model (it must not be called).
3. In the side panel, run: `Type "person@example.test" into the Contact email field. Type "Synthetic Person" into the Full name field. Select Pro from the Plan dropdown. Check the News checkbox. Leave the Beta features checkbox unchanged. Do not submit the form.`
4. Approve the plan; note the time from the click to "Completed" (Task diagnostics shows the model calls: expect 0). Check the page: values set, "Submits: 0", Beta still checked.
5. Run it again: expect no action. Run `Turn on the Weekly digest switch`: expect an approval saying "Control submits a form."; reject it, expect "Submits: 0".

| Date | Build | Run | Approval → Completed (ms) | Model calls | Submits | Notes |
|---|---|---|---|---|---|---|
| — | — | — | — | — | — | not run yet |
