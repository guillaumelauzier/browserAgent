# Independent QA: release-blocker register

Status: NOT CERTIFIED. This is an independent fixture and E2E verification. It is not live certification: no real provider, Drive or challenge service was used.

- **Session:** `session_01ViUghhRNnKH8gktpaQqC53`, independent QA role. Claims are on #42, #196 and #157.
- **Base:** main `e665826`.
- **Branch:** `claude/dreamy-darwin-f9ga06`.
- **Scope:** tests and this document only. No production module under `src/` or `extension/` was changed. Each defect below is reported to the session that owns the code.

## Register

The owner decides severity and release scope. *Blocker* means the defect breaks an acceptance criterion or a safety contract that is written in the repository.

| ID | Area | Severity (proposed) | Summary | Pinned by | Owner of the code |
|---|---|---|---|---|---|
| QA-RB-01 | #157 human verification | **Blocker** (owner decision 2026-12-20: #157 is in release scope) | PR #175 shows as merged, but it merged only the WIP detector commit `f9f0040`. The integration commit `3700e7c` was pushed after the merge and is not on main. As a result, on main: the detector is used nowhere; generic agent tasks never pause, focus the tab or resume; and the agent **can click and type inside a challenge widget**. | `challenge-157.qa.test.ts` (detector unused), `dynamic-dom.qa.test.ts` (2 widget cases) | Session 01 (branch `claude/157-human-verification-1797712127`) |
| QA-RB-02 | Emergency stop | **Blocker** (owner decision 2026-12-20; tracked in #265) | If the owner presses Emergency stop while a prompt is being typed, the prompt is still **submitted after the stop**. The stop waits for the in-flight step, and that step completes the submit. The engine's own contract is "Nothing new is sent". | `research-stress.qa.test.ts`, QA-BUG-STOP-1 | Research loop engine (`ResearchLoopEngine.stop` / `emergencyStopAll`), unclaimed, see #265 |
| QA-RB-03 | Emergency stop | Major (owner decision 2026-12-20: fix together with QA-RB-02 in #265) | `emergencyStopAll` stops projects one at a time, each behind that project's lock. A step that is waiting on a slow page delays the stop of **every later project**. In production each wait is bounded by the content timeouts (insert 20 s, submit 15 s, inspect 10 s, load 45 s), but the waits add up. | `research-stress.qa.test.ts`, QA-BUG-STOP-2 | Research loop engine |
| QA-BUG-157-FP1..3 | #157 detector | **Blocker**, part of QA-RB-01 (owner decision 2026-12-20; the detector is wired by #250) | False positives that would pause tasks on ordinary pages: (1) any address ending in `/captcha`, such as an article; (2) any title starting "Security check", "Are you a robot" and similar; (3) any title starting "Just a moment" or "Un momento", such as a song or an article. The title and address alone make the page *blocking*. They are also present in `3700e7c`. | `challenge-157.qa.test.ts` | Session 01 |
| QA-BUG-196-A | #196 tab groups | Minor, **fixed** (session `session_016tbn4Qt1HkDbZyxcz9ZECp`: reconciliation adopts an untitled group holding only the project's mapped tabs; the pinned case now passes) | The worker stops after `chrome.tabs.group` but before the group id is stored. The new group is untitled. After a restart, reconciliation does not recognise it (title mismatch) and treats it as the owner's own group, so a second project group is created. | `tab-groups-196.qa.test.ts` | Session 02 (`sessionTabs.ts`) |
| QA-BUG-196-B | #196 tab groups | Minor, **fixed** (same change as QA-BUG-196-A) | The same root cause, reached without a crash: Chrome refuses the title update once ("Tabs cannot be edited right now"), and then the browser restarts. This is plausible from Chrome's documented refusal, but it was not reproduced in real Chrome. | `tab-groups-196.qa.test.ts` | Session 02 |
| QA-BUG-196-C | #196 dashboard refresh | Minor, **fixed** (session `session_016tbn4Qt1HkDbZyxcz9ZECp`) | The second #196 flake (`session-tabs-prefs.spec.ts:218`, CI run 50626055896). A pool save answers before its session tabs open (`orchestrationRoutes` runs the open in the background), and nothing told an open dashboard when the open finished. So a dashboard that loaded first never showed the held-back batch's notice. Reproduced with a 4 s delay before the open: the test fails with the CI error; with the fix it passes. Each linked loop is now announced again (`loop` event) once its open finishes, and one loop's failure no longer skips the others. | `pool-save-tabs.test.ts` | Session 02 area (`poolSaveTabs.ts`, `extension/background/index.ts`) |
| QA-BUG-196-D | #196 tab groups | Minor, **fixed** (session `session_016tbn4Qt1HkDbZyxcz9ZECp`; synthetic fixtures, not reproduced in real Chrome) | When Chrome refuses every attempt to add tabs to a project's group (3 tries over about 0.75 s), or refuses to create it, the tabs stayed ungrouped until the next save or open. They were never put in a second group. The refused tabs are now remembered locally and retried on the one-minute alarm (`SessionTabService.retryGrouping`), also after a worker restart. A tab the owner grouped or took out, and a group the owner closed, are left alone. | `tab-groups-196.qa.test.ts`, `multi-project-tabs-scale.test.ts` | Session 02 (`sessionTabs.ts`) |
| QA-OBS-01 | Scheduler | Observation | With the default budget of 20 starts per provider per hour, 16 projects × (2 + 2) researchers need more than one window. Queued work waits correctly and nothing is lost. During the wait, however, projects show `running/researching` with no `blockedReason` (this was seen through `engine.view`, not checked in the UI). | `research-stress.qa.test.ts` (asserts that the window rolls over) | Research loop / ops view |
| QA-ENV-01 | Test environment | Info | `@playwright/test` 1.66 expects Chromium build 1259. The container had build 1243, and every E2E test failed at launch. Aliasing the build directory, outside the repository, fixed it. CI is unaffected. | n/a | n/a |

Each pinned defect is an `it.fails` test with its ID in a comment. The suite stays green, and the test flips to a failure when the defect is fixed, which is the signal to remove `.fails`. No assertion was weakened.

**Status update (Session 01, PR #250, not yet merged):** QA-RB-01 and QA-BUG-157-FP1..3 are addressed on the #250 branch. Its pinned tests flipped, and `.fails` was removed from them without changing any assertion. The detector now counts a challenge title, or a `/captcha` or `/sorry/index` address, only with a visible widget or on a short page. A Cloudflare challenge address always counts. These rows stay open until #250 is on main and the owner's live tests confirm the change; this is not live certification.

## Verification results by task

### #196 duplicate Chrome tab group (fix merged through #209, commit `45d1b85`)

- **Reproduced on the pre-fix code** (`45d1b85^` = `3adb1c6`): 8 of 10 QA cases fail. Examples: a single transient "Tabs cannot be edited right now" on join produces 2 groups for 1 project; 16 projects opened concurrently with refusals produce 48 groups instead of 16.
- **Main:** the original mechanism is fixed. The same 8 cases pass: 1, 4, 8 and 16 projects; 16 concurrent opens for one project; the owner closing the group; a browser restart with new tab and group ids. The 2 residual paths are QA-BUG-196-A and QA-BUG-196-B.
- **E2E under load:** `session-tabs-prefs.spec.ts:137` and `session-tabs-groups.spec.ts` were run with `--repeat-each 10` while all 4 cores were saturated: **30 / 30 passed**.
- **Verdict:** the fix is verified for the reported symptom. The owner may close #196 and track QA-BUG-196-A and QA-BUG-196-B separately.

### Stress: 1, 4, 8, 16 simulated projects (#42)

All of these use the existing pool harness: one engine, a shared browser world, stores and scheduler, and 2 Perplexity + 2 Gemini researchers per project. The oracles read the fake pages, not the engine's own bookkeeping. They check: one submitted prompt per researcher per wave; one "Next" per coordinator; one live lease per conversation, and only for its own project; no project ID crossing projects; every gate open; and leases and scheduler drained at the end.

| Projects | Researchers | Result | Peak live leases | Window rollovers | Wall time (fixture) |
|---|---|---|---|---|---|
| 1 | 4 | pass | 4 | 0 | 54 ms |
| 4 | 16 | pass | 8 | 0 | 92 ms |
| 8 | 32 | pass | 8 | 0 | 347 ms |
| 16 | 64 | pass | 8 | 6 | 10.2 s |

The wall times are fixture timings, not performance certification.

### Browser and service-worker restarts mid-wave

| Scenario | Result |
|---|---|
| 4 projects, worker restart mid-wave with replies outstanding | pass: nothing sent twice, every wave finishes |
| 16 projects, the same | pass |
| 8 projects, worker restart every 3 ticks for the whole wave | pass: no duplicate prompt or "Next" |
| Uncertain submit, then a worker restart | pass: held as uncertain, never re-typed; the other project finishes |
| Browser restart (new tab and group ids), 4 projects, then restore | pass: one group per project |
| Existing coverage, re-run: `research-certification.test.ts` scenario d, `session-tabs-prefs.spec.ts:303`, `session-tabs-groups.spec.ts:138` | pass |

### Stale element references and dynamic DOM

The existing coverage passes and is not repeated here: `tests/unit/snapshot-lifecycle.test.ts` (25 cases), `stale-ref-recovery-144.test.ts`, `snapshot-lifecycle.spec.ts` and `stale-ref-rebuild.spec.ts`. The new adversarial cases, through the real `PageController`, also pass:

- a table re-sort that moves the row node;
- a control re-rendered into a dialog with the same name (refused);
- an input re-mounted in another form (refused, nothing typed);
- a node removed right before the click (refused, no click).

### Emergency stop during active research

- **Pass:** 8 projects mid-wave. Every loop stops; nothing more is submitted over 100 ticks and a worker restart; leases and scheduler slots are released.
- **Defects:** QA-RB-02 (a prompt submitted after the stop) and QA-RB-03 (the stop is serialised behind in-flight steps).
- **Fix status (#265, branch `claude/practical-allen-q46brw`, session `session_01Dzfwa3YhBcEXMvzFefMWHS`): fix proposed, awaiting independent QA re-verification and owner review.** Not live-certified.
  - The stop intent is recorded before the project's step lock is taken. A checkpoint precedes every external side effect of a step: typing, Send, a provider-confirmation answer, and the manual and automatic rollover handoffs. The checkpoint before Send also reads the stored project, so a stop stored by another worker, or before a restart, is honoured.
  - Browser operations of a stopped project that are already in flight stop being awaited. A typing in flight ends as `cancelled` (nothing sent). A Send in flight ends as `uncertain`: it is reconciled on the page and never resent blindly. A completed Send stays `submitted`.
  - `emergencyStopAll` records every intent first and then stores the stops concurrently. A project still busy after `stopAckMs` (2 s by default) is reported as `stopping`: it sends nothing more and finishes its stop when its step ends. A restart finishes it from `stopRequestedAt`.
  - On the fix branch, QA-BUG-STOP-1 and QA-BUG-STOP-2 pass with their `.fails` markers removed. New regressions are in `tests/integration/research-loop-emergency-stop.test.ts`, `tests/unit/research-loop-stop-signals.test.ts` and `research-loop-rollover-auto.test.ts` (automatic handoff).

### Duplicate submission prevention

- **Pass:** Start pressed twice at once, with doubled ticks: each prompt is sent once.
- **Pass:** "Next" requested at once from two engine instances: sent once.
- **Pass:** an uncertain submit across a restart: never re-typed.
- **Pass:** the existing dispatch and rollover uncertain-send suites, re-run.

### CAPTCHA detection, owner handoff and resume (#157)

No challenge was solved, scripted or bypassed. Every fixture is inert markup, and no challenge script is loaded.

- **Detector on main:** **pass.**
  - It detects reCAPTCHA v2 anchor and bframe, enterprise, the widget, hCaptcha frame and widget, Turnstile widget and frame, the Cloudflare interstitial and a generic interstitial.
  - It reports hidden, v3 and invisible markers as non-blocking.
  - Its evidence is rule names only.
  - It rejects look-alike frame hosts.
  - The defects are QA-BUG-157-FP1, FP2 and FP3.
- **Integration (handoff, focus, resume, persistence, interaction refusal):** **not on main**, see QA-RB-01. Evaluated separately at `3700e7c` in an isolated worktree:
  - the branch's own suites pass (52 tests, including the integration test);
  - its E2E `human-verification.spec.ts` passes;
  - the widget-interaction cases here are refused on that branch.

  It does **not** apply cleanly to main: there are conflicts in 7 files, including `extension/manifest.json`, which needs owner approval, and the shared types `messages.ts`, `settings.ts` and `agent/types.ts`.
- **Research sessions:** blocked-session handling through `sessionAttention` and the adapters is covered by the existing `research-loop-attention.test.ts`, which passes.

## Full suites at main `e665826` plus the QA tests

| Command | Result |
|---|---|
| `npm ci` | ok |
| `npm run typecheck` | pass |
| `npm test` (baseline, before the QA tests) | 290 files, 4,214 passed |
| `npm test` (with the QA tests) | 294 files, 4,253 passed, 10 expected fail (the pinned defects above), 0 failed |
| `xvfb-run -a npm run test:e2e` | **113 passed, 1 skipped, 0 failed** (7.6 min) |
| `npm run build` | pass |
| `npm run check:gates` / `scan:private` | exit 0 / exit 0 (the release dry-run lists the 3 standing owner-only publication blockers) |

Not executed: live certification of any provider, Drive, register or challenge service (owner-only), and real-Chrome reproduction of QA-BUG-196-B.

## Reproducing each defect

Every step uses synthetic fixtures in this repository:

```bash
npx vitest run tests/integration/qa/
```

1. **QA-RB-01:** `npx vitest run tests/integration/qa/dynamic-dom.qa.test.ts -t "challenge widget"`. Remove `.fails` and the checkbox inside `<div class="cf-turnstile">` is clicked (`clicks` is `['widget']`). `grep -rln "dom/challenge" src` prints nothing.
2. **QA-RB-02:**
   1. In `research-stress.qa.test.ts`, the case "a prompt being typed when the owner presses emergency stop" holds the page's first `insert`.
   2. While it is held, it calls `emergencyStopAll()` and then releases the page.
   3. Observed: one `submit` after the stop request, and the status is `stopped`.
3. **QA-RB-03:** the case "a step stuck on a hung page". With project 0's page held, `emergencyStopAll()` does not return within 2 s, and projects 1 to 3 are not yet stopped.

   For QA-RB-02 and QA-RB-03, the fix branch for #265 turns both cases into ordinary passing tests: `npx vitest run tests/integration/qa/research-stress.qa.test.ts -t "emergency"`.
4. **QA-BUG-157-FP1..3:** `detectChallenge` on a 3,000+ character article returns `{ kind: 'interstitial', evidence: ['challenge_url'], blocking: true }` at `https://example.test/blog/captcha`. It returns `['challenge_title']` for the titles "Security check: ten tips for small teams" and "Just a moment of silence – lyrics".
5. **QA-BUG-196-A:**
   1. `ChromeGroupsModel` with `store.set` failing once on the first write that carries a group id.
   2. `open` the coordinator; it creates group 700, untitled.
   3. A new `SessionTabService` runs `open({ kind: 'project' })`.
   4. Observed: 2 live groups; the coordinator tab stays in the untitled group.
6. **QA-BUG-196-B:** the same, with `refuseUpdates = 1` in place of the failed write, followed by `tabs.restart()`, `chrome.restart(map)`, `restore()` and `open`.
7. **Pre-fix #196 reproduction:**
   1. `git worktree add <dir> 45d1b85^`.
   2. Copy `tests/integration/qa/` into it.
   3. Run `npx vitest run tests/integration/qa/tab-groups-196.qa.test.ts`. Result: 8 failed.

## Recommended next actions

- **Owner decisions (2026-12-20):** #157 is in the release scope, so QA-RB-01 is a release blocker, and so are the detector false positives FP1..3. QA-RB-02 is a blocker. QA-RB-03 is Major and is fixed with QA-RB-02 (#265). Session 01's #250 re-lands the integration: on its head `a7e2d06` the three QA-RB-01 interaction checks pass and FP1..3 still fail. Session 01 rebases `3700e7c` onto main and coordinates the manifest and shared-type changes per [OWNERSHIP](OWNERSHIP.md#shared-schema-coordination). The only manifest change in `3700e7c` adds `notifications` to `optional_permissions`, requested at runtime only when the owner turns desktop alerts on; it still needs the owner's explicit approval and a [security](SECURITY.md) update. The detector false positives should be fixed before or with the wiring.
- **Research loop owner (#265, awaiting a claimant):** make the emergency stop pre-empt in-flight steps. For example, set a stop flag outside the project lock and check it in the dispatch step between insert and submit, and stop projects concurrently.
- **Session 02:** QA-BUG-196-A and QA-BUG-196-B are fixed by adopting an untitled live group that holds only the project's mapped tabs during reconciliation (the first option recommended here).
