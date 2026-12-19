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
  * **stop the run**.

  "Mark done" and "repeat" then continue the run.
* **An agent step** that ends any way other than `completed` (failed,
  stopped from the Agent tab) is uncertain too: it may have done part of
  the work.
* **A condition** that isn't decided pauses the run. It is read-only, so
  resuming simply asks again.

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
| `wfRunResolve` (`mark_done`, `repeat`, `stop`) | settle an uncertain step |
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
* **Publish a workflow**: paste JSON (or **Load example**); every validation
  problem is listed with its path.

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
  the draft; empty for every draft the tests build). The page puts the JSON
  in the editor with the notes; the person edits it and presses **Publish**,
  which validates it again like any other definition.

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

### Workflows tab dot

`useWorkflowsWaiting` (`src/ui/components/workflows/`) keeps the ids of runs
with `pending` from `wfRuns` and the `workflowRun` event; the Workflows tab
shows a dot while any run needs the person.

## 3. Phases

| Phase | Scope | Status |
|---|---|---|
| 5.1 | Engine: pinned versions, input checks, deterministic action steps through the controller, agent steps and conditions through the agent, loops, pause for the user, checkpoints and decisions on uncertain steps, allowed sites, restart recovery, export, routes | ✅ |
| 5.2 | Workflows page in the side panel: library, import and publish with errors shown, a run form built from the parameters, run view with steps and log, the decision buttons, history and export | ✅ first version (§2c) |
| 5.3 | Authoring: save a finished agent task as a draft workflow (its actions with described targets instead of refs), a JSON editor with validation, built-in examples | ✅ (§2d): save a task as a draft, JSON editor with validation, four examples; no form editor |
| 5.4 | Budgets and profiles: per-workflow budgets (actions, pages, minutes) and per-domain permission profiles | ✅ (§2b) |

## 4. Limits

* Authoring is JSON: a draft from a task, or an example, is edited as JSON.
  There is no form editor.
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
