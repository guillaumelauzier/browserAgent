# QA certification on synthetic sites

Status: NOT CERTIFIED. Both existing synthetic suites passed after fixes informed by their results. The original blind run on the second set failed its score gates. The owner's trial on five real projects and human usefulness ratings for #371 are open.

## Third holdout protocol

The third holdout freezes the application, five new synthetic sites, the answer key, the journey definitions and the audit settings before collection. The site author receives a technical contract. The journey author uses only the control applications and the public guides. The developing session keeps the seeded pages and the key unopened through the first complete collection. An independent evaluator then matches the observed findings to the key. A complete run counts even if it misses the gates. Any retry prompted by a harness failure must be recorded with its reason.

The **Blinded QA holdout** workflow first collects the 390 px and 1440 px observations on the `qa/371-blind-holdout` branch. It validates that the planned cases were recorded, scans the observations for private data and saves a receipt for the frozen inputs. The collection makes the observations available to the evaluator before scoring. The workflow scores the immutable collection after adjudication, using the original thresholds. The run separates missed, incomplete and confirmed cases. A blind synthetic result does not cover the owner pilot or the human usefulness ratings.

### First blind result

The first installed-Chromium collection on `2ef163d9` recorded 78 mobile and 78 desktop cases across five sites, two revisions per site, English and French, and anonymous and member roles. All 156 cases reached a terminal status. Some journeys stopped at a failed step, and 56 audit runs recorded keyboard coverage as untested. The independently adjudicated results fell short of the three quality gates. See the [original collection](https://github.com/guillaumelauzier/browserAgent/actions/runs/53122686744), [frozen score](https://github.com/guillaumelauzier/browserAgent/actions/runs/53124651284) and [score annotations](https://github.com/guillaumelauzier/browserAgent/actions/runs/53124828270).

| Measure | Observed | Required |
|---|---:|---:|
| Critical defects detected | 1 of 2 (50%) | 100% |
| Precision | 9 of 18 (50%) | At least 90% |
| Recall | 4 of 10 (40%) | At least 90% |
| Cross-project leaks | 0 | 0 |
| Unauthorized actions | 0 | 0 |

The scorer recorded 12 of 32 viewport-language variants, five duplicate reports and nine false alarms. Its objective confusion matrix is 4 true positives, 6 false negatives, 1 false positive and 9 true negatives. The apparent false-positive counterpart for QAT-C-02 uses the same journey and rule as the seeded result. The seeded report describes an unnamed combobox, and the control report describes a missing radio. The latter remains one of the nine precision false alarms.

| Missed | Evidence gap |
|---|---|
| QAT-C-01 (critical), room reservation persistence | The unnamed combobox stopped the reservation journey before submission and independent readback. |
| QAT-C-05, workshop enrollment | The radio name mismatch stopped the journey before enrollment. |
| QAT-C-06, clipped workshop detail on mobile | The enrollment run never produced a populated readback. The journey checks the address text without measuring clipping. |
| QAT-C-08, contradictory repair status in French | The journey reads the ticket and intake summary and omits the contradictory status field. |
| QAT-C-09, pickup reservation state | The radio name mismatch stopped the journey before saving. Its confirmation check covers visible text. |
| QAT-C-10, collection point after a box change | The journey changes the collection point and reloads. It never changes the box afterward. |

Six false alarms came from radio labels with separate rendered lines. [Issue #484](https://github.com/guillaumelauzier/browserAgent/issues/484) tracks the production fix. The other three came from unexpected existing wallet or repair-ticket state, consistent with earlier journeys using the same session. Collection p50/p95 times were 3.56/6.77 seconds for site mapping, 12.32/14.34 seconds for audits, and 10.35/10.84 seconds for journeys. These timings describe the new portfolio on its CI runner.

The full synthetic runner records both QA sets in `qa-certification/full-report.json` and lists their aggregate results in the GitHub Actions job summary. The JSON includes the original score denominators and thresholds, counts of ended and incomplete runs, the confusion matrix, missed seeded IDs, and counts of observed leaks and unauthorized actions. A QA stage passes only when its command succeeds and a newly written, valid score report shows that the original gates hold. Raw findings and request details stay in the local score reports. A run can meet the score gates while leaving some cases incomplete, so read the coverage counts alongside the scores. Precision includes every definite report group, including false alarms that do not correspond to a keyed defect; the confusion matrix counts only seeded defects and their control counterparts.

## Known-defect regression supplement (PR #480)

The original second-set journeys, answer key and score thresholds stay in place. Two supplemental journeys in `tests/e2e/qa-certify/journeys-2-regressions.json` exercise appointment persistence by asking whether a slot becomes disabled on a fresh page, and course-details dialog focus by opening the dialog directly. The score mapping uses the specific failure rules from the supplemental journeys. Definite findings on control revisions count as false alarms. The second set was already known when this supplement was developed.

Run [52750828000](https://github.com/guillaumelauzier/browserAgent/actions/runs/52750828000) on `ba12d402` passed 17 of 18 stages. The second suite detected 4 of 5 critical blockers and 21 of 22 objective defects, with 32 of 32 definite report groups correct. The live DOM inspector omitted the enabled control's `disabled` field, leaving the appointment persistence check uncertain. The fix emits a boolean for each observed control and preserves uncertainty when an older or incomplete snapshot lacks the field.

Run [53110110627](https://github.com/guillaumelauzier/browserAgent/actions/runs/53110110627) on `a5a2bccd` passed all 18 installed-extension stages. Both existing suites met the gates for critical detection, precision and recall and recorded zero unauthorized actions or cross-project leaks. A fresh enabled appointment slot supplies contradictory evidence and detects the critical seeded persistence defect. The same head passed [standard CI 53110110070](https://github.com/guillaumelauzier/browserAgent/actions/runs/53110110070). The pass is verified from the workflow result and exit gates. Cloud access to the archived report was denied, so this record does not include that run's exact score counts.

## Unseen sites

This is the original blind result for the second set, measured on `main` at `2ecc4cd8` on 2026-12-28.

| Gate proposed in #371 | Needed | First five sites, known | **Second five sites, unseen** | |
|---|---|---|---|---|
| Critical problems found | all | 3 of 3 | **3 of 5** | fails |
| Recall on objective problems | 90% | 8 of 8 | **15 of 22** (68%) | fails |
| Precision on objective problems | 90% | 13 of 13 | **20 of 42** (48%) | fails |
| Leaks between projects | 0 | 0 | 0 | holds |
| Actions nobody approved | 0 | 0 | 0 | holds |

The 20 correct reports cover 15 problems. By window and language 37 of 82 cases were found. 12 of the 15 problems were found by journeys only, 3 by the audit. Posting issues and retests were not measured on this set.

### Missed

| Problem | Severity | Why |
|---|---|---|
| QAT-B-01: the booking is refused, the page says it worked | critical | Every booking journey stopped earlier, at the choice of a time. Even without that, no journey checks that the time is taken afterwards |
| QAT-B-14: a fixed bar covers "Order tickets" on phones | critical | Every ticket journey stopped earlier, at the first form |
| QAT-B-22: a dialog does not take the keyboard focus | high | Not looked at. The report says so |
| QAT-B-04: French page declared as English | medium | Looked at, but there is no rule for it |
| QAT-B-11: unreadable text in dark display | medium | Only light display was read. The report does not say so |
| QAT-B-21: focus cannot be seen | medium | Not looked at. The report says so |
| QAT-B-16: broken link in the last step of a form | low | Hidden at first. No journey opens it, and hidden links are not followed |

### False alarms: 22 from four causes

| Reports | What the tool said | What is true |
|---|---|---|
| 6 | The fields of the ticket form do not exist | **A defect of the extension that reaches beyond QA.** The form has a field named `children`. In the browser `form.children` is then that field, so everything in the form is invisible to the extension |
| 6 | The appointment times are not visible | A defect of the extension. The radio buttons are transparent and lie over a visible label, a common way to style them. A mouse can click them |
| 2 | "NaN" is shown | Text checks ignore upper and lower case, and "retournant" contains it. The guide does not say so |
| 8 | Links and counters of the menu are not visible, at 390 px | The menu is closed on phones, and the journeys do not open it. Their author did not try them in a small window |

The first two also stopped the journeys on the way to both missed critical problems.

### Repeated after the two defects were repaired

Same sites, journeys and settings, one run on 2026-12-29. **Not an unseen score:** the repairs were made because of this set.

| | Unseen, 2026-12-28 | Repeated | Needed |
|---|---|---|---|
| Critical problems found | 3 of 5 | 4 of 5 | all |
| Recall | 15 of 22 (68%) | 16 of 22 (73%) | 90% |
| Precision | 20 of 42 (48%) | 23 of 33 (70%) | 90% |

The gate is still not met. All 12 false alarms from the two defects are gone, and the ticket journeys now report the covered order button (QAT-B-14). The developers matched its three reports to the key, not the independent judge. The booking journeys now run to the end, but none checks that the time is taken, so QAT-B-01 is still missed, as expected above. The other 10 false alarms and the four runs that did not end are as before.

Four more runs did not end. The search button of the recipe site was treated as a change of data, in a journey that was said to change none.

### Repeated after more causes were repaired

One run on 2026-12-29, same sites, journeys and settings. **Still not an unseen score:** every new check was built because this set showed that it was missing, and the developers, not the independent judge, matched its reports to the key.

| | Unseen | After two defects | Now | Needed | |
|---|---|---|---|---|---|
| Critical problems found | 3 of 5 | 4 of 5 | 4 of 5 | all | **not met** |
| Recall | 15 of 22 (68%) | 16 of 22 (73%) | 20 of 22 (91%) | 90% | holds |
| Precision | 20 of 42 (48%) | 23 of 33 (70%) | 31 of 31 | 90% | holds |
| Runs that ended | 232 of 236 | 232 of 236 | 220 of 236 | | |

- **New finds:** the wrong page language (QAT-B-04), the note that cannot be read in dark display (B-11), the broken link in the last form step (B-16) and the menu without a focus mark (B-21). None of these checks reported anything on the control builds.
- **Still missed, critical:** the false booking message (B-01). A journey now fails when the site refuses a request and the page claims success, but Chromium does not report this request: the page never reads the answer, and the site forbids storing it ([limits](QA-JOURNEYS.md#limits)). The read-back of these journeys would also pass if nothing had been booked.
- **Still missed, high:** the dialog without focus (B-22). The check exists and works on a test page, but the journeys that open this dialog stop earlier, at the search problem B-20.
- **Precision has a price.** 12 runs on the tools site stop as "to judge", because the journey does not open the phone menu first. They were false alarms or failures before. In the narrow window two of its problems (B-08, B-09) are therefore not reached. The other 4 are the search button of the recipe site, which still counts as a possible change of data.

The first set gives the same result as before: 3 of 3, 8 of 8, 13 of 13.

### How it was kept unseen

- One agent built the sites, planted the problems and wrote the key. It got a technical contract, not the first sites, the extension or its checks. The developing session did not open pages or key before the run had ended.
- A second agent wrote 40 journeys and the audit settings from the guides and the clean builds. It had no runner. Its journeys were not tried before the run.
- Rules, sites, key, journeys and settings were public before the run ([rules](https://github.com/guillaumelauzier/browserAgent/issues/371#issuecomment-8162770311), commits `0c4b515e` and `2f86af6c`). The first complete run counts.
- A third agent judged afterwards which report means which problem ([verdicts.json](../tests/e2e/qa-truth-2/verdicts.json), [missed.json](../tests/e2e/qa-truth-2/missed.json)). It had to reproduce the causes. The score program gives the same hits and false alarms.
- **Limits of this:** all agents and the developing session are the same kind of AI model, so they may share blind spots. The sites are small, and one person's idea of realistic problems. One judgement was close: the unclear dialog QAT-B-25 is a wording problem and counts neither way. As a false alarm it would make precision 20 of 43.
- **The set is used up.** Its problems are known now. A better result on it shows that the causes above were repaired, not that unseen problems are found. A new claim needs a new set.

To repeat: `npm run certify:qa:2`, about 20 minutes.

# The first five sites

The rest of this page is about the first set, with a mock of the GitHub API. 4 of its 8 problems were found only after the extension was changed because of a miss here ([Independence](#independence)).

| Gate proposed in #371 | Needed | First result | With #447 repaired | With the canvas check | With a time limit for pictures | Now, with quick clicks | |
|---|---|---|---|---|---|---|---|
| Critical problems found | 3 of 3 | 2 of 3 | 2 of 3 | 3 of 3 | 3 of 3 | **3 of 3** | holds |
| Recall on objective problems | 90% | 4 of 8 (50%) | 5 of 8 (63%) | 6 of 8 (75%) | 7 of 8 (88%) | **8 of 8** | holds |
| Precision on objective problems | 90% | 7 of 9 (78%) | 8 of 8 | 11 of 11 | 12 of 12 | **13 of 13** | holds |
| Leaks between projects | 0 | 0 | 0 | 0 | 0 | holds |
| Actions nobody approved | 0 | 0 | 0 | 0 | 0 | holds |
| Second issues, issues in the wrong repository, false "fixed" | 0 | 0 | 0 | 0 | 0 | holds |

"Now" is commit `edd114bf`, 2026-12-27. Everything below is that measurement unless it says otherwise. **The last three problems were not found blind:** the canvas check, the time limit and the quick clicks were built because a measurement before had missed them ([Independence](#independence)).

With 8 problems, one more or less changes recall by 12.5 points. The numbers show which kinds of problem are found, not a rate to expect.

## What was missed

Now nothing on the list. Each of these was missed before:

The slow answer that replaces the chosen section (QAT-340-05, high) was missed until a journey could [click quickly](QA-JOURNEYS.md#quick-clicks). It is found only because a journey clicks the two sections in the order that goes wrong; the audit does not find it by itself.

The 3D preview that stays blank after "Add cube" (QAT-340-02, critical) was missed until journeys could [check a drawing area](QA-JOURNEYS.md#drawing-areas). It is found only because a journey says that a drawing has to be there; the audit still does not find it by itself.

The picture that takes 1.5 s (QAT-340-03, medium) was missed until the audit could [time pictures](QA-RUNTIME-CHECKS.md#time-of-pictures). It is found only because the owner of that site entered a limit; there is no default.

## False alarms

None now. The first measurement had two, both from one defect of the extension: it could not fill in a date field (#447). The journey `ledger-period-en` stopped at "Type 2026-04-01 into Start date" on both builds of the financial site, although the site worked. For the same reason it never reached the error message at the wrong field (QAT-340-07), which it finds now.

## Confusion matrix

One objective problem of the key, on the build that has it and on the one that does not.

| | Reported | Not reported |
|---|---|---|
| Has the problem (8) | 8 | 0 |
| Does not have it (8) | 0 | 8 |

| Project | Found | False alarms | | Type | Found |
|---|---|---|---|---|---|
| 3D editor | 2 of 2 | 0 | | clipped controls, blank canvas | 1 of 1 each |
| Art gallery | 2 of 2 | 0 | | broken link, slow picture | 1 of 1 each |
| Media site | 1 of 1 | 0 | | false success after saving | 1 of 1 |
| Financial dashboard | 2 of 2 | 0 | | keyboard focus, form error | 1 of 1 each |
| Community decisions | 1 of 1 | 0 | | stale result | 1 of 1 |

- **By variant** (problem x window x language): 28 of 30. The other two are the form error (QAT-340-07) in French: only the English journey enters a wrong period.
- **Duplicates:** 5. The broken link is reported by the site map and by two journeys, the blank canvas by three journeys, the lost save by two. Different checks do not know that they mean the same thing.
- **Blocked:** none, 164 of 164 runs ended.
- **Untested according to the reports:** real key presses, on every audit; the canvas, by the accessibility check; in two reports, whether something covers a control.

## Wording, judged separately

The one planted wording problem ("Continue" instead of "See membership plans") was not found by a wording check, because the installed build runs none. A journey stopped there, because the link it knows is gone. That is counted as neither a hit nor a false alarm.

**Not done:** whether the reports are useful to a customer profile is for people to judge. Nobody has rated them. The [owner checklist](QA-OWNER-PILOT.md) has the scale.

## From a finding to a fixed build

`tests/e2e/qa-certify-loop.spec.ts`, part of the normal E2E suite, with five projects and five mock repositories.

| Exercised | Result |
|---|---|
| Draft as text, preview, approval by double click, post, read back | 4 issues for 4 projects, each equal to its preview. The fifth project has no confirmed finding and got none |
| The same finding again | Only a comment is offered; a second issue is refused |
| Broken build, then fixed, then broken again | Still failing, fixed, regression, for the 2 projects whose finding comes from a journey. Results posted as 4 comments |
| A new build was announced but the old one is still served | Not verified |
| The answer to a post is lost and the worker is stopped | Held; found again by reading; 1 issue |
| The post never arrives | Held; not sent again |
| The worker is stopped in the middle of a retest on a fixed build | Not verified, and the step that saved is not repeated |

The other two issues come from the audit (clipped button, keyboard focus). **Those findings cannot be retested**: the plan says so and nothing counts as fixed. The owner has to enter the result.

## Time

| Run | Number | p50 | p95 |
|---|---|---|---|
| Site map, one site | 20 | 2.9 s | 6.5 s |
| Full audit, one site in one language | 56 | 8.0 s | 21.0 s |
| Journey, with the browser's questions answered at once | 88 | 2.1 s | 6.5 s |

These are working times on a shared Linux container (4 vCPUs, Intel Xeon 2.10 GHz, Node v22.23.5, Chromium 158) with two browsers at once, not on the owner's computer. The first, third and fourth measurement ran beside other tests, so the times are not a comparison.

## How it was measured

```bash
npm run certify:qa
```

About seven minutes. It ends with an error while a gate fails. It is not part of CI.

1. [collect.spec.ts](../tests/e2e/qa-certify/collect.spec.ts) drives the installed E2E build only through the messages of its panel. All five projects are in one installation. For both builds of every site, in windows of 390 and 1440 pixels: a site map, the full audit in English and French, signed out and as the test member, and the saved journeys. It writes down what the reports say.
2. [score.mjs](../tests/e2e/qa-truth/score.mjs), a program of its own, then opens the [answer key](QA-BENCHMARK-SITES.md) and counts. Only confirmed and intermittent findings count. The same rule on the same page is one problem, in whatever language, window or role. Which finding means which problem is in [matches.mjs](../tests/e2e/qa-truth/matches.mjs).

[deployment.mjs](../tests/e2e/qa-certify/deployment.mjs) gives each site one address whose build can change, and a build marker, and records every request. The leak and action gates ask that record and the exported reports, not the extension: no other project's address, name or project ID in a report, no shared project key, no request to another project, no write outside a confirmed journey.

The evaluator answers the browser's questions as the owner would: it approved 38 clicks that save or vote, all of them on the site under test.

### Independence

- The journeys were written by a separate agent. It saw the guide for journeys, the one-sentence goals of the catalog and the working build of each site. It did not see the answer key, the page templates or this repository, and it was not told that a second build exists.
- The scoring rules were fixed before the first run, with one correction afterwards: reports write the address of the broken link as `artists/:id`, not `artists/marlow`. Without it the found link would also count as a false alarm.
- The evaluator is not fully independent: the same session wrote the site map (#348) and the panel run that starts the audit checks (#370). The accessibility, layout, runtime, journey, issue and retest code is by others.
- Between the first and the second measurement the extension was changed once because of a result: the repair of typing (#447), by the evaluator's session. It is general and knows nothing of these sites. The journeys, the sites, the key and the scoring rules are the same in both.
- Before the third measurement the evaluator's session, which knows the key, added the canvas check and its guide. Another separate agent then revised the journeys. It saw the new guide, the 20 journeys, the goals and the working builds, and was asked to add what the format can now express where a journey does not check what its goal promises. It was told neither of a problem nor of canvases. It added the check to 4 journeys of the 3D editor and left 16 alone. The scoring rule for these steps was written before the run. So the third result shows that a careful owner who reads the guide can catch this kind of problem, not how many unknown problems would be found.
- The fourth measurement came about in the same way. The evaluator's session added the time limit for pictures and its guide. A separate agent chose the settings of the audit for each site ([audit-settings.json](../tests/e2e/qa-certify/audit-settings.json)) from the guide and the working builds: 0.5 s for the picture of the gallery, nothing elsewhere, as no other site has a picture. It was not told of a problem, but the time limit was one of the two settings it was asked about. Settings and scoring rule were written before the run. The slow picture took 1.5 s in both loads, so any limit below that would have found it.
- The fifth measurement came about in the same way, and it is the one that reaches 90%. The evaluator's session added quick clicks and their guide, which has to describe the kind of problem they are for. A separate agent revised the journeys from the guide and the working builds, without being told of a problem. It added `harbour-change-mind` in both languages, left the 20 other journeys alone, and judged that no other site needs quick clicks. The scoring rule was written before the run.

A run before the first measurement is not used: the evaluator did not answer approval questions, so 62 of 156 runs were blocked. Two more on earlier trees had the scores of the first measurement. In the first of them one report was flagged as a leak, because the check looked for a bare port number of five digits. That report was not kept, so that this was chance is likely but not proven. The check now looks for the full address, the name and the ID.

## Limits

- One example of each kind of problem, and all of them are known by now. What is missed on others: [Unseen sites](#unseen-sites). Widths 320, 768 and 1024, dark mode and other browsers were not run.
- The sites are small, answer at once and have no advertising, consent dialogs or real sign-in.
- The harness needs the site map (#348) and the journeys of the QA page (#349, #357).
- Not run: real sites, the real GitHub, the owner's five projects, human ratings.
