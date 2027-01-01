# Milestone 5: reusable workflows (design)

Issue #4. Builds on the definition format and versioned storage of #18, the
checkpoint rules of #19, and the tab ownership and budgets of #20.

## 1. Decisions

* **A workflow is a published, immutable version.** A run pins the
  `(id, version)` it started with. Publishing a change needs a higher
  version, so a run in progress never changes under it.
* **Action steps don't use the model.** Their `{{inputs}}` and loop items
  are filled in as plain text, and the action goes through the same browser
  controller as every other action: domain rules, risk classification,
  approvals (with `initiator: 'workflow'`), verification, the timeline and
  the audit log. A workflow made only of action steps needs no model and no
  model consent.
* **Agent steps and `if` conditions reuse the agent.** Each is handed over
  as an agent task with a fixed one-step plan (the same path table jobs use,
  `startPrepared`). That task is held to the run's tab and the workflow's
  `allowedDomains`. A condition is a read-only condition step, and its
  answer is saved with the step.
* **Intent before effect, and no blind repeats.** Every step follows the
  rules in `src/workflows/checkpoints.ts`:
  * an `intent` checkpoint is saved before the step runs, and its outcome
    after;
  * a completed step never runs again;
  * a step that may or may not have happened pauses the run until a person
    decides.
* **One thing holds the browser at a time.** A workflow run refuses to
  start while an agent task or another run is going. While a run is going,
  the agent refuses new tasks and table-job rows. The run's own agent steps
  are the exception.

## 2. Phase 5.1: the engine (`WorkflowRunner`)

`src/workflows/WorkflowRunner.ts`, with `src/workflows/inputs.ts`.

### Starting

`start({ workflowId, version?, inputs, tabId })`:
1. Loads the definition: the latest version when none is given. It is
   validated again when read.
2. Checks the inputs against the parameters (`checkInputs`):
   * fills in defaults and converts types;
   * an `url` input must be an http(s) address the extension may open;
   * unknown names are refused;
   * every problem is reported at once.
3. Requires model consent up front if any step uses the model.
4. Saves the run (`running`, with its tab) and starts walking.

### Walking

The steps are walked in order. Steps that already completed are skipped,
so a resumed run continues where it stopped.

| Step | What happens |
|---|---|
| `action` | Renders the action, checks the allowed sites, binds the run's tab, then: intent → `executeAction` → outcome |
| `agent` | Intent → an agent task with plan `[subgoal: <instruction>]` → waits for it to end → outcome |
| `if` | If the condition has no saved answer: intent → an agent task with plan `[condition: <condition>]` → the answer is saved with the step. Then the branch is walked |
| `forEach` | The items are a list input, or a text input split into non-empty lines (at most 500). The body is walked once per item, with `{{<as>}}` and `{{<as>_index}}` |
| `pauseForUser` | Intent, then the run pauses with `pending: user_step`. **Continue** completes the step and goes on |

Templates are filled in one pass, so a value that contains `{{…}}` stays
plain text. Field names and the action type are never templated. A
rendered `navigate` or `openTab` address must still be one the extension
may open.

### Outcomes of an action step

| Result | Idempotent step | Non-idempotent step |
|---|---|---|
| success, verified or nothing to verify | completed | completed |
| success, no observable change | completed | **uncertain**: the run pauses for a person |
| success, verification failed | failed, pause | **uncertain** |
| error proving nothing ran (target not found, ambiguous, blocked by policy, approval rejected or stale, permission needed, restricted page, …) | failed, pause (or retry) | failed, pause |
| any other error (timeout, navigation failed, internal) | failed, pause (or retry) | **uncertain** |

* **Retries** are automatic only when all of these hold:
  * the step is declared idempotent;
  * it has a retry rule;
  * the error code is in the rule's `retryOn` list;
  * attempts remain.

  Otherwise the run pauses with the reason. Resume tries a failed step
  again; that is safe because nothing happened or the step is idempotent.
* **Uncertain** sets `pending: uncertain_step`. Resume is refused until the
  person chooses one of:
  * **mark it done**: it is never repeated;
  * **repeat it**: it runs once more;
  * **stop the run**;
  * **check the page** (PERF-12), offered only for an action step with
    postconditions (`expect`): the run reads the page for the step's
    expected result and dispatches **no** browser action. Counts for
    `added` compare with the counts saved on the step's intent checkpoint
    (`baseline`) just before the uncertain attempt, so this also works after
    a browser restart. If the result is there, the step counts as done and is
    never performed again; if not, the step stays uncertain with what was
    missing, and the person chooses again.

  "Mark done", "repeat" and "check the page" then continue the run.
