# Research orchestration: release readiness

Date: 2027-01-02. Base: `main` at `6b46ba84`, plus the pull requests marked "in review".

**Verdict: NOT CERTIFIED. Not ready for unattended use. Ready for a supervised owner pilot once the pull requests in review are merged.**

Nothing in this document was run against real ChatGPT, Perplexity, Gemini or Google accounts. "Simulated" means fake pages, a fake Drive and a fake register in automated tests, or mock sites in a real Chromium. A simulated pass shows that the rules work. It does not show that the real sites still look and behave like the fixtures.

## Target configuration

One ChatGPT coordinator, four Perplexity and four Gemini researchers in each project: nine tabs.

| Check | 1 project, 9 tabs | 3 projects, 27 tabs | 5 projects, 45 tabs |
|---|---|---|---|
| Tabs open once, in one group per project, in the background | Simulated: pass | Simulated: pass | Simulated: pass |
| Three consecutive waves with injected faults (in review, [#542](https://github.com/guillaumelauzier/browserAgent/pull/542)) | Simulated: pass | Simulated: pass | Simulated: pass |
| Misattributed results | 0 | 0 | 0 |
| Duplicate submissions | 0 | 0 | 0 |
| "Next" sent before the documents and register rows exist | 0 | 0 | 0 |
| Live run | Not executed | Not executed | Not executed |

The injected faults are failed Google reads, closed tabs, worker restarts, slow answers and documents that appear late. With the default of three active projects, projects four and five wait for a free place. Five projects use the full default budget of 20 starts per provider and hour in one wave, so later waves wait for the next hour.

## Capabilities

**Live** is "not executed" for every row. Tests are in `tests/`.

| Capability | State | Simulated evidence |
|---|---|---|
| Coordinator reply detection | On main | `integration/research-loop-coordinator-reply.test.ts` |
| Streaming responses and completion | On main | `unit/loop-chat-page.test.ts`, `unit/loop-chat-settle.test.ts` |
| Assignment parsing | On main | `unit/loop-protocol.test.ts`, `unit/loop-exact-extract.test.ts` |
| Researcher identity | On main | `integration/research-loop-conversation-ownership.test.ts` |
| Configurable pools | On main: 1, 4 and 10 per provider | `integration/research-loop-pool-scale.test.ts` |
| Background tabs | On main | `integration/multi-project-tabs-scale.test.ts`, `e2e/session-tabs-prefs.spec.ts` |
| Project isolation | On main | `unit/loop-isolation.test.ts`, `integration/research-loop-pool-scale.test.ts` |
| Duplicate prevention | On main | `integration/research-loop-dispatch.test.ts` |
| Verification that a prompt was submitted | On main. An unclear send is never repeated | `integration/research-loop-dispatch.test.ts`, `unit/loop-chat-page.test.ts` |
| Conversation rollover | On main, by hand or after one approval | `integration/research-loop-rollover.test.ts`, `integration/research-loop-rollover-auto.test.ts` |
| Provider adapters | On main | `unit/orchestration-adapter-hardening.test.ts` |
| Rate limits | On main: the conversation waits, others continue | `integration/multi-project-scheduling.test.ts` |
| Sign-in and CAPTCHA | On main: always handed to the owner, never bypassed | `integration/research-loop-attention.test.ts` |
| Provider timeout | On main: the owner decides, nothing is resent | `integration/research-loop.test.ts` |
| Stalled researcher | In review: a warning after 15 minutes without new text | `integration/research-loop-stalled-researcher.test.ts` |
| Partial waves | On main | `integration/orchestration-certification.test.ts` |
| Document discovery, ownership and access | On main | `unit/orchestration-delivery-receipt.test.ts`, `integration/research-loop-delivery-m03.test.ts` |
| Document content | On main | `unit/orchestration-delivery-receipt.test.ts` |
| Waiting through a Google interruption | In review, [#542](https://github.com/guillaumelauzier/browserAgent/pull/542) | `integration/research-loop-read-outage.test.ts` |
| Master register | On main | `unit/orchestration-register-gate.test.ts` |
| Persistent state and restart | On main | `integration/research-loop-mv3-durability.test.ts` |
| Scheduling of 1, 3 and 5 projects | On main | `integration/multi-project-waves-scale.test.ts` |
| Coordinator hand-off | On main. Open points added in review, [#544](https://github.com/guillaumelauzier/browserAgent/pull/544) | `unit/research-evidence-wiring.test.ts` |
| Result consolidation and provenance | On main for the report. Evidence check in review, [#544](https://github.com/guillaumelauzier/browserAgent/pull/544) | `unit/research-report.test.tsx` |
| Source checks by the owner | On main | `unit/research-sources.test.ts` |
| Duplicate sources, possible contradictions, evidence score, gaps, follow-up questions | In review: reports [#544](https://github.com/guillaumelauzier/browserAgent/pull/544), ChatGPT loop [#545](https://github.com/guillaumelauzier/browserAgent/pull/545) | `unit/evidence-review.test.ts`, `integration/research-loop-wave-review.test.ts` |

Limits to know before relying on the evidence check: it compares English wording with fixed rules, it was tested on hand-written examples only, and it cannot tell which of two passages is right. Follow-up questions are suggestions. In the ChatGPT loop they are never sent by the extension.

## Blockers

| # | Blocker | Who | Closes when |
|---|---|---|---|
| 1 | No live run exists for any provider or for Google | Owner | [Owner guide, stages A and B](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot), then the [multi-project checklist](LIVE-CERTIFICATION-CHECKLIST.md) at 1, 3 and 5 projects, pass on one build |
| 2 | Page selectors were only tested on fixtures. A layout change can stop reading or sending | Owner, then code | The pilot passes on the current pages. [#32](https://github.com/guillaumelauzier/browserAgent/issues/32), [#33](https://github.com/guillaumelauzier/browserAgent/issues/33), [#34](https://github.com/guillaumelauzier/browserAgent/issues/34) |
| 3 | Automatic start of eight researchers and the Google reconnection were reported as failing on a real installation. Fixes are on main and not confirmed there | Owner | [#435](https://github.com/guillaumelauzier/browserAgent/issues/435) and [#374](https://github.com/guillaumelauzier/browserAgent/issues/374) are confirmed on the current build |
| 4 | Accounts, terms of use and a prompt budget for the pilot are not approved | Owner | The owner approves each stage before it starts |
| 5 | Pull requests in review | Owner | They are reviewed and merged, and CI passes on `main` |

Unattended operation stays blocked until the supervised multi-project run has succeeded.

## Order of the pilot

1. Merge the pull requests in review and record the build's commit.
2. Tabs only, nothing sent: 1, 3, then 5 projects.
3. One project with one researcher of each provider, one wave.
4. One project at the target size, three waves.
5. Three projects, then five, three waves each, supervised.

Stop at the first failure and record it. Record live results in the [results template](LIVE-CERTIFICATION-RESULTS-TEMPLATE.md), never here as simulated evidence.
