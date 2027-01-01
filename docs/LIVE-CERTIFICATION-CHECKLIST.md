# Multi-project research: owner live certification checklist

Status: **NOT EXECUTED.** This is an owner-run checklist. Nothing in it runs without your explicit go-ahead for each stage. It extends Part 2 of the [owner guide](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot):

- the guide's stages A, B and C stay as they are;
- this checklist adds the multi-project stages, at the target of 1 ChatGPT coordinator, 4 Perplexity and 4 Gemini per project, run at 1, 3 and 5 projects;
- it adds fault drills;
- it ends with a trace from each requirement to the fixture evidence and to the live step that confirms it.

Work through the stages in order, and stop at the first FAIL. Complete the supervised stages before attempting the overnight stage.

## Before you start

### Ground rules

These apply at every stage:

- **Use test material only:** test conversations, a test Drive folder and a test register worksheet per project, on your own accounts.
- **Keep it local:** conversation links, Drive links, project names and configuration never leave this browser. Record counts and labels ("Perplexity 3") only, as in the guide's [evidence rules](RESEARCH-OWNER-GUIDE.md#what-evidence-to-capture).
- **Never get around access controls:** the extension never solves, scripts or bypasses a CAPTCHA or a sign-in, and you must not ask it to. If a check appears, complete it yourself in the tab, then resume.
- **Respect provider limits:** never provoke a usage limit or a human-verification check to test the extension. Record one only if it happens naturally.
- **Do not count a rerun:** a stage that fails is reported as a failure. Never rerun it until it passes and report only the pass.

### Known blockers on main, to respect while testing