* **An agent step** that ends any way other than `completed` (failed,
  stopped from the Agent tab) is uncertain too: it may have done part of
  the work.
* **A condition** that isn't decided pauses the run. It is read-only, so
  resuming simply asks again.

### Typed step checks (format 2, PERF-12)

An action step may carry `require` (preconditions) and `expect`
(postconditions): lists of typed checks, `src/workflows/checks.ts`. They are
read from the page by the runner (a fresh DOM snapshot and the tab record),
never by a model, and they do not trust the controller's own report.

| Check | Holds when |
|---|---|
| `{ kind: 'url', equals }` / `{ kind: 'url', host }` | the tab is at that destination (same site, path as a prefix) / on that host |
| `{ kind: 'title', contains }` | the page title contains the text (case-insensitive) |
| `{ kind: 'element', target, count }` | exactly `count` visible elements match `target` |
| `{ kind: 'element', target, added }` (postconditions only) | `added` more match than just before the action |
| `{ kind: 'element', target, absent: true }` | none matches |
| `{ kind: 'element', target, value?, checked?, expanded?, disabled? }` | **exactly one** visible element matches (two is a failure, never "the first"), and its state is the one given |

* **Targets** are described by role and accessible name (or text, label,
  placeholder), never by a snapshot ref, so a check holds across re-renders
  and page loads. String fields take `{{templates}}` from the run's inputs.
* **Waiting.** A check is read until it holds or 5 s pass (pauses of 100,
  250, 500, then 1000 ms). A count on a snapshot that left elements out
  never passes.
* **Preconditions** are read before the step's intent is saved. A failure
  performs nothing and pauses the run with what was expected and what the
  page shows; resuming reads them again.
* **Postconditions** are read after an action the controller reported as
  done. Counts for `added` are taken just before the action. A failure is
  treated like a verification failure in the table above: an idempotent step
  fails and pauses (or retries); a **non-idempotent step is uncertain** and
  waits for a person. It is never repeated on its own.
* **Privacy.** A failure names the element and, except for a password,
  one-time-code or payment field, its value; it is written only to the run's
  local log.
* **Formats.** This build writes format 2 and still reads format 1 (a format
  1 definition is a valid format 2 one). A build that only knows format 1
  refuses format 2 definitions. The form editor shows `require` and `expect`
  read-only and keeps them when the step is edited.

### Allowed sites

When the workflow sets `allowedDomains`:
* `navigate` and `openTab` to other hosts are refused before anything runs.
* Every other action is refused while the run's tab shows a page outside
  them.
* A navigation that lands outside them (for example a redirect to a login
  page) completes the step and then pauses the run.
* Agent tasks get the same limit through `TaskRecord.allowedDomains`,
  checked by `checkAllowedDomains` in the agent's action path. The limit
  adds to the global domain rules and never replaces them.

### Pause, stop, restart

* **Pause and stop** take effect between steps. During an agent step they
  pause or stop its task too. Resuming a run whose agent task is paused
  resumes that same task: no second task is started.
* **When the service worker starts**, `recover()` reconciles every
  unfinished run (`WorkflowRunLedger.reconcileAll`):
  * a running run is paused;
  * an interrupted idempotent step is repeated on resume;
  * an interrupted non-idempotent step is uncertain;
  * an agent task that was carrying out a step is stopped, so the person
    settles the step;
  * an open `pauseForUser` simply asks again.

  Nothing restarts on its own.

Runs made of many independent items (crawls, rows, issues, submissions) follow
the same rules per item: see [item runs](ITEM-RUNS.md).

### Limits and records

* A run starts at most 2000 steps, counting every iteration. A loop takes
  at most 500 items.
* Step outputs kept in checkpoints are clipped to 4000 characters:
  * extracted text;
  * an agent step's summary and remembered values;
  * a condition's answer.
* The run keeps counters (steps, browser actions, agent tasks) and a log of
  at most 300 entries.
* `export(runId)` returns the run, its checkpoints and the exact definition
  version as one JSON document.

### Messages

