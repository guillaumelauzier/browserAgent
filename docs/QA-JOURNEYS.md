# QA user journeys

**Status: Implemented.** Tested on synthetic pages in headless Chromium. Nothing here has been certified on a live site.

A journey is a user goal written as data: where to start, what to do, what must show, and what "done" means. It answers a different question from "did the click work?". **A journey passes only when its goal was read from the page. If the journey may change data, the goal must also be read again after a fresh load or on a second page.**

The runner checks for a confirmed fresh load and compares the read-back with earlier state when both readings are on the same page. It samples form values before editing and other state before the last possible write. A pre-existing result leaves the journey uncertain. Use checks for the new record, a changed quantity or the newly unavailable slot. When a different page supplies the read-back, include evidence specific to this operation, such as a unique test reference.

An element check with `disabled: true` verifies that the observed control is unavailable. A missing state, several matching controls or an incomplete snapshot leaves the result uncertain. The comparison only reads the current page before the write.

## Running one

On the **QA** page, under **User journeys**:

1. Choose the [project](PROJECTS.md) and open **Add a journey**. Paste the definition and save it. A saved version never changes, because findings refer to it: raise `version` for every change.
2. Choose the environment and enter the address of the site, with the path if the site lives below one. **Review this journey** shows what the run may do. The project has to allow the pages and actions the journey needs.
3. Confirm that data may change, if the journey does that, and choose **Run the journey**. It runs in a new tab, which is closed at the end. Sensitive actions still ask for approval.

If the project has a test role with the name of `role`, the run is also held to the account that role remembers.

