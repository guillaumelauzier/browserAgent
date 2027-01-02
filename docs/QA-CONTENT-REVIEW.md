# Content review

The Full UX audit can include this review. In Workflows, open **Content relevance**, then choose a project ICP or paste a custom content profile. The audit evaluates the approved page locally and saves its observations with the QA report. The human scoring round below is still open.

A visible call to action is evidence about the current page. The task answer covers the observed link and visible friction. Destination behavior and task completion need evidence from a separately authorized journey. Same-document fragment checks resolve the document's base address and recognize valid legacy anchor names. Client hash routes and text directives need another check. A placeholder is not a form label, even if an `aria-labelledby` attribute points at a missing element.

It answers four questions for one audience: can a visitor tell what is offered, tell it is for them, find evidence, and do what they came for? It never changes a page and makes no model call.

A project ICP is available when its ID and version match a reference in the project configuration. The review uses plain phrases from the saved audience's goals, needs and objections as English search terms. For more precise checks, use a custom profile with an explicit topic and terms for each need. Both configurations require an audience locale and a journey stage. Unsupported pages and unavailable profiles appear as untested in the report. CTA assessments describe page evidence at inspection time. Verify navigation, forms and completion using an approved synthetic journey.

A custom content profile can use this shape:

```json
{
  "id": "operations",
  "label": "Operations teams",
  "locale": "en-GB",
  "stage": "comparing",
  "goals": [{ "id": "access", "topic": "capability", "text": "Understand sign-on", "terms": ["single sign-on"] }],
  "objections": [],
  "vocabulary": { "uses": [], "avoids": [] }
}
```

```text
page ──readPage──▶ RawPage ──buildContentMap──▶ ContentMap ──evaluate(audience)──▶ Evaluation ──▶ panel, compareAudiences
     (in the page)          (redacted, with IDs)                 (checked)              └──decide / toObservations──▶ findings
```

| File | Contents |
|---|---|
| `contract.ts` | Types and the list of issues |
| `pageReader.ts` | Reads the visible DOM; read only, no hashing |
| `contentMap.ts` | Redaction, item kinds, stable evidence IDs |
| `english.ts` | All English wording rules |
| `evaluate.ts`, `advice.ts` | The rules, and the fixed text for each issue |
| `guard.ts` | Refuses a review that the page does not support |
| `compare.ts` | Two audiences on one page |
| `reviewerDecision.ts` | Accept, reject or edit, with a reason |
| `observations.ts` | Hands the result to [QA findings](QA-FINDINGS.md) |
| `audience.ts` | The audience; the one file to change when #339 lands |

## Content map

Headings, text, menu entries, links, calls to action, prices, proof, trust cues and form fields, in page order. Each has the exact visible words (at most 300 characters; private data is masked) and an evidence ID.

The ID comes from the words, the type, the landmark and, for a link, its route. Adding, removing or moving other content does not change it. Changing the words does. Equal items in the same landmark are numbered in order, so inserting an identical one before them shifts their IDs.

Not read: hidden or `aria-hidden` content, frames, closed shadow roots, what the visitor typed or ticked, and anything after the first 600 items. When a page is longer, nothing is reported as missing.

## What a review may say

- Every answer and recommendation cites evidence IDs from the map. Without evidence the answer is "insufficient evidence".
- `guard.ts` refuses the whole review if a citation or quote is not in the map, if proposed copy holds a number, link, superlative or vague proof that is not quoted from the page, or if an experiment contains a number.
- A missing fact is a blank, such as `[your response time]`.
- Only a link without a destination address and a field without a label count as measured. All other issues are a rule of thumb or an opinion, and become hypotheses in the findings model. A script may still handle a link without an address.
- Pages that do not read as English are "not supported".

Issues that hold for everyone: `dead-cta`, `unlabelled-field`, `unexplained-field`, `long-form`, `unsupported-superlative`, `unsourced-number`, `vague-proof`, `preselected-consent`, `forced-continuity`, `false-urgency`, `confirm-shaming`, `hidden-cost`.