| Requests | |
|---|---|
| `wfList`, `wfGet`, `wfPublish` | library |
| `wfRunStart` (`tabId` defaults to the active tab) | start a run |
| `wfRuns`, `wfRunGet` | history and detail |
| `wfRunPause`, `wfRunResume`, `wfRunStop` | control |
| `wfRunContinue` | finish a `pauseForUser` step |
| `wfRunResolve` (`mark_done`, `repeat`, `stop`, `verify`) | settle an uncertain step (`verify`: check the page, PERF-12) |
| `wfRunDelete` (finished runs only), `wfRunExport` | housekeeping |

Each saved run state is emitted as the `workflowRun` event.

## 2b. Phase 5.4: budgets and permission profiles

Both are optional fields of the definition, validated by `schema.ts` and part
of the published (immutable) version, so a run always uses the limits it
started with.

### Budgets (`budget`)

```json
"budget": { "maxActions": 40, "maxPages": 10, "maxMinutes": 15 }
```

| Field | Counts | Range |
|---|---|---|
| `maxActions` | browser actions of action steps and of agent steps | 1–10 000 |
| `maxPages` | page loads (`navigate`, `openTab`, `back`, `forward`, `reload`) started by action steps and agent steps, including attempts that failed after dispatch | 1–1 000 |
| `maxMinutes` | running time (`usage.activeMs`): added at every save, so time paused or waiting for a person does not count, and it survives a worker restart | 1–1 440 |

* The check runs **before a step's intent is saved** (`WorkflowRunner.checkBudget`).
  A step past the limit is never started, no intent is written, so nothing
  is left uncertain. The run fails with `BUDGET_EXCEEDED` and says which
  limit and step. A bigger budget needs a new version.
* Usage is kept on the run (`run.usage`: `agentActions`, `pages`,
  `activeMs`); the panel shows it against the budget.
* **Agent steps get what is left.** Before an agent step (or condition)
  starts, the runner computes the remaining `maxActions` and `maxPages` and
  passes them as `startPrepared({ workflowLimits })` →
  `TaskRecord.workflowLimits`. The orchestrator checks them with
  `checkWorkflowLimits` (`taskGuards.ts`): the action limit before every
  decision, the page limit before a page load is dispatched (the refused
  load is logged as `REFUSED (BUDGET_EXCEEDED)` and nothing runs). Unlike
  the agent's own per-task limits, which pause for a raise, reaching a
  workflow limit **fails the task**, because a pinned budget cannot be
  raised. The runner then fails the run with `BUDGET_EXCEEDED` and records
  the step as failed (it may have done part of its work; the message says
  so). A step that fails for any other reason inside its limits is still
  uncertain and waits for the person. The task's page loads
  (`TaskRecord.pageLoads`) are added to `usage.pages` when it ends.
* Limits that still apply on top: the engine's 2000 step starts per run, and
  the agent's own per-task limits (Settings → Agent) inside agent steps.

### Permission profiles (`domainProfiles`)

```json
"domainProfiles": [
  { "domain": "shop.example", "mode": "approve_changes" },
  { "domain": "*.reports.example", "mode": "read_only" }
]
```

| Mode | On matching pages |
|---|---|
| `read_only` | `click`, `clickAt`, `type`, `pressKey`, `select` and `check` are **blocked** (`POLICY_BLOCKED`) before the page is touched. Reading, scrolling, waiting and navigating stay allowed |
| `approve_changes` | the same page-changing actions always **need a person's approval**, whatever the execution mode |

* Enforced in the security policy, not the engine: `classifyAction` takes
  `PolicyContext.domainProfiles` and matches the tab URL and the embedded
  frame URL; the strictest match wins (`profileFor`). The controller passes
  them through `ExecuteOptions.domainProfiles`, so approvals, revalidation,
  audit and the timeline are unchanged.
* Action steps pass the profiles with every action. Agent steps get them via
  `startPrepared({ domainProfiles })` → `TaskRecord.domainProfiles`, and the
  orchestrator passes them with each of the task's actions.
* Profiles only add restrictions. Global blocklists, allowlists, manual-only
  sites, sensitive-field rules and `allowedDomains` all still apply.
* A blocked action is "not performed", so the run pauses with the reason and
  the step is never uncertain.

## 2c. Phase 5.2: the Workflows page

`src/ui/pages/WorkflowsPage.tsx` with `src/ui/components/workflows/*`, a
**Workflows** tab in the side panel. It only uses the `wf*` routes and the
`workflowRun` event (its own event subscription), so it adds no new
background behaviour.

