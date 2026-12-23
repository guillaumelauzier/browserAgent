# QA retests

Status: partly implemented (#357). Comparing two saved runs, entering a result, history, project overview and the retest comment work. **A retest cannot be started yet**, because the journey runner (#349) is not merged: the part that would open a site is an empty port, and the panel says so. Plans, triggers, limits and the stop switch are tested with a synthetic runner only. Nothing is live-certified and nothing was posted to the real GitHub.

A retest checks on a new build whether a [finding](QA-FINDINGS.md) of a saved [run](QA-REPORTS.md) still fails.

```text
owner starts a plan ──────┐
new build sent or seen ───┴▶ claim, saved first ─▶ runner ─┐
two saved runs ────────────────────────────────────────────┼▶ decide ─▶ history ─▶ note on the finding
result entered by the owner ───────────────────────────────┘                   └▶ comment, after approval
```

| File in `src/qa/retest/` | Contents |
|---|---|
| `runner.ts` | The port to a test runner. The one file to change when #349, #344 and #345 land |
| `pins.ts` | The conditions of a result, and when two results can be compared |
| `outcome.ts` | The decision, one pure function |
| `history.ts` | Results, and what earlier ones mean for a new one |
| `selection.ts` | Which checks are replayed |
| `compare.ts` | Two saved runs |
| `portfolio.ts` | One row per project |
| `project.ts`, `origin.ts` | The owner's setup, and the exact site address |
| `RetestStore.ts` | Local storage, and the claim of a run |
| `RetestService.ts` | Plan, triggers, run, stop switch, recovery |

## Outcomes

| Outcome | When |
|---|---|
| Fixed | The same check ran to its end on a confirmed new build, under every condition in which it failed. It passed 2 times under each (5 after an intermittent finding), never failed, and there is evidence from after each attempt. |
| Still failing | It failed in every attempt. |
| Regression | The same, after an earlier retest on another build was *fixed*. |
| Flaky | It passed and failed on the same build. Earlier retests of that build count. |
| Changed baseline | A condition other than the build is different or not known. The result names it. |
| Unable to reproduce | It passes on the build it was found on. |
| Not verified | Everything else: login wall, missing page, refused step, page not read, stopped run, uncertain step, unconfirmed build, wrong address, no evidence, too few passes, check not run. |

If the conditions of a finding end differently, the worst one counts. Only *Fixed* is shown in green.

The numbers 2 and 5 are our choice. A problem that shows in half of the attempts passes 5 times in a row once in 32; one that shows in a tenth of them does so more often than not. A rare problem needs more than one retest.

## Conditions

Build, environment, site address, locale, viewport, audience with its version, user state and test version. A report does not hold the environment, address, audience version and test version, so the owner enters them once per run, and says whether the build was seen on the site itself. Without that nothing counts as fixed.

A short commit hash is the same build as the long one that starts with it. Words such as `latest` or `unknown` are no build.

## Using it

Open the **QA** tab.

1. Open a run and save the **Conditions of this run**.
2. To compare, do the same for a later run, then choose both under **Compare two runs**. **Save results** adds them to the history.
3. To enter a result yourself, choose the finding and open **Enter a result yourself**. It goes through the same decision and is marked as entered by the owner.
4. **Plan for this finding** shows what a retest would replay and what it would leave out: the shortest failing path first, then findings of the same component, of the same page, and those that block a critical path. Only findings are replayed, not checks that passed before.

On the notes of a finding, *Fixed* shows as passed, *Still failing* and *Regression* as failed, *Not verified* as blocked. The other outcomes remove an earlier *passed*. A result older than a saved run or note does not change the notes.

## Triggers

They need a runner, so none of them does anything yet. The last two are off until the owner turns them on for a project.

| Trigger | How |
|---|---|
| By hand | The owner starts exactly the plan that was shown. |
| On a schedule | Every so many hours the runner reads the build from the site, and a build that was not tested yet is retested. |
| On a new build | `buildNotified({ projectKey, build })`, or **Report this build** in the panel. There is no server and GitHub is not polled. |

The last two retest the findings of the newest saved run that has some and has its conditions recorded.

- A notification may name a project the owner set up, and a build. Any other field refuses it. It cannot set address, repository, checks or limits.
- The address must be exactly the one the owner entered: scheme, host and port. There are no patterns. Manual-only sites are refused.
- The page itself must confirm the build in a `<meta>` tag the owner named. A page that shows another build, or none, gives *Not verified*.
- A run is saved before anything opens. Its key is project, environment, address, checks, test version and build. The same key does not start twice; for the two automatic triggers the same build does not, even if the checks changed. The owner can repeat a run by hand with a new plan.
- One run at a time, up to 50 checks per run and 24 runs in 24 hours; the owner sets lower limits. A run ends after 15 minutes.
- **Stop all retests** ends the run and blocks every trigger until the owner allows them again, also after a restart. It does not depend on the emergency stop of the research loop.
- If the worker stops during a run, the run is closed as *Not verified* and not started again.

## Projects

One row per project, in alphabetical order, from the latest run that can be compared. Every count is shown with its total: tested, blocked, not run and not supported of the planned items. There are no percentages and no ranking. A trend is shown only against an earlier run with the same plan and conditions. **Open report** opens the report on this device.

## Comment on the issue

If the finding is [linked to an issue](QA-GITHUB-ISSUES.md), **Search GitHub** also offers the last retest result as a comment, whether the issue is open or closed. All guards of issue posts apply: exact preview, approval for one use, everything read again, hold when the answer is lost. The text says "fixed" only for that outcome. It leaves out site address, environment and audience. An issue is never closed, reopened or edited.

A result is not offered when something newer is known about the finding.

## Storage

`browser-intelligence-agent-qa-retests` v1 (IndexedDB): `projects`, `conditions`, `runs`, `history` and `state` (stop switch, last looks). History entries are added and never changed, and saved QA runs are never written. History stays when a report is deleted; it then says that the report is gone. There is no button to delete history yet.

## Open

- The adapter to the journey runner, and with it every real retest.
- Project profiles (#344), customer profiles (#339) and run recovery (#345) are not used yet. The owner enters address, audience and versions here.
- A project has one environment and one address.

## Measured

`npm run bench:qa-retests`: 50 findings, 10 saved runs, 20 rounds, Node v22.23.5, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container), fake-indexeddb, a synthetic runner that answers at once. Not measured in a browser. There is no earlier version to compare with. A real retest will take as long as the site does.

| Step | p50 | p95 |
|---|---|---|
| Plan | 23.4 ms | 41.0 ms |
| Run 50 checks, without the browser work | 74.1 ms | 115.1 ms |
| Compare two runs | 26.8 ms | 45.0 ms |
| Project overview, first time | 176.9 ms | 305.9 ms |
| Project overview, again | 0.6 ms | 2.3 ms |
