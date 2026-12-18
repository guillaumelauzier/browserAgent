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

## 3. Phases

| Phase | Scope | Status |
|---|---|---|
| 5.1 | Engine: pinned versions, input checks, deterministic action steps through the controller, agent steps and conditions through the agent, loops, pause for the user, checkpoints and decisions on uncertain steps, allowed sites, restart recovery, export, routes | ✅ |
| 5.2 | Workflows page in the side panel: library, import and publish with errors shown, a run form built from the parameters, run view with steps and log, the decision buttons, history and export | planned |
| 5.3 | Authoring: save a finished agent task as a draft workflow (its actions with described targets instead of refs), a JSON editor with validation, built-in examples | planned |
| 5.4 | Budgets and profiles: per-workflow budgets (actions, pages, minutes) and per-domain permission profiles | planned |

## 4. Limits of 5.1

* There is no UI yet (5.2): workflows are published and run through
  messages.
* A table job's row that starts while a run is going is refused, and the
  job pauses with that message.
* Values an agent step remembers are kept in its checkpoint but can't be
  used in later templates. The definition format only scopes parameters
  and loop variables.
* `switchTab` can't be used in a workflow, because tab ids are never
  stored in definitions. `openTab` moves the run to the new tab.

## 5. Tests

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