* **Runs**: newest first; a run that needs the person is marked "Needs you"
  and opened first. The run view shows status, budget use, the pending
  message with **Mark done / Repeat it / Stop run** (uncertain step) or
  **Continue** (`pauseForUser`), Pause / Resume / Stop, Export (JSON file),
  Delete (finished runs), the checkpoints and the log.
* **Workflows**: the library; selecting one shows its sites, budget and
  permission profiles and a run form built from its parameters (empty fields
  use the defaults; the background checks every value). **Run in this tab**
  starts it in the active tab.
* **Publish a workflow**: write it in the form or paste JSON (or **Load
  example**); every validation problem is listed with its path (§2d, Form
  editor).

## 2d. Phase 5.3: authoring

### Save a task as a workflow

`src/workflows/authoring.ts` (`draftFromTask`), the `wfDraftFromTask`
request, and the **Save a task as a workflow…** picker on the Workflows page.

* **Recording.** When an agent action succeeds, the orchestrator keeps a
  replayable copy on the task's result log entry (`AgentLogEntry.recorded`,
  built by `src/agent/orchestrator/actionRecord.ts`):
  * the snapshot ref is replaced by a **described target**: the role and
    accessible name of the element the controller resolved (falling back to
    its visible text or placeholder, then to the non-ref fields the model
    used). An action whose element cannot be described is not recorded;
  * **typed text is never kept** (`text: ""`); a password, one-time-code or
    payment field is marked `sensitive`;
  * tab ids and timeouts are dropped, and the host of the page is kept;
  * `snapshot`, `screenshot`, `listTabs`, `switchTab`, `closeTab`,
    `clickAt` and failed actions are not recorded.
* **Drafting** (finished tasks only: completed, failed or stopped):
  * every recorded action becomes an action step `s1`, `s2`, … with
    `idempotent` from the agent's own rule (`isIdempotent`);
  * each typed field becomes a required `string` parameter `text_N`
    (no default); the same field typed twice shares one parameter;
  * `allowedDomains` lists the hosts the actions ran on and opened;
  * a suggested budget: `maxActions` = 2 × steps + 5, `maxPages` =
    2 × page loads + 2;
  * the id is `from-task-<slug>`, made unique against the library; version 1;
  * actions with template braces or addresses the extension may not open
    are left out, and the draft's notes say how many;
  * notes also say when the draft does not start by opening a page, when the
    task did not complete, and when the task's log (last 300 entries) may
    have lost early actions.
* **Never published automatically.** The request returns
  `{ definition, notes, problems }` (`problems` is the schema validation of
  the draft; empty for every draft the tests build). The page opens the
  draft in the form editor with the notes; the person edits it and presses
  **Publish**, which validates it again like any other definition.

### Compiling a verified task (PERF-12, #174)

`src/workflows/compile.ts` (`compileTask`). The same request
(`wfDraftFromTask`) first tries to **compile** the task; when the task does
not qualify, it returns the plain draft above, with a first note saying why.

* **Only fully verified tasks are compiled.** The task completed; every
  page-changing action it ran was verified on the page and can be replayed
  (no click by screen position, tab switch or tab close); no action failed;
  no action has an unknown outcome; the owner was never asked a question;
  and nothing was left out of the draft. Each result entry carries the type
  of its action (`AgentLogEntry.actionType`) for this.
* **Typed postconditions from verified evidence only:**
  * navigate / open a tab → `{ kind: 'url', host }`;
  * type (not a password, code or payment field, not sent with Enter) → the
    field holds `{{text_N}}`, the run's input;
  * check / uncheck → the control's `checked` state;
  * a verified count in the plan ("Verify that one Delete button appears",
    or the compiled verify primitive) → `added` (or `count` for a total) on
    the last action at or before that plan step.
* **Replay is the workflow runner.** There is no second engine: every action
  goes through the browser layer's security policy and approval gate, the
  allowed sites and domain profiles are checked again, typed text comes from
  the run's inputs, and the exactly-once checkpoints apply. Nothing approved
  during the original task is stored. A run of action steps makes **no model
  call**.
* Like any draft, a compiled workflow is never published automatically.
* **An uncertain step is settled from the page, not by repeating it.** A
  timeout, a lost result or a restart during a compiled click leaves the
  step uncertain; **Check the page** reads its postcondition (for example
  "1 new Delete button" against the count saved before the click) and
  completes the step without clicking again.
