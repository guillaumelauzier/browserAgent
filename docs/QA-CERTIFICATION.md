# QA certification on five synthetic sites

Status: NOT CERTIFIED. The numbers proposed in #371 are now reached **on these five synthetic sites**, with a mock of the GitHub API. This is not live certification and does not predict results on real sites: 4 of the 8 problems were found only after the extension was changed because of a miss here ([Independence](#independence)). The owner's trial on five real projects and the human ratings are open.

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

- One example of each kind of problem, and all of them are known by now. A new measure of what is missed needs new sites with problems that the developers have not seen. Widths 320, 768 and 1024, dark mode and other browsers were not run.
- The sites are small, answer at once and have no advertising, consent dialogs or real sign-in.
- The harness needs the site map (#348) and the journeys of the QA page (#349, #357).
- Not run: real sites, the real GitHub, the owner's five projects, human ratings.
