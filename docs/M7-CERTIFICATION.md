# Expanded research orchestration certification (#42)

Status: NOT CERTIFIED. Fixture certification: **FIXTURE-CERTIFIED** at `b693a75` (every scenario in the matrix below passes on fixtures and mock pages). Live certification: **NOT EXECUTED**.

This document separates two levels of evidence:

1. **Deterministic fixture certification (FIXTURE-CERTIFIED):** executed with `npm test` and, for the browser rows, `npm run test:e2e`. Fake chat pages, fake tabs, mock chat sites, a fake Drive and a fake register; synthetic URLs and IDs only. A fixture pass is not live certification.
2. **Authorized real-service certification (NOT EXECUTED):** the owner-run pilot in [the owner guide](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot). It requires explicit owner approval, test-only conversations, folder and register, and a recorded candidate SHA.

## Certification matrix

Results were observed at commit `b693a7543b82c0c0f5d554c29749b287466b74ca` (branch `claude/upbeat-bardeen-5cis0w-cert`, base main `723d072`): `npm test` 186 files, 2,863 tests passed. The e2e rows are from `xvfb-run -a npm run test:e2e` at the same commit: 80 passed, 1 skipped, 0 failed. "Live" is NOT EXECUTED for every row.

The combined end-to-end scenarios are in [`tests/integration/research-certification.test.ts`](../tests/integration/research-certification.test.ts). It drives, in one test each:

- the pool save route (`orchSave`) and the pool-save tab hook of the background worker;
- `SessionTabService` with the owner's six preferences on, and the dashboard's `loopTabsStatus` start gate;
- `ResearchLoopEngine` with a linked pool, the shared scheduler and leases, Drive receipts, the register gate and the manual rollover.

Rows marked "existing" point at tests that already proved a part; they are not repeated.