* **Benchmark:** `npm run bench:workflows` (`tests/perf/workflow-replay.perf.test.ts`)
  replays compiled tasks on a page that re-renders and asserts 0 model calls,
  0 agent tasks and the exact number of browser actions; it also measures
  settling an uncertain step from the page (0 actions). Fakes only: not a live
  Chrome, Ollama or Apple Silicon measurement.

### Built-in examples

`src/workflows/examples.ts` (`WORKFLOW_EXAMPLES`), offered in the editor's
**Examples…** picker. All synthetic (`example.com`), each with a budget and a
permission profile, and each validated in the tests:

| Example | Shows |
|---|---|
| Read a page heading | navigate + extract, read-only profile |
| Search a site | a typed parameter, `pressKey`, a retry rule, approve-changes profile |
| Read several pages | `forEach` over a list given one address per line |
| Summarize, then check with a person | an agent step and `pauseForUser` |

### Form editor

`src/ui/components/workflows/{WorkflowEditor,WorkflowForm}.tsx`, with the
pure helpers in `src/workflows/form.ts`. The **Publish a workflow** card has
two tabs over one definition: **Form** (the default) and **JSON**.

* **The form edits the definition object itself.** There is no separate
  form model: every control reads one path of the definition and writes it
  back with an immutable `setAt` that copies only the containers on that
  path. So switching tabs round-trips losslessly (`JSON.parse` of the JSON
  tab equals the form's definition, and back), and a field the form has no
  control for is never dropped.
* **What it edits:**
  * metadata: id, version, name, description (the format version is shown);
  * parameters: name, type, required, description, default (converted for
    the type; empty means no default); add, move, remove;
  * allowed sites, budget (`maxActions`, `maxPages`, `maxMinutes`; all
    empty removes the budget) and permission profiles;
  * the ordered steps, nested to any depth: browser actions (every action
    type a workflow may store, with its fields, the element description,
    the wait condition and the timeout), agent steps, `if` with `then` and
    an optional `else`, `forEach` (a parameter and a loop variable) and
    `pauseForUser`; `idempotent`, `checkpoint` and the retry rule (the
    retryable codes as checkboxes). Steps are added by kind with an unused
    id, removed, and moved up or down;
  * the completion criteria.
* **Unknown or advanced fields** (a field from a newer format, `tabId`, a
  snapshot `ref`, `clickAt`, …) are shown read-only as JSON under "Other
  fields", with the validator's message for them, and are kept through every
  edit. They can be changed in the JSON tab.
* **One validator.** As you edit, the editor runs
  `validateWorkflowDefinition`, the same function the background runs on
  Publish, and shows each problem next to its field (`aria-invalid`,
  `aria-describedby`) and in a list with its path; a polite live region
  announces the count. Nothing in the editor publishes: **Publish** sends the
  definition to `wfPublish`, which validates it again and stores it.
* **Typed values are not changed silently.** A number field that holds
  something other than a number keeps the text, so the validator reports
  it; an empty optional field removes its key.
* **JSON tab.** Typing updates the definition whenever the text parses. The
  Form tab is refused, with the text kept, while the text does not parse or
  is not a JSON object; **Publish** on the JSON tab refuses unparsable text
  as before.
* **Drafts and examples open in the form**: **Save a task as a workflow…**
  and **Examples…** fill the form; neither publishes.
* **Accessibility.** Every control has a label tied to it by id (so the
  value is not part of its name), hints and problems are linked with
  `aria-describedby`, steps and parameters are fieldsets with a legend, the
  tabs are a `tablist` (arrow keys switch), the up and down buttons reorder
  from the keyboard and keep focus on the moved item, and additions,
  removals and moves are announced in a live region.

### Workflows tab dot

`useWorkflowsWaiting` (`src/ui/components/workflows/`) keeps the ids of runs
with `pending` from `wfRuns` and the `workflowRun` event; the Workflows tab
shows a dot while any run needs the person.

## 3. Phases

| Phase | Scope | Status |
|---|---|---|
| 5.1 | Engine: pinned versions, input checks, deterministic action steps through the controller, agent steps and conditions through the agent, loops, pause for the user, checkpoints and decisions on uncertain steps, allowed sites, restart recovery, export, routes | ✅ |
| 5.2 | Workflows page in the side panel: library, import and publish with errors shown, a run form built from the parameters, run view with steps and log, the decision buttons, history and export | ✅ first version (§2c) |
| 5.3 | Authoring: save a finished agent task as a draft workflow (its actions with described targets instead of refs), a JSON editor with validation, built-in examples, a form editor | ✅ (§2d): save a task as a draft, a form editor and a JSON tab with live validation, four examples |
| 5.4 | Budgets and profiles: per-workflow budgets (actions, pages, minutes) and per-domain permission profiles | ✅ (§2b) |

## Table-job rows (PERF-12)

A table job in agent mode can opt in to **Repeat the first row's steps without
AI** (`JobConfig.repeatSteps`, off by default).

1. The agent does a row. If every action was verified, `compileRow` turns the
   row into a workflow definition. Typed and selected values become the row's
   columns; the values themselves are not kept. The definition is saved on the
   job, not in the workflow library.
2. Each other row starts a run of that definition with its own values. Every
   action goes through the same policy, domain and approval checks as an agent
   action. An approval given for one row is never reused for another. No model
   is called.
3. The job settles the row from the run:

| Run | Row |
| --- | --- |
| completed | done, marked "without AI"; the run is deleted |
| page does not match, nothing unrepeatable done | the agent does the row, and that row may be compiled again (3 times per job at most) |
| page does not match after an unrepeatable step | job paused; the agent does not take over |
| outcome of a step unknown | job waits; decide in the Workflows tab |
| approval rejected, or refused by policy | job paused; Resume asks again |
| stopped | row left pending, job paused |

The job is not compiled, and the agent does every row, when: it has output
columns; the instruction depends on the row ("if…"); typed text is not exactly
one column's value; a column the instruction names was not used; a field is
sensitive; or the last unrepeatable step has no result that can be checked,
such as the page it led to. The job log gives the reason. A row with a blank
value, or a tab on another site, goes to the agent. LinkedIn rows stay manual.

**Addresses from the table (`Open {{url}}, …`).** The address must be the
column's value as it stands. A row's address is opened without the AI only when
the agent could open it without asking: on the site the tab is on (or one the
instruction names), within the compiled steps' sites, and without the long
parameters that count as a way to send data out. Any other address goes to the
agent, which asks you. So a list of pages on one site repeats; a list of
different sites is done by the agent row by row. On arrival, the page must be
the row's own address (or, when the first row was redirected, on that site).

The steps are checked, but whether they are the *right* steps for every row is
the owner's judgement: use it only when every row needs the same steps.

## 4. Limits

* The form edits the fields the format defines. Unknown fields are shown
  read-only and kept; change or remove them in the JSON tab. A step's kind
  can't be changed in place: add a step of the new kind and remove the old
  one. Steps move up or down within their list, not between lists.
* A draft repeats the task's actions as they were. Values the agent read or
  remembered, its decisions and its conditions are not turned into steps;
  wrap such parts in an agent step by hand. A task from before this version
  has no recorded actions and cannot be saved.
* A described target matches by role and name (case-insensitive substring),
  so a page with several equal controls may need `nth` or `exact` added by
  hand.
* Budgets: `maxMinutes` is checked between steps, so one agent step can run
  past it (its own per-task time limit still applies).
* A budget cannot be raised for a run in progress: publish a new version and
  start a new run.
* A table job's row that starts while a run is going is refused, and the
  job pauses with that message.
* Values an agent step remembers are kept in its checkpoint but can't be
  used in later templates. The definition format only scopes parameters
  and loop variables.
* `switchTab` can't be used in a workflow, because tab ids are never
  stored in definitions. `openTab` moves the run to the new tab.

## 5. Tests

Phase 5.3 form editor:

* `tests/unit/workflow-form.test.ts` (16): validator path notation; `setAt`,
  `moveAt`, `appendAt` and `removeAt` touch nothing else; typed values;
  budget and optional lists removed when empty; new steps and parameters get
  unused names, and a filled-in step of every kind validates; changing an
  action type or wait kind keeps shared and unknown fields; every example
  and two task drafts round-trip losslessly through both tabs; unknown
  fields are kept through edits in either tab and still reported; the Form
  tab is refused while the JSON does not parse.
* `tests/unit/workflow-form-editor.test.tsx` (10, jsdom): every example and
  a draft open in the form with no "Other fields" and no problems; adding a
  step shows the validator's problem on its field (`aria-invalid`, described
  by the problem and the hint) and the live count, and fixing it clears
  them; remove and reorder with the buttons, focus kept on the moved step;
  nested loop body, element description, budget and parameter edits;
  unknown fields read-only and kept; the JSON tab in sync both ways.
