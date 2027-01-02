# QA retests

Status: partly implemented (#357). Comparing two saved runs, entering a result, history, project overview and the retest comment work. **A retest can be started for four checks of the [runtime checks](QA-RUNTIME-CHECKS.md) and for findings of a saved [user journey](QA-JOURNEYS.md#running-one)**; every other finding is listed as not replayable with the reason. Tested in the real extension on synthetic local pages. Nothing is live-certified and nothing was posted to the real GitHub.

A retest checks on a new build whether a [finding](QA-FINDINGS.md) of a saved [run](QA-REPORTS.md) still fails.

A saved-run comparison counts observations carrying the selected run ID and a timestamp inside that run. Reopening an already saved comparison does not count its earlier passes again. A retest keeps separate conditions for the viewport, locale, user state, audience and saved journey. The shortest reproduction comes from the newest recorded failing build for that condition.

A misdated failure for the same condition can make a result unverified. It does not hide a failure seen in the run itself. A finding whose failures do not fit the earlier run stays in the comparison as not verified, and is not listed as new. Only the exact saved journey step with the same version and definition can supply comparison evidence. Later retests cannot change what was known at the time of an earlier comparison.

```text
owner starts a plan ──────┐
new build sent or seen ───┴▶ claim, saved first ─▶ runner ─┐
two saved runs ────────────────────────────────────────────┼▶ decide ─▶ history ─▶ note on the finding
result entered by the owner ───────────────────────────────┘                   └▶ comment, after approval
```

| File in `src/qa/retest/` | Contents |
|---|---|
| `runner.ts` | The port to a test runner |
| `replays.ts` | Gives each check to one of the next two |
| `runtimeReplay.ts` | The replay for findings of the runtime checks |
| `journeyReplay.ts` | The replay for findings of saved journeys |
| `pageGate.ts` | What both ask before they use a page: project scope, address, status, sign-in page, build |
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

A short commit hash is the same build as the long one that starts with it. Words such as `latest`, `unknown` or `not stated` are no build.

### Own reports

The checks of the run panel read the build, and the language of the browser, from the page: the build from the `<meta>` tag that the retest setup names, on the site of that setup only. The first report of a project has no build, because the setup is made from a saved report: save the setup, then run the check again.

If every page of such a run showed its build, and the test version of the setup is `runtime-1` or the run is of a journey, the conditions of the run are recorded from the setup. What the owner recorded is never replaced.

## Using it

Open the **QA** tab.

1. Open a run and save the **Conditions of this run**.
2. To compare, do the same for a later run, then choose both under **Compare two runs**. **Save results** adds them to the history.
3. To enter a result yourself, choose the finding and open **Enter a result yourself**. It goes through the same decision and is marked as entered by the owner.
4. **Plan for this finding** shows what a retest would replay and what it would leave out: the shortest failing path first, then findings of the same component, of the same page, and those that block a critical path. Only findings are replayed, not checks that passed before.

On the notes of a finding, *Fixed* shows as passed, *Still failing* and *Regression* as failed, *Not verified* as blocked. The other outcomes remove an earlier *passed*. A result older than a saved run or note does not change the notes.

## What can be replayed

The runner repeats the check that made the finding, chosen from what the finding says. It never guesses.

| Finding | Replayed |
|---|---|
| Runtime check: an image, a video, the fonts or the other files of a page do not load | Yes |
| Runtime check of a part that was named by a selector (canvas, component, captions, layout, one image or video) | No, the report does not keep the selector |
| Script errors, lost WebGL context | No, what happened before the check started is not seen, so a pass would prove nothing |
| Saved [user journey](QA-JOURNEYS.md) | Yes, if the project still holds the same version with the same content. A journey that may change data must be `resettable` |
| Content review and all others | No, the report does not keep their definition |
| Any of them on a page kept as a pattern (`/product/:id`) | No, the page is not known |
| A runtime check with a user state other than "sign-in state not checked" | No, the user is not known |

A finding is only reached if it is in a saved run. The quick smoke check and the full UX audit of the [run panel](RUN-PANEL.md) save one, and so does each [user journey](QA-JOURNEYS.md#running-one). Other findings come from an imported report.

A finding that cannot be replayed is never opened and never counts as passed. If one of the conditions in which it failed cannot be replayed, it cannot count as fixed.

### Before a start

- An active [project](PROJECTS.md) must have the site address in one of its environments and allow *navigate* and *observe*. The retest setup and the project must both allow the page; neither widens the other. This is asked again before the page is opened and before each reading.
- **Environment** in the retest setup must be the name, id or kind of that environment, and the audience with its version must be one of the project's customer profiles.
- **Test version** must be `runtime-1` for runtime checks, also in the conditions of the run. A journey is its own test version: its id, version and content.
- The project's limits for pages, actions and minutes apply to one run. A journey counts with every page it opens, for all attempts.
- A journey also needs every action it takes to be allowed in that environment. If it may change data, the plan names it, the owner confirms that at each start, and no schedule or build message can start it.
- Agent tasks, workflows and checks of the [run panel](RUN-PANEL.md) must not be working. They cannot start while a retest runs.

### What a replay does

For each attempt of a runtime check it opens the page in a new tab in front, reads the build, watches the page for 3 seconds and closes the tab. It presses nothing and types nothing.

For each attempt of a journey it opens the start page in a new tab in front and checks it as below before the first step. Then it runs the whole journey with its read-back and teardown, opens the start page once more to read the build again, and closes the tab. Each attempt is a [project run](PROJECTS.md) of its own. It saves no report.

| How the journey ended | Result |
|---|---|
| The goal was reached, and seen again in the read-back if there is one | Passed |
| It failed at the step of the finding | Failed |
| It failed at another step | Not verified. A new run of the journey shows that as a finding of its own |
| A precondition was not met | Not verified |
| A step or the goal could not be decided | Not verified |
| The teardown did not clear the data | Not verified, and no further attempt is made |

The browser asks for approval of each page or action if the settings say so. For both kinds:

| What happened | Result |
|---|---|
| Sign-in page or form, status 401 | Not verified: login wall |
| Status 404 or 410, or another page | Not verified: missing page |
| Another scheme, host or port, also after a redirect | Not verified: wrong address. Nothing is read there |
| Another error status, human verification, page in the background, an image still loading, a video that did not play | Not verified: page not read |
| The project, the policy or a person says no | Not verified: refused |
| Another build, none, two markers, or a build that changed during the check | Not verified: build not confirmed |
| Stopped, tab closed, other work took the browser | Not verified: stopped. The tab is closed at once |

Locale and window size are measured on the page, not set. If they differ from the finding, the result is *Changed baseline* and names it, so give the browser window the size of the finding first. Environment and audience are what the owner declared in the project. Who is signed in is not checked; a journey with a role shows it in its preconditions.

## Triggers

The last two are off until the owner turns them on for a project.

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

- A journey whose start page shows a password field, or whose start address has the run ID in it, cannot be retested.
- A new version of a journey does not retest findings of the old one. Two reports can be compared only for the same version.
- Selectors of named parts in the reports of the run panel.
- The browser's cache is used as it is. A file that is cached under the same name can hide a change. Query strings are not kept in findings, so the page is opened without one.
- Setting the window size and locale of a finding.
- If the extension's worker stops during a run, the run is closed as *Not verified*, but its tab can stay open.
- Customer profiles (#339) are used by id and version only. Run recovery (#345) is not used.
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
