# QA findings

Findings keep one fingerprint across devices and builds. A pass in a different audience, locale, viewport or saved journey step cannot make a failure intermittent. The frequency and the occurrence list still show the evidence recorded for the finding.

Status: implemented as pure modules in `src/qa/findings/` (#354). Tested on synthetic observations only; not live-certified. The QA reports ([#355](QA-REPORTS.md)) store and show its snapshots; the [run panel](RUN-PANEL.md) feeds it.

A checker reports what it saw. The model removes private data, groups repeats into findings, and gives each finding a state and a priority with the reason in words.

```text
RawObservation ──redactObservation──▶ RedactedObservation ──buildSnapshot──▶ FindingSnapshot ──serializeSnapshot──▶ JSON
                                              ▲                                                                        │
                                              └──────────────────────── restoreSnapshot (checks again) ◀───────────────┘
```

| File | Contents |
|---|---|
| `contract.ts` | What a checker hands in, and `newProjectKey()` |
| `text.ts` | Text redaction and route templates |
| `redact.ts` | The only way to make a redacted observation or reviewer change; evidence rules; check on stored data |
| `fingerprint.ts` | Stable identity |
| `group.ts` | Grouping, states, snapshot |
| `priority.ts` | Priority and its explanation |
| `snapshot.ts` | Export and restore |

## States

| State | Meaning |
|---|---|
| Confirmed | A definite check failed every time under the conditions where it fails (same build, route, viewport, user state and locale). One failed attempt out of one counts; the finding shows the numbers. |
| Intermittent | It failed and passed under the same conditions. |
| Hypothesis | A rule of thumb or an opinion. It can never be confirmed, whatever the checker claims, and its confidence is at most medium. |
| Untested | The check did not run. |

A check that ran and never failed gives no finding. Its observation stays in the snapshot, so a later failure under the same conditions shows as intermittent.

## Fingerprint

`qaf1_` and 128 bits of a SHA-256 hash over project key, component, rule and failure condition. Counts, dates, times, sizes and identifiers in the condition are ignored. HTTP error codes, step numbers and WCAG criteria are kept. Title, build, route, viewport and time are not part of it.

- The project key is random (`newProjectKey()`), saved with the local project. A project name is refused, so a published fingerprint cannot be matched against guessed names.
- Because the route is not part of it, a checker must name components so that different defects differ: `pricing-table`, not `page`.
- The hash is made after redaction. Two conditions that differ only in private text become one, so word conditions without page data.
- Changing the rules changes every saved fingerprint. The golden-value test fails first; raise the version then.

## Priority

| Points | |
|---|---|
| Severity | critical 4, high 3, medium 2, low 1 |
| Blocks a critical path | +2 |
| Accessibility barrier | +2 |
| Reach | everyone or most +1, some or unknown 0, few −1 |

6 or more is P0, 4 or 5 is P1, 2 or 3 is P2, less is P3. Hypotheses and untested checks are in their own lists and never above P2, even after a reviewer change.

A reviewer change needs a reason and a name. It is stored apart from findings, by fingerprint, so grouping again keeps it. The finding shows the calculated priority next to it.

## Redaction

Removed from every text: emails, phone numbers, credentials and tokens, private service links, hosts, queries, fragments, `user:password@`, local file paths, and form values (whole, and their single words). Web addresses become a route template: `[link /product/:id]`. The shared detectors in `src/shared/privacy/redaction.ts` and `src/security/credentials.ts` do most of this. Text is also cut to a fixed length and stripped of control and bidi characters. It is still untrusted: escape it where it is shown.

It fails closed:

- An observation whose ID, component or rule holds private data is refused. The reason does not repeat it.
- An image is kept only when its private areas are known and a masking step reports that it covered all of them. Only the reference to the masked copy is kept.
- Any other evidence (video, network capture, HTML) is withheld. The finding lists why.
- Only objects made by `redact.ts` in this session can be grouped or exported. Data read back from storage is checked again, and records that fail are left out.

Limits:

- A person's or company's name in free text is found only when the checker lists it in `formValues`. The same goes for a name in a path that does not follow a word such as `customer` or `team`. Show the export to the owner before publishing.
- The mask report is trusted. This code does not look at pixels.
- Some harmless text is lost, for example long digit runs and file paths.

## Depends on

The shared run and evidence contracts (#337) and the fixture sites (#340) are not merged. `contract.ts` is the one file to change when #337 lands: map its records to `RawObservation` there. Until then the tests use synthetic observations from `tests/fixtures/qa/observations.ts`.

Later work reads the snapshot: reports (#355), issue drafts ([#356](QA-GITHUB-ISSUES.md)), retests ([#357](QA-RETESTS.md)). Checkers ([#352](QA-RUNTIME-CHECKS.md), [#353](QA-CONTENT-REVIEW.md)) produce observations.

## Measured

`npm run bench:qa-findings`, 1,000 synthetic observations into 50 findings, 20 runs, Node v22.23.5, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container). There is no earlier version to compare with. Not measured in a browser.

| Step | p50 | p95 |
|---|---|---|
| Redact | 448 ms | 639 ms |
| Group | 18 ms | 31 ms |
| Export, with the second check | 470 ms | 605 ms |
| Restore | 495 ms | 655 ms |