| Scenario | Test file — test | Level | Result at `b693a75` | Live |
|---|---|---|---|---|
| **a. 1 coordinator + 4 Perplexity + 4 Gemini** | | | | |
| a1. Save → 9 background tabs in one named group, an open tab reused, no Drive tab, nothing typed → start gate open, nothing starts by itself → owner click → full wave (8 prompts, 8 content-checked receipts, IDs-only receipts message, register gate open) → no Next by itself → "Next" exactly once (a second request refused) | `tests/integration/research-certification.test.ts` — “save opens 9 background tabs in one named group …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| a2. Three consecutive waves, 8 distinct researchers per wave, Next blocked by the barrier until delivery (existing) | `tests/integration/orchestration-certification.test.ts` — “4 Perplexity + 4 Gemini researchers, three waves …” | integration (orchestration modules) | FIXTURE-CERTIFIED | NOT EXECUTED |
| a3. Register not updated: phase `reconciling`, Next refused, owner fix + resume re-checks (existing) | `tests/integration/research-loop-pool.test.ts` — “keeps "Next" blocked until the master register records the wave” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| a4. In the real extension: saving a linked pool opens every researcher; two projects get two named groups; 1 + 4 + 4 opens directly; above 12 waits (existing) | `tests/e2e/session-tabs-prefs.spec.ts` — “saving a linked researcher pool opens every researcher …” | e2e (mock pages) | FIXTURE-CERTIFIED | NOT EXECUTED |
| a5. In the real extension: Start authorized research appears only once every gate passes and starts only on the owner's click (unlinked loop) (existing) | `tests/e2e/session-tabs-prefs.spec.ts` — “Start authorized research appears only once every gate passes …” | e2e (mock pages) | FIXTURE-CERTIFIED | NOT EXECUTED |
| **b. Expanded pools** | | | | |
| b1. 1 + 8 + 8: a save above 12 tabs waits with a notice (no URLs); confirmed open of 17; full wave, 16 prompts once each, 16-agent roster frozen, gate open | `tests/integration/research-certification.test.ts` — “1 + 8 + 8: a save above 12 tabs waits for the owner …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| b2. 10 + 10 registry: 21 tabs planned, confirmation required | `tests/integration/research-certification.test.ts` — “a 10 + 10 registry plans 21 session tabs …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| b3. 1, 4 and 10 per provider through the engine; a researcher added mid-wave is not in the frozen wave (existing) | `tests/integration/research-loop-pool-scale.test.ts` — “… each researcher dispatched once, roster frozen, gate opens on valid receipts” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| b4. 10 + 10: one required researcher without a document keeps Next blocked (existing) | `tests/integration/research-loop-pool-scale.test.ts` — “10 + 10: one required researcher without a document keeps "Next" blocked” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| b5. Expansion to 10 + 10 and a removal during wave 1 (existing) | `tests/integration/orchestration-certification.test.ts` — “expansion beyond four between waves never mutates the running wave roster” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| **c. Two projects at once** | | | | |
| c1. Two 1 + 4 + 4 projects, interleaved waves under one engine: one live lease per conversation at every step, every lease bound to its own project, prompts and receipts never cross projects, both gates open (shared register with `project_id`) | `tests/integration/research-certification.test.ts` — “interleaved waves under one engine …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| c2. Another project's acquire of a leased conversation is refused | `tests/integration/research-certification.test.ts` — “a live lease held by another project refuses the conversation” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| c3. Fairness, per-provider and per-account caps, one conversation in two projects refused (config, scheduler, lease), cooldowns across projects (existing) | `tests/integration/multi-project-scheduling.test.ts` (all tests) | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| c4. Another project's register rows or documents never open this project's gate (existing) | `tests/integration/research-loop-pool-scale.test.ts` — “cross-project isolation through the engine (#28)” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| **d. Restart mid-wave** | | | | |
| d1. Browser and service-worker restart mid-wave with two prompts not yet typed: Chrome restores 7 of 9 tabs, restore reopens 2 and adopts 7 (no duplicates), `recover()`, no premature Next, every researcher gets exactly one prompt; a second restart between waves sends nothing and opens nothing | `tests/integration/research-certification.test.ts` — “a browser and service-worker restart mid-wave …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| d2. An uncertain research prompt holds the wave and is not resent; a restarted worker finishes the wave without sending anything twice (existing) | `tests/integration/research-loop-unified-gate.test.ts` — “uncertain: a research prompt that may have been sent …”, “no blind resend after restart: a restarted worker finishes the wave …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| d3. Durable queue and leases across a restart (existing) | `tests/integration/orchestration-certification.test.ts` — “restart mid-wave: durable queue and leases prevent duplicate dispatch” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| d4. Relaunch of the same Chromium profile: missing tabs restored without duplicates; a batch above 12 waits (existing) | `tests/e2e/session-tabs-prefs.spec.ts` — “after a browser restart, missing session tabs are restored …” | e2e (mock pages) | FIXTURE-CERTIFIED | NOT EXECUTED |
| d5. 1/8/32/64 projects recovered over fake-indexeddb, nothing resent (existing) | `tests/perf/sw-recovery.perf.test.ts` (`npm run bench:recovery`, catalog PRF-004) | perf | not re-run here | NOT EXECUTED |
| **e. Coordinator replacement mid-wave** | | | | |
| e1. Manual rollover with four assignments outstanding: wrong-provider link refused; generation 2 active, generation 1 archived (exactly one active); researcher IDs and links unchanged; the same assignment IDs, none re-dispatched; receipts only to the new coordinator; researcher tabs are the same tabs, the coordinator session follows generation 2, the old tab is not closed; the next "Next" once, to the new coordinator | `tests/integration/research-certification.test.ts` — “manual rollover: researcher sessions, tabs and outstanding assignments are kept …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| e2. A restart after every rollover transition leaves one active coordinator, no premature dispatch and no resend (existing) | `tests/integration/research-loop-rollover.test.ts` — “restart after "%s" …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| e3. A researcher prompt already leased but not typed waits for the rollover, then is typed once (existing) | `tests/integration/research-loop-rollover.test.ts` — “a researcher prompt already leased but not yet typed …” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| e4. In the real extension: owner rollover, generation 2 active, nothing typed (existing) | `tests/e2e/coordinator-rollover.spec.ts` — “owner rollover: start, paste link, confirm …” | e2e (mock pages) | FIXTURE-CERTIFIED | NOT EXECUTED |
| e5. Automatic rollover after one approval | `tests/integration/research-loop-rollover-auto.test.ts` | integration | FIXTURE-CERTIFIED (merged in #167; re-run on this branch after merging main: 37/37 with the certification suite) | NOT EXECUTED |
| **Delivery and register negative controls** | | | | |
| f1. False Drive claims, wrong folder, stale files; missing, duplicate or conflicting register rows; access denied (existing) | `tests/integration/orchestration-certification.test.ts` — “advancement requires independent delivery and register evidence (#42)” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |
| f2. Behavioural oracles on a linked pool: missing, uncertain, stale, wrong folder, duplicate, moved, legacy header, wrong wave, cross-project (existing) | `tests/integration/research-loop-unified-gate.test.ts` — “behavioural oracles on a linked researcher pool” | integration | FIXTURE-CERTIFIED | NOT EXECUTED |

**E2E run:** `xvfb-run -a npm run test:e2e` at `b693a75`: 80 passed, 1 skipped (the opt-in tab benchmark), 0 failed. `npm run check:gates`: exit 0; `npm run scan:private`: no findings.

### Not covered by fixtures

- A linked researcher-pool wave in the real extension is now covered: see [Pool waves in the real extension](#pool-waves-in-the-real-extension). That includes a manual rollover, a browser restart and two projects at once. An automatic rollover during a pool wave, and more than two projects, are still certified with fake pages only.
- The setup wizard (#169) is covered by its own unit, component and e2e tests (`tests/e2e/setup-wizard.spec.ts`, mock pages), not by this matrix. Automatic rollover (#167) is covered by row e5 on fakes and mock pages only.
- Live provider markup, live Drive and Sheets, real Chrome restarts of an installed extension: owner pilot only.

## Pool waves in the real extension

FIXTURE only. Live: NOT EXECUTED. Base: main `48f1ccf`. Tests: [`tests/e2e/research-pool-wave.spec.ts`](../tests/e2e/research-pool-wave.spec.ts).

Chromium runs the built extension with its real tabs, content scripts, service worker, IndexedDB, and Drive and Sheets clients. The chat pages, Drive and the register are local mocks. The oracles read the mock servers' logs, not the extension's records.

| Scenario | Oracle |
|---|---|
| 1 + 4 + 4, two waves, then completion | Only the nine configured conversations are used. Each researcher gets one prompt per wave, for its own assignment. The coordinator gets setup, then "Next" and receipts per wave, then the last "Next", each with a fresh nonce. Each receipts message names the wave's eight real documents and carries no conversation address. Each following "Next" comes after the wave's register rows. |
| The coordinator claims to have updated the register but has not (1 + 1 + 1) | The gate stays closed and "Next" is not sent, also after the owner resumes. Once the rows exist and the owner resumes, the wave completes. No researcher is asked twice. |
| Manual coordinator rollover mid-wave (1 + 2 + 2, two waves) | The four documents arrive during the rollover and are verified. The old coordinator gets nothing after its first "Next". The handoff lists the four open assignments. After generation 2 is active and the owner resumes, the receipts and every later "Next" go to the new coordinator only. Each researcher gets one prompt per wave. |
| Browser restart mid-wave (1 + 3 + 3, one conversation per provider at a time) | At the restart, two researchers have delivered, two are working and two have nothing typed. The same profile is relaunched. Nothing is typed while the two are working. Then each researcher has exactly one prompt, the wave completes, and each conversation has one tab. |
| Two projects at once (1 + 2 + 2 each, two waves, same wave and assignment IDs) | Project B finishes while project A's researchers still work, and A's gate stays closed. Then A finishes. No message carries the other project's IDs or folder. Receipts and register rows name only the project's own documents. |
| Two projects on one register worksheet with a `project_id` column | Both are held before a second "Next". Once the owner marks the worksheet as shared in both pools and resumes, both finish, and every row carries its own project's ID. |
| The same evidence ID in two projects | The first project finishes. The later deliveries are held for the owner, and its coordinator gets no receipts. |

**Negative controls.** Each change below makes the named scenario fail:

- register gate always open: the register that was only claimed to be updated;
- rollover freeze off: the rollover;
- cross-project duplicate check off: the same evidence ID.

For the restart, setting submitted prompts back to unsent at start-up does **not** make the scenario fail: the engine waits while the page is answering, finds the message in the conversation and does not send it again. With those page checks and the send ledger also off, the scenario fails because the wave never completes. No control has made it fail on a duplicate prompt.

**Found while writing these tests, and fixed.** Both cases held safely, but they would have stopped a live run with several projects:

- Nothing in the extension sets `registerSharing`, so a register worksheet shared by two projects was always refused. The owner can now set it per project, and the receipts message asks for the `project_id` column.
- The briefing showed every coordinator the example evidence ID `EV-001`, while evidence IDs must differ between projects. The example and an instruction now use the project ID as the prefix.

## What the orchestration-module harness drives (`orchestrationHarness.ts`)

The harness drives the real modules, not copies of them:

| Area | Module |
|---|---|
| Project registry, roster snapshots | `src/research/orchestration/registry.ts`, `RegistryStore.ts` (#28) |
| Master prompt versions | `promptLibrary.ts` (#30) |
| Coordinator rollover | `rollover.ts` (#31) |
| Assignment envelope v2 | `assignmentProtocol.ts` (#35) |
| Fair scheduler, fenced leases, durable queue | `scheduler.ts`, `leases.ts` (#36) |
| Delivery receipts with independent Drive checks | `deliveryReceipt.ts` (#37) |
| Register reconciliation gate | `registerGate.ts` (#38) |

The coordinator, the researchers, Drive and Sheets are simulated: `orchestrationHarness.ts` and `tests/orchestrationDriveFakes.ts`. An independent `Oracle` records every dispatch and flags:

- a duplicate dispatch of an assignment;
- concurrent use of one conversation;
- a dispatch to a non-member or to the wrong conversation;
- a required researcher without work in a wave.

## Orchestration-module scenarios (existing, pass at `b693a75`)

| Scenario | Oracle / assertion |
|---|---|
| 4 Perplexity + 4 Gemini, three waves | 24 dispatches, 8 distinct researchers per wave, Next blocked by the barrier until delivery, no violations |
| Expansion to 10 + 10 (and a removal) during wave 1 | Wave 1 keeps its 8-member snapshot; wave 2 has 19 members; the removed ID is never reused |
| Coordinator rollover mid-cycle | Next is frozen during rollover; researcher work continues; generation 2 is active, generation 1 is archived with its URL; researcher IDs and URLs are unchanged; waves continue at W-002 |
| Restart mid-wave | The queue, running items and leases come from durable stores; there are no duplicate dispatches and parallelism limits still apply |
| Stale worker | A live lease refuses a rival; after expiry, a takeover gets a higher fencing token and the old token is refused |
| Two concurrent projects | One project stalled by non-delivery does not stall the other (3 waves); no conversation crosses projects |
| Oracle negative control | Duplicate and concurrent dispatches are detected |
| Delivery and register gate | All published + exact register rows → gate open. False "published" claims, wrong folder and stale files → no receipt, gate closed. Missing, duplicate or conflicting register rows, or access denied → gate closed |

The real `ResearchLoopEngine` with a linked pool (`tests/integration/research-loop-pool.test.ts`, fake chat pages, Drive and register):

| Scenario | Assertion |
|---|---|
| Full wave, then completion | "Next" carries the briefing (IDs, no URLs) and a nonce; one prompt per researcher conversation; content-checked receipts; IDs-only receipts to the coordinator; gate opens; leases and scheduler slots released; no second briefing |
| Register not updated | Phase `reconciling`, "Next" refused; after the owner fixes the register, resume re-checks and the round completes |
| Lease taken over before the send | Nothing is typed into that conversation; it is sent once the conversation is free, with a fresh token |
| Rollover in progress | "Next" is held and nothing reaches the coordinator; after rollback it is sent |
| Reply without the nonce | v2 correction request; nothing dispatched until a valid reply |
| Optional researcher fails | The wave completes; the failure is listed as not delivered and is not recorded in the register |
| Link refusals; stop | Missing pool or register refused; no unlink mid-wave; stop releases leases and scheduler slots |

## Scale certification at the target configuration (1, 3 and 5 projects)

FIXTURE only. Live: NOT EXECUTED. Base: main `1628561`. Session `session_016tbn4Qt1HkDbZyxcz9ZECp`.

Each project is the owner's target configuration: 1 ChatGPT coordinator, 4 Perplexity and 4 Gemini, which is 9 tabs. The tests use production defaults:

- a save opens 9 tabs directly;
- a batch of more than 12 new tabs waits for the owner;
- large opens are staggered 9 tabs at a time;
- at most 8 Perplexity + 8 Gemini conversations run at once across all projects;
- each provider allows 20 starts per hour.

The oracles read the fake browser, pages, Drive and register, not the engine's own records.

### Tabs and groups: `tests/integration/multi-project-tabs-scale.test.ts`

These tests run `SessionTabService` against the stricter Chrome group model, `qa/chromeGroupsModel.ts`.

| Scenario | 1 project (9 tabs) | 3 projects (27) | 5 projects (45) |
|---|---|---|---|
| Concurrent setup: coordinators first; then each project's pool save fires twice at once, a restore races them, and Chrome refuses 2 joins per project | pass | pass | pass |
| Each conversation open in exactly 1 tab; 1 group per project, titled with the project name, holding only its own tabs; every tab opened in the background; no tab activated; the owner's own group untouched | pass | pass | pass |
| The one-minute retry (`retryGrouping`) groups tabs that Chrome refused, with no save and no second group | pass (0 stranded) | pass (8 stranded, then regrouped) | pass (8 stranded, then regrouped) |
| 3 more rounds of concurrent saves open nothing | pass | pass | pass |
| Expansion: project 0 gains 2 Perplexity + 1 Gemini; exactly 3 tabs open, in its group | pass | pass | pass |
| Browser restart with new tab and group ids, losing 3 tabs per project: only those are reopened, the rest adopted. 15 lost tabs (5 projects) is above 12, so the restore waits for the owner and opens after confirmation | pass (3) | pass (9) | pass (15, confirmed) |
| A save after the restart opens nothing | pass | pass | pass |

**99 tabs (11 projects):** one confirmation, 99 opened, 10 stagger pauses, one group per project. Pass.

**Regression guard.** Reintroducing the pre-#209 behaviour, where a refused join creates a new group, fails the 1, 3 and 5-project cases with 2 groups for one project.

### Research waves: `tests/integration/multi-project-waves-scale.test.ts`

These tests use one engine, the shared scheduler, leases, a fake Drive and a register with a `project_id` column.

| Scenario | Result |
|---|---|
| 1, 3 and 5 projects × 8 researchers, one wave each | pass |
| Every researcher gets exactly one prompt, carrying the coordinator's Markdown verbatim (headings, emphasis, lists, links, code fence) for the agent it was assigned to | pass |
| One "Next" per coordinator, no cross-project text, one live lease per conversation, never leased by two projects | pass |
| At most 16 live leases (8 + 8) | pass |
| Every project's first prompt within 2 engine ticks of the first | pass (spread 0) |
| Every gate opens; queues and leases drain | pass |
| 5 projects, three held: a CAPTCHA (held before anything is sent), a swapped conversation (nothing typed into it) and a document outside the project folder (`manual_intervention`: "Move file … then click Recheck Drive"; no second "Next") | pass |
| In that run, the 2 unaffected projects finish while the 3 are held | pass |
| After the owner's fixes (complete the check, reopen the conversation, move the file and press **Recheck Drive**), all 5 finish with no duplicate prompt | pass |
| 3 projects: pause one, restart the worker and resume mid-wave; nothing is sent twice | pass |

**Mutation checks.**

- Disabling all three CAPTCHA checks at once makes the test fail on a prompt typed into the blocked conversation. The three checks are page attention, the session check and the pre-typing check.
- Disabling any single check is caught by the other two (defence in depth).

### Measurements

Fixture wall times on a 4-core Linux container, three runs: min to max. They are not performance certification. Real tab, page and provider latency dominate live runs.

| Configuration | Setup (concurrent saves) | 3 re-saves | Restart restore | Engine ticks per wave | Wave wall time |
|---|---|---|---|---|---|
| 1 project, 9 tabs / 8 researchers | 8 ms | 3–5 ms | 3 ms | 8 | 77–86 ms |
| 3 projects, 27 tabs / 24 researchers | 16 ms | 12 ms | 7 ms | 13 | 99–101 ms |
| 5 projects, 45 tabs / 40 researchers | 30 ms | 22–24 ms | 17–18 ms | 17 | 199–205 ms |
| 11 projects, 99 tabs (confirmed open) | 26–30 ms | – | – | – | – |

### Limitations of this scale run

- The rows above run all 5 projects at once, without project admission. Two more cases in `multi-project-waves-scale.test.ts` run 5 projects with the default 3 slots: at most 3 active and 2 queued, all finish; and three projects waiting for the owner to move a misplaced document give their slots to the two queued ones.
- 5 projects × 4 researchers per provider is exactly the hourly budget of 20 starts. A second wave within the hour queues until the window rolls over: the queue waits and loses nothing (QA-OBS-01).
- Grouping is cosmetic. If Chrome refuses every join attempt (3 tries over about 0.75 s), the tabs stay ungrouped until the one-minute retry or the next open succeeds (QA-BUG-196-D); they are never put in a second group.
- Chrome behaviour is modelled, not observed. The live behaviour is for the owner pilot ([owner guide](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot)).

## Three waves under injected faults (1, 3 and 5 projects)

FIXTURE only. Live: NOT EXECUTED. Tests: [`multi-project-waves-faults.test.ts`](../tests/integration/multi-project-waves-faults.test.ts), [`research-loop-read-outage.test.ts`](../tests/integration/research-loop-read-outage.test.ts), [`loop-read-outage.test.ts`](../tests/unit/loop-read-outage.test.ts).

A seeded schedule disturbs three consecutive waves of 1, 3 and 5 target projects (9, 27 and 45 tabs). The oracles read the fake pages, Drive and register, and keep their own record of who wrote each document.

| Injected | Required and observed |
|---|---|
| 8% of Drive and register reads fail (HTTP 503 or no connection) | No project stops for the owner. Before this change the same faults stopped one project 23 times and three projects 71 times. |
| Tabs closed, also while an answer streams; worker restarts at any step | 0 duplicate submissions: each researcher gets exactly three prompts |
| Answers finish slowly and out of order | 0 misattributed prompts or receipts |
| One document in three appears 10 to 100 s after the researcher reports it | 0 false completions: "Next" goes out only when the project's documents and register rows exist |
| Google down for 3 minutes before dispatch, while documents are checked, or at the register gate (linked pool and exact mode) | The loop waits and finishes without the owner |
| Google down for 30 minutes | The owner is asked once; **Resume** finishes with nothing sent twice |
| Access denied | Stops at once |

**Found and fixed.** A read that failed for more than about 1.5 seconds stopped the whole project until **Resume**. A parent folder that could not be read for a moment made a correctly placed document look misplaced. The unlinked two-agent loop's "Next" gate still stops on the first failed read.

## Live certification runbook (owner-authorized only)

NOT EXECUTED. For more than one project (1, 3 and 5 target projects, tabs-only first, fault drills), use the [multi-project live certification checklist](LIVE-CERTIFICATION-CHECKLIST.md). Record the results in the [results template](LIVE-CERTIFICATION-RESULTS-TEMPLATE.md). The detailed, step-by-step pilot (stages 1 + 1 + 1 and 1 + 4 + 4, stop conditions, sanitized evidence) is in the [owner guide](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot). Summary: before running it, the owner must approve all of the following, and the results must be recorded in issue #42:

- dedicated test conversations (1 coordinator, ≥4 Perplexity, ≥4 Gemini) on the owner's own accounts;
- a test Drive folder and a test register spreadsheet;
- a provider usage budget.

Steps:

1. Record the candidate SHA. Build with `npm ci && npm run build`.
2. Configure the test project in the side panel ("Researcher pools"). Configuration stays in local storage (#44); never paste it into GitHub.
3. Run three waves. Observe each prompt dispatched once, the Drive receipts and the register gate.
4. Trigger a coordinator rollover by owner request mid-cycle. Confirm that pending work is handed over and that the old conversation stays archived locally.
5. Restart the browser mid-wave. Confirm there is no duplicate send; uncertain sends are reconciled by the owner.
6. Record the results as pass/fail per step, with redacted evidence only.

## Known limitations

- The orchestration modules are wired into `ResearchLoopEngine` for loops linked to a researcher pool, and unlinked loops use the same delivery and register gate as an implicit pool of two (see [M7 integration contract](M7-INTEGRATION-CONTRACT.md)). The earlier statement that the live loop ran only the legacy two-agent engine is no longer true.
- The browser adapters (#32–#34) and their deep-research selectors have been checked only against jsdom fixtures and local mock pages.
- The fixture harness uses a constant random source, so nonces repeat inside one harness; nonce freshness is covered separately in `tests/integration/research-loop-protocol-v2.test.ts`.
