# QA certification on five synthetic sites

Status: NOT CERTIFIED. **The proposed gate is not met** (#371). The harness is implemented and was run; this is what it found. Synthetic pages on this computer and a mock of the GitHub API only. It says nothing about real sites, and it is not live certification.

| Gate proposed in #371 | Needed | First result | Now, with #447 repaired | |
|---|---|---|---|---|
| Critical problems found | 3 of 3 | 2 of 3 | **2 of 3** | fails |
| Recall on objective problems | 90% | 4 of 8 (50%) | **5 of 8** (63%) | fails |
| Precision on objective problems | 90% | 7 of 9 (78%) | **8 of 8** | holds |
| Leaks between projects | 0 | 0 | 0 | holds |
| Actions nobody approved | 0 | 0 | 0 | holds |
| Second issues, issues in the wrong repository, false "fixed" | 0 | 0 | 0 | holds |

"Now" is `main` at `3ee2f680`, 2026-12-26. Everything below is that measurement unless it says otherwise.

With 8 problems, one more or less changes recall by 12.5 points. The numbers show which kinds of problem are found, not a rate to expect.

## What was missed

| Problem | Severity | Why |
|---|---|---|
| QAT-340-02: the 3D preview stays blank after "Add cube" | critical | No run looks at a canvas after an action. The audit presses nothing, and a journey reads text only. The report lists the canvas as not covered by the accessibility check, but does not say that the drawing was not checked. |
| QAT-340-03: the picture takes 1.5 s | medium | The full audit has no time limit for pictures. Limits exist as a module (`src/qa/runtime/budgets.ts`), and no run uses them. |
| QAT-340-05: a slow answer replaces the chosen section | high | It needs two clicks within 300 ms. A journey waits for the result of each step. |

## False alarms

None now. The first measurement had two, both from one defect of the extension: it could not fill in a date field (#447). The journey `ledger-period-en` stopped at "Type 2026-04-01 into Start date" on both builds of the financial site, although the site worked. For the same reason it never reached the error message at the wrong field (QAT-340-07), which it finds now.

## Confusion matrix

One objective problem of the key, on the build that has it and on the one that does not.

| | Reported | Not reported |
|---|---|---|
| Has the problem (8) | 5 | 3 |
| Does not have it (8) | 0 | 8 |

| Project | Found | False alarms | | Type | Found |
|---|---|---|---|---|---|
| 3D editor | 1 of 2 | 0 | | clipped controls | 1 of 1 |
| Art gallery | 1 of 2 | 0 | | broken link | 1 of 1 |
| Media site | 0 of 1 | 0 | | false success after saving | 1 of 1 |
| Financial dashboard | 2 of 2 | 0 | | keyboard focus, form error | 1 of 1 each |
| Community decisions | 1 of 1 | 0 | | canvas, slow picture, stale result | 0 of 1 each |

- **By variant** (problem x window x language): 16 of 30.
- **Duplicates:** 3. The broken link is reported by the site map and by two journeys, the lost save by two journeys. Different checks do not know that they mean the same thing.
- **Blocked:** none, 156 of 156 runs ended.
- **Untested according to the reports:** real key presses, on every audit; the content of the canvas; in two reports, whether something covers a control.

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
| Site map, one site | 20 | 3.0 s | 6.6 s |
| Full audit, one site in one language | 56 | 8.0 s | 16.8 s |
| Journey, with the browser's questions answered at once | 80 | 2.2 s | 6.7 s |

These are working times on a shared Linux container (4 vCPUs, Intel Xeon 2.10 GHz, Node v22.23.5, Chromium 158) with two browsers at once, not on the owner's computer. The first measurement ran beside other tests, so its times are not a comparison.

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
- Between the two measurements the extension was changed once because of a result: the repair of typing (#447), by the evaluator's session. It is general and knows nothing of these sites. The journeys, the sites, the key and the scoring rules are the same in both.

A run before the first measurement is not used: the evaluator did not answer approval questions, so 62 of 156 runs were blocked. Two more on earlier trees had the scores of the first measurement. In the first of them one report was flagged as a leak, because the check looked for a bare port number of five digits. That report was not kept, so that this was chance is likely but not proven. The check now looks for the full address, the name and the ID.

## Limits

- One example of each kind of problem. Widths 320, 768 and 1024, dark mode and other browsers were not run.
- The sites are small, answer at once and have no advertising, consent dialogs or real sign-in.
- The harness needs the site map (#348) and the journeys of the QA page (#349, #357).
- Not run: real sites, the real GitHub, the owner's five projects, human ratings.