- **Emergency stop** (#265, fixed by #271, fixture-tested; not yet live-certified): Emergency stop now pre-empts a prompt that is being typed and no longer waits for busy projects one after another. Check it live before relying on it, and still prefer **Pause** between waves and a small budget.
- **Human verification for generic agent tasks** (#157, QA-RB-01): research loops hold on a CAPTCHA and type nothing into it (fixture-certified). Generic agent tasks are not part of this checklist.

### Preconditions

- [ ] You authorize the stage you are about to run, its budget (waves and prompts per provider) and the use of your accounts.
- [ ] A dedicated Chrome profile, signed in to ChatGPT, Perplexity, Gemini and a **test** Google account.
- [ ] A build of one candidate SHA (`npm ci && npm run build`), loaded unpacked. Record the SHA from Settings, and use the same SHA for the whole run.
- [ ] Tab preferences set as in guide section 4: all six on.
- [ ] A local evidence folder outside the repository.

## Stage T: tabs only, nothing is sent (1, then 3, then 5 projects)

Opening tabs only navigates: no prompt, lease or start. You still choose which of your test conversations are opened.

| Step | Do | Pass when |
|---|---|---|
| T1 | One project, 1 + 4 + 4: save the pool linked to its loop. | 9 tabs open **in the background**: the tab you are on stays active. One Chrome group carries the project's name. No duplicate tab. Nothing is typed. |
| T2 | Save the same pool again, twice quickly. | No new tab, no second group. |
| T3 | Add 1 Perplexity researcher. Save. | Exactly 1 new tab, in the same group. |
| T4 | Two more projects (3 in total, 27 tabs). Save each pool; two of the saves are quick in succession. | 3 groups, one per project, each named after its project. Every tab is in its own project's group. Your own tabs and groups are untouched. |
| T5 | Two more projects (5 in total, 45 tabs). | 5 groups, 45 session tabs, no duplicates. Any batch above 12 new tabs shows a preview and waits for **Open N tabs**. |
| T6 | Quit Chrome and reopen the profile. Close 3 tabs of one project before quitting. | After about 5 s, the restored tabs are adopted and the 3 missing tabs reopen, with no duplicates and one group per project. If more than 12 tabs are missing in total, the dashboard asks you first. |
| T7 | Drag a session tab out of its group, then save its pool. | It goes back to its project's group. No second group appears. |
| T8 | With auto-restore enabled, save a separate 1 + 8 + 8 test pool. Reload the extension and revisit the dashboard. | The 17-tab batch requires approval when more than 12 tabs must open. Each restored tab is associated with its verified conversation. There are zero prompt submissions. |

Record per step: tabs opened, reused and restored; groups per project; whether the active tab changed.

## Stages A, B and C: one project (guide Part 2)

Run the guide's stage A (1 + 1 + 1), stage B (1 + 4 + 4) and, if you authorize it, stage C (delivery holds) exactly as written. They cover, for one project:

- exact-conversation checks;
- verbatim prompts;
- Drive and register gating;
- three waves;
- a restart and a coordinator rollover mid-wave.

## Stage D: three projects at once (27 tabs, 24 researchers)

Only after stage B passes. Each project needs its own test conversations and Drive folder, and its own register worksheet unless you mark one worksheet as shared in every project that uses it (guide section 7). Check that each coordinator starts its evidence IDs with its own project ID, as the briefing asks; the same evidence ID in two projects holds the later one.

| Step | Do | Pass when |
|---|---|---|
| D1 | Start one wave in each project, one after another. | Each researcher conversation receives exactly one prompt, whose text matches the coordinator's assignment for that researcher, Markdown included. No conversation receives another project's text. |
| D2 | Watch the first minutes. | Every project gets its first researcher prompt within roughly the same scheduling round. At most 8 Perplexity and 8 Gemini conversations are working at once, across all projects; the rest queue. |
| D3 | Let the waves finish. | Each project's "Next" goes out once, and only after its own documents are verified in its own folder and its register rows exist. |
| D4 | **Pause** one project mid-wave, quit Chrome and reopen, then **Resume** it. | No prompt is sent twice. The other two projects keep going while it is paused. Any uncertain send is shown to you and not retyped. |

## Stage E: five projects at once (45 tabs, 40 researchers)

Only after stage D passes. Expect queueing: the default is 3 active projects at once (the others show "Queued — waiting for a free project slot"), and each provider allows 20 starts per hour.

| Step | Do | Pass when |
|---|---|---|
| E1 | Start one wave in each of the 5 projects. | Three run and two queue. A queued project starts as a slot frees, and none is skipped. |
| E2 | Let all five finish. | 40 prompts, one per researcher, and 5 "Next" messages, each after its own gate. Any work held by the hourly budget waits and is not lost. |

## Stage F: fault drills (during stage D or E)

Run only what happens naturally or what you can do yourself without breaking a provider's terms.

| Step | Situation | Pass when |
|---|---|---|
| F1 | A CAPTCHA, sign-in page or usage limit appears in one project's conversation. | That project holds and tells you why. Nothing is typed into that page. The other projects continue; for a researcher's CAPTCHA, so do the other researchers of the same project. After you complete the check yourself, the prompt goes out once: after **Resume**, or by itself for a CAPTCHA when **Continue by itself** is on. |
| F2 | You navigate one researcher tab to another conversation before its prompt is sent. | The project holds with "not the configured conversation". Nothing is typed into the other conversation. |
| F3 | You save a research document into the wrong Drive folder yourself. | A "File outside the authorized folder" hold, with the exact move instruction. "Next" waits. After you move the file and press **Recheck Drive**, it reconciles. |
| F4 | A coordinator rollover in one project while the others are mid-wave (guide section 10). | Only that project's coordinator changes; its researchers and their tabs are unchanged. The other projects are unaffected. Receipts go to the new coordinator once. |
| F5 | Quit Chrome during a wave in 3 projects. | Missing tabs are restored and no prompt is sent twice. "Next" waits for each gate. |

## Stage G: 1 + 8 + 8 and overnight continuity

Run this stage only after stages A, B, D and T pass on the same candidate SHA. Create a dedicated test Drive root, a test register worksheet and separate conversation links for each project. If you use per-researcher folders, create them under their test project root and run **Verify Drive** with the intended Google account. Keep Chrome running in an awake profile for the unattended interval. Use harmless, distinct test assignments, an explicit wave budget and the configured provider budgets.

| Step | Do | Pass when |
|---|---|---|
| G1 | Approve a three-wave launch with 1 coordinator, 8 Perplexity and 8 Gemini. Start a separate approved 1 + 4 + 4 project while the large pool runs. | The dashboard shows each project’s own status and assignments. All authorized prompts are delivered verbatim once. Work that reaches a provider budget waits for the configured window. |
| G2 | Withhold one required document and have a provider report it as delivered. Add the actual document to the intended folder and verify it independently with the register after observing the hold. | No `Next` is sent while either check is missing. Once both checks pass, the loop sends one `Next` for that completed wave. |
| G3 | Before approving another wave, try **Verify Drive** with a test account that lacks access, and move a test submission folder outside its project. Restore the authorized account and folder afterward. | Verification explains the account or destination problem. No researcher prompt is dispatched against the changed destination. Work can resume after the owner rechecks it. |
| G4 | During a wave, pause one project, capture a replacement coordinator and cancel the rollover before sending a handoff. Reload the extension, then resume the project. | The original generation and unfinished assignments are retained. The other project keeps running. Each wave is reconciled before a fresh `Next`. |
| G5 | Optional separate test with explicit restricted recovery consent. Use a single test submission folder and an eligible inline-only assignment. Recheck a held or ambiguous write from Drive after reload. | Recovery uses the opted-in folder and verifies the exact file and content. Ambiguous writes require reconciliation and produce no second upload. |
| G6 | After supervised checks pass, authorize an overnight run with a bounded wave count and record its start time. Review both projects after the unattended interval. | All completed waves have verified documents and register rows in their own test destinations. Outstanding work shows a concrete hold or queued reason. There are zero duplicate or unauthorized sends, writes or cross-project deliveries. |

Record the candidate SHA, times, per-project counts, sanitized reason codes and stage outcomes. Retain raw prompts, URLs, file IDs, content, OAuth details and project names locally. This stage is **NOT EXECUTED** until the owner runs it on the candidate build.

## Requirement trace

Fixture evidence is synthetic: fake pages, tabs, Drive and register. Live is this checklist.

| # | Requirement | Fixture evidence (file) | Live step |
|---|---|---|---|
| 1 | Tab-group creation race (#196) | `qa/tab-groups-196.qa.test.ts`; PR #273 (orphaned untitled group, dashboard refresh) | T2, T4, T7 |
| 2 | One intended group per project | `multi-project-tabs-scale.test.ts` (PR #274); `session-tabs-groups.spec.ts` | T4, T5, T6 |
| 3 | No duplicate tabs on repeated saves or concurrent setup | `multi-project-tabs-scale.test.ts`; `session-tabs-prefs.spec.ts` | T2, T4 |
| 4 | Restore missing tabs after a restart | `multi-project-tabs-scale.test.ts`; `research-certification.test.ts` d1 | T6, F5 |
| 5 | Stable project, researcher and conversation identities | `research-certification.test.ts` e1; `registry` tests | B5, F4 |
| 6 | Exact target conversation checked before any prompt | `research-loop-attention.test.ts`; `multi-project-waves-scale.test.ts` (swapped conversation) | F2 |
| 7 | Background tabs, no switch of your active tab | `multi-project-tabs-scale.test.ts`; `session-tabs-prefs.spec.ts` | T1, T5 |
| 8 | Fair scheduling across projects | `multi-project-scheduling.test.ts`; `multi-project-waves-scale.test.ts` | D2, E1 |
| 9 | A blocked project does not stall the others | `multi-project-waves-scale.test.ts` (3 held, 2 finish) | F1, F2, F3 |
| 10 | Rate limits, permissions and human verification respected | `multi-project-scheduling.test.ts` (account cooldowns); attention tests | F1, E2 |
| 11 | Coordinator prompts, Markdown and assignment mapping kept exactly | `multi-project-waves-scale.test.ts` (Markdown verbatim per agent) | D1 |
| 12 | No duplicate submission after pause, restart or retry | `qa/research-stress.qa.test.ts`; `multi-project-waves-scale.test.ts` (pause and restart) | D4, F5, B4 |
| 13 | Delivery verified in Drive, not from model claims | `orchestration-certification.test.ts` f1; `research-loop-unified-gate.test.ts` | C, F3 |
| 14 | Next wave only after the verified completion criteria | `research-loop-pool.test.ts` (register gate); scale waves | A7, D3 |
| 15 | Multi-project tests on synthetic providers and Drive | `multi-project-*-scale.test.ts`; `qa/research-stress.qa.test.ts` | n/a |
| 16 | This checklist | — | all |

## Reporting

Follow the guide's [Reporting results](RESEARCH-OWNER-GUIDE.md#reporting-results):

- fill in a local copy of the [results template](LIVE-CERTIFICATION-RESULTS-TEMPLATE.md);
- post one sanitized comment on #42, with the candidate SHA and one line per step (PASS, FAIL, BLOCKED or NOT RUN);
- keep the raw evidence local.

Multi-project live certification requires stages T, D and E at one candidate SHA after A and B. Use stage G for the larger pool and overnight certification.