* `tests/e2e/workflows.spec.ts` (+1): on the real extension, a workflow is
  built in the form (sites, budget, three steps, one moved with the
  keyboard, a criterion), its JSON tab is checked, it is published with
  **Publish** and runs on the fixture page with no model (counter 0 → 1,
  extracted "1"). The 5.2 and 5.3 page tests now open the JSON tab and check
  that the draft opens in the form.

Phase 5.3 and the agent-step budget:

* `tests/unit/workflow-authoring.test.ts` (12): recording (described target
  from the resolved element, no typed text, sensitive fields, what is left
  out, fallbacks); `checkWorkflowLimits`; drafts (valid as built, shared
  parameters, allowed sites, budget, idempotence, unique ids, notes, refused
  tasks, left-out actions); every example validates.
* `tests/integration/workflow-agent-limits.test.ts` (4): the remaining
  budget handed to each agent step; only the limits set; an agent step
  stopped at its limits fails the run with `BUDGET_EXCEEDED`, while other
  failures stay uncertain; agent page loads count in `usage.pages`.
* `tests/integration/orchestrator.test.ts` (+3): the task fails before going
  past `maxActions` or loading a page past `maxPages`; ordinary tasks are
  unchanged; successful actions are recorded without refs, tab ids or typed
  text.