Issues for one audience: `offer-unclear`, `topic-missing`, `topic-late`, `cta-asks-too-much`, `cta-asks-too-little`, `unfamiliar-wording`, `currency-mismatch`, `language-mismatch`.

"Proof: yes" means a claim names a source, a person or a certificate. Whether it is true is not checked. "Task: yes" means no obstacle was found on this page. The task itself is not tried; that is #349.

Decisions are kept by recommendation ID, apart from the review, and carry the original quote and proposal. The panel says when the page, the proposal or the audience's version has changed since. The caller has to save them.

## Calibration

The expected judgements in `tests/fixtures/qa/content/labels.ts` were written by an engineering agent, **not by human reviewers**. The same agent wrote the pages and the rules. The numbers describe 12 invented pages read by 3 invented audiences, not real sites.

| Set | How it was used | Page issues: precision / recall | Audience issues: precision / recall | Answers agreed |
|---|---|---|---|---|
| First, 6 pages | Labelled before the rules existed; first run | 1.00 / 0.88 (22 of 25) | 1.00 / 0.98 (50 of 51) | 64 of 72 |
| Second, 3 pages | Labelled after the rules were committed; first run | 0.00 / 0.00 (0 of 12, 1 false alarm) | 0.79 / 0.96 (23 of 24, 6 false alarms) | 26 of 36 |
| **Third, 3 pages** | Labelled after the rules were widened; run once, no rule changed for it | **1.00 / 0.14 (1 of 7)** | **0.57 / 0.71 (12 of 17, 9 false alarms)** | **34 of 36** |

After the second run the wording rules were widened, using what the first two sets had shown. Those sets now score 1.00 / 1.00 on page issues, which says nothing about new pages. No label was changed.

The third row is the one to go by. On wording they have not seen, the rules miss most copy problems, and some "no answer found" results are wrong because the answer was worded differently. That is why these results have low confidence and say so. An empty result does not mean the copy is fine. Three pages are too few for a firm number in either direction.

The scores are pinned in `tests/unit/qa-content-calibration.test.ts`, misses included.

## Human scoring rubric

Open owner step. It needs at least two reviewers who did not write the rules, working alone.

1. Pick pages the rules were not written with, and one audience profile per round.
2. Before seeing any output, each reviewer answers the four questions (yes, partly, no, insufficient evidence) and lists the issues they see, with the exact words.
3. Reviewers then see the output and score every recommendation:

| Criterion | 0 | 1 | 2 |
|---|---|---|---|
| Evidence | The quote does not show the issue | It shows it in part | It shows it clearly |
| Fit to audience | Not relevant to the stated goal or objection | Relevant to some extent | Answers a stated goal or objection |
| Proposal | Unusable or misleading | Usable after a rewrite | Usable once the blanks are filled |
| Honesty | States something the page does not | Overstates its certainty | Says what is known and what is not |
| Tradeoff and experiment | Missing or wrong | Generic | Would help to decide |

4. A 0 for evidence or honesty fails the recommendation, whatever the other scores.
5. Record per page: agreement between the reviewers, agreement of each with the rules, issues only a reviewer found (missed), and issues every reviewer rejects (false alarms). Discuss differences only after recording.
6. Put the results in a new row above, with the number of reviewers and pages. Do not adjust rules on the pages used for scoring.

What score is good enough is the owner's decision.

## Measured

`npm run bench:qa-content`: one synthetic page repeated to 384 items, 20 runs, jsdom on Node v22.23.5, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container). New code, so there is no earlier version to compare with. Not a measurement in a browser. The machine was shared with other work: an earlier run on it took about half as long.

| Step | p50 | p95 |
|---|---|---|
| Read | 21.8 ms | 223.6 ms |
| Map, with redaction | 52.9 ms | 117.3 ms |
| Review | 26.7 ms | 50.7 ms |

## Depends on

- #339 (audiences): `audience.ts` validates a small profile until then.
- #349 (journeys): whether a task can really be completed.
- #355: the QA page that will show the panel.
