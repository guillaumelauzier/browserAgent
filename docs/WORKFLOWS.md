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
| `maxActions` | browser actions of action steps, plus the actions of agent steps once each agent task ends | 1–10 000 |
| `maxPages` | page loads started by action steps (`navigate`, `openTab`, `back`, `forward`, `reload`), including attempts that failed after dispatch | 1–1 000 |
| `maxMinutes` | running time (`usage.activeMs`): added at every save, so time paused or waiting for a person does not count, and it survives a worker restart | 1–1 440 |

* The check runs **before a step's intent is saved** (`WorkflowRunner.checkBudget`).
  A step past the limit is never started, no intent is written, so nothing
  is left uncertain. The run fails with `BUDGET_EXCEEDED` and says which
  limit and step. A bigger budget needs a new version.
* Usage is kept on the run (`run.usage`: `agentActions`, `pages`,
  `activeMs`); the panel shows it against the budget.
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

## 3. Phases

| Phase | Scope | Status |
|---|---|---|
| 5.1 | Engine: pinned versions, input checks, deterministic action steps through the controller, agent steps and conditions through the agent, loops, pause for the user, checkpoints and decisions on uncertain steps, allowed sites, restart recovery, export, routes | ✅ |
| 5.2 | Workflows page in the side panel: library, import and publish with errors shown, a run form built from the parameters, run view with steps and log, the decision buttons, history and export | ✅ first version (§2c) |
| 5.3 | Authoring: save a finished agent task as a draft workflow (its actions with described targets instead of refs), a JSON editor with validation, built-in examples | partial: JSON editor with validation and one example; saving a task as a workflow is open |
| 5.4 | Budgets and profiles: per-workflow budgets (actions, pages, minutes) and per-domain permission profiles | ✅ (§2b) |

## 4. Limits

* Authoring is JSON only: there is no "save this task as a workflow" and no
  form editor yet (5.3). The page has no nav-dot for runs that need the
  person; the run list marks them.
* Budgets: an agent step's actions are counted when its task ends, so one
  agent step can go past `maxActions` (it is held by the agent's own
  per-task limits); its page loads are not counted in `maxPages`.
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