The result becomes a [QA report](QA-REPORTS.md). A failure is one finding, which names the journey, its version and the step. What only a person can judge is listed as a hypothesis, and an unmet precondition as not tested. The report names the build only when the [retest setup](QA-RETESTS.md#own-reports) says where the site shows it and it was the same at the start and at the end. With the build known, the finding can be [retested](QA-RETESTS.md#what-a-replay-does): the same version of the journey is run again on a new build.

**Cancel** stops after the step in progress and still clears the test data. If Chrome stops the extension in the middle, the run is closed and nothing is repeated. The page then says whether test data was left behind; clear it on the site or run the journey again.

Code: [src/qa/journeys](../src/qa/journeys/JourneyService.ts). Examples for five kinds of site: [tests/fixtures/qaJourneys.ts](../tests/fixtures/qaJourneys.ts).

## A definition

```json
{
  "schemaVersion": 1,
  "id": "editor-save",
  "name": "Create a document and find it again",
  "version": 1,
  "role": "Test Editor",
  "start": "{{baseUrl}}/editor.html",
  "preconditions": [{ "kind": "text", "contains": "Signed in as Test Editor" }],
  "data": { "title": "Sample note" },
  "steps": [
    { "id": "title", "action": { "type": "type", "target": { "label": "Title" }, "text": "{{title}}" } },
    { "id": "save",
      "action": { "type": "click", "target": { "role": "button", "name": "Save" } },
      "expect": [{ "kind": "text", "contains": "Saved" }],
      "budgetMs": 5000 }
  ],
  "goal": {
    "description": "The document is stored once.",
    "checks": [{ "kind": "element", "target": { "role": "link", "name": "{{title}}" }, "count": 1 }],
    "readBack": { "via": "reload" }
  },
  "never": [{ "kind": "text", "contains": "Something went wrong" }],
  "budgetMs": 60000,
  "teardown": [
    { "id": "clear", "action": { "type": "navigate", "url": "{{baseUrl}}/reset.html" }, "effect": "mutates",
      "expect": [{ "kind": "text", "contains": "Test data cleared" }] }
  ],
  "resettable": true
}
```

| Field | Meaning |
|---|---|
| `start`, `{{baseUrl}}`, `{{runId}}` | The address of the tested site is given at run time. `{{runId}}` makes a name unique for a run. |
| `role` | A test role by name, never an account. A precondition has to show it on the page. The journey does not sign in. |
| `data` | Test values. Real-looking e-mail addresses, card numbers and credentials are refused, here and in every other text. |
| `steps[].action` | navigate, reload, back, forward, click, type, pressKey, select, check, scroll. A journey stays in one tab. |
| `steps[].effect` | `mutates` is the default for clicks, keys, selections, checkboxes and Enter. `view` says a control changes no data. It is refused when the control's name says that it saves, sends, pays or deletes. **A button that submits a form always counts as a possible change, also in a search form.** The project decides this from the page, whatever the step says. Declare such a step `mutates`, or let the journey use a link or a field that searches while typing. |
| `steps[].expect` | What the page must show afterwards. Required for clicks, keys and page loads. |
| `steps[].quickAfter`, `steps[].holdMs` | [Quick clicks](#quick-clicks), and how long the expected state must stay. |
| `steps[].during` | A passing state, such as a loading message. Not seeing it is reported and is no failure. |
| `steps[].budgetMs`, `budgetMs`, `goal.budgetMs` | Time limits for a step (default 10 s), for the whole journey including the read-back, and for the goal to show. |
| `steps[].maxRecoveries` | How often a step that was proven not performed may be tried again (default 2). |
| `steps[].covers` | Conditions the step exercises: empty, loading, slow, denied, validation_error, refresh, interruption, back_forward, unsaved. Declare `validation_error` or `denied` when the site is meant to refuse something, because otherwise a [refused request](#what-the-page-does-not-say) fails the step. |
| `goal.readBack` | `"reload"`, or `{ "url": … }` for a second page. Required when a step may change data, or when a check says something was saved, submitted, published or stored. |
| `never` | Must not show at any reading, from the start page on. |
| `teardown` | Steps that clean up. Starts with a navigation. |

Checks are the [workflow step checks](WORKFLOWS.md) (`url`, `title`, `element` by role and name) plus `text` with `contains`, and optionally `absent` or `count`. A drawing area is checked with [`canvas`](#drawing-areas). Say what must *not* show with `absent: true`. Text is compared without case. An `absent` or `never` text does not count when it only shows inside a longer word in other capitals: "NaN" is not in "retournant", but it is in "totalNaN". To prove that something was submitted once, count it: `count: 1` on a name only this journey uses.

### Quick clicks

People change their mind: they choose one thing and at once another. A page that asks its server each time can then show the answer for the first choice, because it came last. A journey that waits for each result never sees this. `quickAfter` names up to 3 controls that are clicked immediately before the step's own click, without waiting:

```json
{ "id": "change-mind",
  "action": { "type": "click", "target": { "role": "button", "name": "Paid invoices" } },
  "quickAfter": [{ "role": "button", "name": "Open invoices" }],
  "effect": "view",
  "expect": [
    { "kind": "text", "contains": "Invoice 1001" },
    { "kind": "text", "contains": "Invoice 2001", "absent": true }
  ] }
```

- `expect` describes the result of the **last** click. Also name something of the earlier choice that must be `absent`.
- The expected state must still show after `holdMs`, up to 10 seconds. It is 1 second with `quickAfter`, and 0 otherwise. Raise it when an answer of the site can take longer. `holdMs` also works without quick clicks, for a result that is overwritten later.
- Both kinds of control must be there before the first click. Only clicks declared `view` are allowed: quick clicks never change data. Every click asks the project and the policy as usual.
- The clicks are usually 10 to 20 ms apart. If they were more than 100 ms apart, for example because one needed an approval, a good result is **uncertain**, because it does not show how the page handles quick clicks. A wrong result still fails.
- It finds the problem only when the earlier answer really takes longer. On a site that always answers in the same order it passes.

### What the page does not say

After a click, key, selection or checkbox whose expected state showed, the journey asks the page three more things. It reads no content of any request and needs no permission.

- **Was the request refused?** A page can say "Your visit is booked" although its server said no. If a step that may change data sent requests to its own site and all of them were refused with status 400, 409 or 422, the step **fails**. With another error, or when some requests worked, the step is **uncertain**: the journey goes on, but it cannot pass. Not counted: an address that failed before the step too, one that worked at a second try, and a page that shows an alert or marks a field as invalid. The browser does not tell whether a request was a reading or a change.
- **Did the dialog take the focus?** A modal dialog, or a `<dialog>` with a control in it, must hold the keyboard focus within half a second after it opens. If not, that is a finding of its own (WCAG 2.4.3). The journey goes on and can pass.
- **Is the control in a closed menu?** When a control is missing, but a visible button opens the closed part it is in, the step is **uncertain**, not failed: the journey has to open the menu first. This happens when the same journey runs in a narrow window.

This does not replace a good read-back. Check the effect where it matters to someone else: after a booking, for example, that the time is no longer free.

### Drawing areas

Text says what a page claims, not what it draws. When the user is meant to see a drawing, for example a chart, a map or a signature, check the canvas too:

```json
{ "kind": "canvas", "context": "2d", "name": "Revenue chart" }
```

| Field | Meaning |
|---|---|
| `context` | How the site draws: `2d` or `webgl`. Required. In the developer tools, `document.querySelector("canvas").getContext("2d")` gives an object after the site has drawn in 2D, and `null` for WebGL. |
| `name` | The accessible name of the canvas: `aria-labelledby`, `aria-label` or `title`. Needed when more than one is visible. |
| `blank` | `true`: the canvas must show nothing, for example after "Clear". |

It passes when the canvas has more than one colour, and waits for that as long as the step may take. A canvas in one colour fails, whatever the colour. **A WebGL canvas that reads as one colour is uncertain, not failed**, because browsers often give a blank reading of one that shows something. So is one that holds pictures of another site, is in a frame, or is larger than 16 million pixels. The check does not know what is drawn: a grid that is always there counts as a drawing. No picture is kept or sent.

## Results

| Outcome | When |
|---|---|
| pass | The goal was seen, and seen again in the read-back if there is one. |
| fail | A step was performed but its expected state did not show in time, something forbidden showed, or the goal or read-back is contradicted. |
| uncertain | The goal has no check. The site refused something and it is not clear whether it matters. A control is in a closed menu. The page could not be read completely. A submit may or may not have happened. An unconfirmed click left a page that already looked right before. |
| untested | The scope, the policy or a person refused, a precondition was not met, the browser was the problem, or the run was cancelled. |

The report names the step where the journey ended, with what was expected and what was found. It also gives the time on task (without waiting for approvals), the number of steps, the recovery attempts and the point of abandonment. `checks` holds the same results in the common QA format.

Each step also says what a run record (#337) needs: its effect (`read`, `local` for the open page only, `external` when it may change data), whether repeating it is harmless, every attempt with its times and what became of the action, a check for each expected state with expected, actual and method, and the evidence with the time it was seen. Checks that count towards a result use evidence from after the attempt. No model decides any of them. A run record should treat every check as required except the `during` ones. `external` and `uncertain` map one to one; a step that is `pass` maps to verified.

**Reproduction.** A failure comes with the list of steps that leads to it. When asked to (`minimize`), the runner tries to shorten that list: it resets the data with the teardown and runs the journey again without one step at a time. A step is dropped only if the same step then fails in the same way on a page with the same text. It does not try this, and says so, when the journey is not `resettable`, when an approval was needed, when the failure does not come back, or when the goal failed rather than a step. In the last case, leaving out a step could itself be why the goal is not reached.

## Safety

- **No scope, no run.** The project scope is asked before every action and every reading. A step that may change data also needs `mutate`. An error from the scope counts as a refusal.
- There is no second execution engine. Each step is a one-step [workflow](WORKFLOWS.md) run, and every action goes through the browser controller with its domain rules, approvals, verification and audit. The scope can only narrow this. Sending, paying and deleting still ask the person.
- The journey stays on the host of its base address. A manual-only site is refused before anything opens.
- An action that may have happened is never repeated. Only failures that prove nothing was done are tried again.
- The step about to act is stored first, in a separate local database. If the extension's worker stops, `recover` closes the run without touching the browser: an open submit is `uncertain`. The teardown then waits until someone asks for it (`cleanUp`).
- The teardown runs after a pass, a failure and a cancel, under the same rules. It stops at the first step that is refused or does not work, and the report says that test data may be left. It does not run if no step acted, for example because a precondition showed the wrong site.

## Limits

- Clicks and keys are page events, not real input. The extension has no debugger permission. A browser "Leave site?" prompt needs real input, so it is not tested. Unsaved-work messages drawn by the page are.
- Only buttons, links, fields and similar controls can be found as elements. Everything else is checked as text of the top page. Text inside embedded frames, images, canvas and video is not read, and of a canvas only [whether it shows anything](#drawing-areas), so "playing" means that the page says so.
- Element and text checks see the moments when the page is read, not the time between.
- An address check ignores the query, the fragment and the port, and accepts longer paths.
- A reload shows what the site loads again, which can include a copy kept in the browser. A second page, or another place that lists the data, is stronger evidence.
- **A refused request is not always visible.** Chromium does not report a request when the page never reads its answer and the site forbids storing it (`Cache-Control: no-store`). A page that ignores errors can do just that, so the read-back stays necessary. A request is also missed when it is answered later than 0.2 seconds after the expected state showed. Requests to another site, form posts that load a new page, and WebSockets are not seen.
- A duplicate that appears only after the read-back is missed.
- The reproduction compares page text. A page that shows the time or random text will be reported as not reproducible, and a defect without any visible message can hide that a dropped step mattered.

## Calling it

```ts
const journeys = new JourneyRunner({ scope, executeAction, getTab, store, otherWork, cancelApprovals });
await journeys.recover();                                             // at worker start
const report = await journeys.run({ definition, baseUrl, tabId, signal, minimize, executeOptions });
await journeys.cleanUp(report.runId);                                 // only when teardown.state is "pending"
```

`executeAction` must be the controller's, with initiator `workflow`: `(action, extra) => controller.executeAction(action, { ...extra, initiator: 'workflow' })`. `executeOptions` is handed on as `extra` with every action of the run, for example its project run, and is not stored: give it to `cleanUp` again. With `user`, the assisted mode would not ask. `otherWork` and `activeLabel()` keep journeys, tasks, workflows and table jobs from using the browser at the same time.

## Tests

- [tests/unit/qa-journeys.test.ts](../tests/unit/qa-journeys.test.ts): the rules, on a fake application with a fake clock.
- [tests/unit/qa-journey-quick.test.ts](../tests/unit/qa-journey-quick.test.ts) and [tests/e2e/qa-journey-quick.spec.ts](../tests/e2e/qa-journey-quick.spec.ts): quick clicks.
- [tests/unit/qa-journey-canvas.test.ts](../tests/unit/qa-journey-canvas.test.ts) and [tests/e2e/qa-journey-canvas.spec.ts](../tests/e2e/qa-journey-canvas.spec.ts): drawing areas.
- [tests/e2e/qa-journeys.spec.ts](../tests/e2e/qa-journeys.spec.ts): the real extension on [synthetic pages](../tests/e2e/fixtures/qa-journeys/pages.js): editor, gallery, player, dashboard and community. Each seeded defect (false success, stale state, duplicate submit and others) has a clean twin that passes with the same definition. The runner itself runs in an extension page there, because no background route exists yet.