* `tests/e2e/workflows.spec.ts` (+1, and the nav-dot in the 5.2 test): a
  mock-model task clicks Increment three times; the Workflows page drafts it
  (role/name targets, `127.0.0.1`), nothing is published until **Publish**,
  and the published draft moves the real counter from 3 to 6 with no model.

Phase 5.2 and 5.4:

* `tests/unit/workflow-budgets-profiles.test.ts` (8): profiles in
  `classifyAction` (read-only blocks every page-changing action, reads and
  navigation allowed, approve-changes in autonomous mode, other hosts,
  never relaxes the global rules, frame URL, strictest wins); budget and
  profile validation with paths.
* `tests/integration/workflow-budgets.test.ts` (10): each budget stops the
  run before the step past it with no intent written; page loads that failed
  after dispatch count; running time excludes time paused; agent-step
  actions count; usage without a budget; profiles passed to action and agent
  steps; a profile-blocked action pauses as "not performed".
* `tests/integration/browser-controller.test.ts` (+2): read-only blocks
  before the page is touched; approve-changes asks in autonomous mode.
* `tests/integration/orchestrator.test.ts` (+1): an agent step's task passes
  the profiles with each action; ordinary tasks pass nothing.
* `tests/e2e/workflows.spec.ts` (+2): on the real extension, a read-only
  profile blocks the click (audited as blocked, counter unchanged) and a
  budget fails the run before the third press; the Workflows page shows
  JSON and validation errors, the budget and profiles, the approve-changes
  approvals, and settles an uncertain step with **Mark done**.

Phase 5.1:

* `tests/integration/workflow-engine.test.ts` (16):
  * order, templates, loops and the run tab;
  * intent and outcome per step, outputs and counters;
  * pause on "not performed" and resume without repeats;
  * uncertain steps: mark done and repeat;
  * retry rules;
  * allowed sites before acting and after landing;
  * input checks;
  * `pauseForUser`;
  * stop;
  * agent steps: one-step plan, run tab, sites, loop variables, output;
  * an agent step that fails is uncertain;
  * conditions and branches;
  * model consent;
  * pause and resume of the same agent task;
  * stop with an agent task;
  * restart recovery;
  * export and delete.
* `tests/unit/workflow-inputs.test.ts` (7): input coercion and problems,
  loop items, one-pass templates, action rendering, allowed sites, output
  clipping, the agent-side site guard.
* `tests/unit/workflow-checkpoints.test.ts` (+2): uncertain outcomes;
  `pauseForUser` across a restart.
* `tests/integration/orchestrator.test.ts` (+1): the agent waits while a
  run holds the browser except for the run's own steps, and keeps those to
  the workflow's sites.
* `tests/e2e/workflows.spec.ts` (2), on the real extension with no model:
  * publish rules: same content, conflicting content, `clickAt` refused;
  * a three-press loop that moves the real counter to 3, checked in the
    checkpoints, the extracted text and the audit log (`initiator:
    workflow`);
  * a click with no visible effect pauses the run as uncertain, is not
    repeated, and the run continues after "mark done".
