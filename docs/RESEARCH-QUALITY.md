# Research quality and provenance standard (#62)

Status: the provenance, deduplication and claim-support rules below are implemented as pure functions in [`src/research/quality.ts`](../src/research/quality.ts) and tested with synthetic fixtures ([`tests/fixtures/research-quality`](../tests/fixtures/research-quality), [`tests/unit/research-quality.test.ts`](../tests/unit/research-quality.test.ts)). The automatic comparison in [section 7](#7-automatic-comparison-of-answers) applies the canonical identity and the claim statuses to real answers: it is in the report and in the coordinator hand-off of API and manual research projects. The same comparison is offered for the documents of a ChatGPT research loop. It does not read sources again. Related: #7 (source verification), #37 (receipts and content checks), #38 (register reconciliation), [receipt schema](schemas/receipt.v1.json).

## 1. Delivery is not accuracy

| Question | Answered by | Never inferred from |
|---|---|---|
| Was the deliverable produced where it should be? (**delivery**) | Read-only Drive checks (`DriveVerifier.ts`, receipt.v1 `verification`) | The agent's own report, a coordinator's summary |
| Are the claims in it true? (**accuracy**) | Claim support assessment over recorded evidence | Delivery status, file size, model confidence |

`assessQuality()` returns `delivery` and `accuracy` as separate fields. Delivery is passed through from the receipt (`deliveryFromReceipt`: `verified` only for a Drive API check, `attested` for a person's confirmation, `pending` for missing/ambiguous, `failed` for rejected/error); it never changes accuracy. A verified delivery with unsupported claims is reported as such (fixture `delivered-but-inaccurate`). Reports keep the existing caveat in `report.ts` ("Check important claims against the sources").

## 2. Provenance and canonical identifiers

Every source URL is canonicalised before it is used as an identity (`canonicalSourceUrl`):

- http and https only; URLs with credentials, other schemes, no host or over 2048 characters are rejected (listed, not dropped silently);
- host lowercased, leading `www.` and default ports removed; scheme reported as `https` (http and https are treated as the same resource);
- fragment and tracking parameters (`utm_*`, `fbclid`, `gclid`, `dclid`, `msclkid`, `mc_cid`, `mc_eid`, `ref_src`, `igshid`, `_hsenc`, `_hsmi`) removed; remaining parameters sorted;
- duplicate slashes collapsed, trailing slash and trailing sentence punctuation removed; path case kept.

Identifiers are derived from content, never from array positions or model output:

| Id | Form | Input |
|---|---|---|
| Source id | `src1-` + 16 hex | canonical URL |
| Evidence id | `ev1-` + 16 hex | canonical URL + whitespace-collapsed quote |

The hash is two independent 32-bit FNV-1a values (as in `loop/dispatch.ts`): stable across runs and machines, not a security primitive. The `v1`/`ev1` prefix versions the derivation; changing the canonicalisation rules requires a new prefix. Evidence ids satisfy the `evidenceIds` pattern of receipt.v1.

Each evidence item records every URL spelling merged into it, who cited it, whether the platform returned it as a citation, its content date (`publishedAt`) and when it was read (`retrievedAt`).

## 3. Deduplication

`dedupeEvidence` merges:

- **exact** duplicates: same URL string and quote;
- **canonical-URL** duplicates: different spelling, same canonical URL and quote.

The same source with a different quote is separate evidence with the same source id. Every merge is returned in `duplicates` (kind, URL, target id); nothing is discarded without a record. `evidenceFromReportSources` adapts the M6 report's `collectSources()` output, which de-duplicates by exact string only.

## 4. Claim support

Deterministic rules, applied in order (`assessClaim`):

| # | Condition | Status |
|---|---|---|
| 1 | No evidence cited | `unsupported` |
| 2 | At least one current supporting and one current contradicting source | `conflicting` |
| 3 | At least `minIndependentSources` (default 1) distinct current supporting sources | `supported` |
| 4 | Only current contradicting sources | `unsupported` |
| 5 | Support exists but every supporting source is stale | `stale_source` |
| 6 | Anything else (too few independent sources, references that do not resolve) | `unresolved` |

- Independence is by canonical source: two quotes from one page count once.
- A source is stale when its content date (`publishedAt`, else `retrievedAt`) is older than `maxSourceAgeDays`. Stale contradiction does not make a claim conflicting. Undated sources count as current but are listed in `undatedSources` and in the reasons, so a reviewer can check them.
- `unresolved` is an explicit status, listed in `QualitySummary.unresolved` and rendered as `[UNRESOLVED]` by `renderQualitySummary`; it is never shown as supported.
- Accuracy roll-up: `not_assessed` (no claims), `has_issues` (any unsupported, conflicting or stale-source), `has_unresolved`, otherwise `all_supported`.

## 5. Independent checks and limitations

- The rules assess **recorded evidence**. Whether a quote really appears in its source must be established by a separate, authorized read (manual review or a future read-only fetch under the existing consent and host-permission model); this module performs no network access.
- No model extracts claims or labels stances. Section 7 takes single sentences and compares them by fixed rules. If a model proposes claims, they are untrusted input and must be reviewed; a model's assertion is not evidence.
- Canonicalisation can merge URLs that a site serves differently (e.g. case-insensitive hosts that differ by `www.`), and cannot detect mirrors or syndicated copies on different hosts; such sources may be counted as independent.
- Freshness depends on dates supplied by the caller; wrong dates produce wrong staleness.
- Register reconciliation (#38) and Drive content checks (#37) should carry evidence ids so a claim can be traced from report to register to source.

## 6. Fixtures

| Fixture | Exercises |
|---|---|
| `duplicate-sources.json` | exact + canonical-URL duplicates merged to one evidence item |
| `unsupported-claim.json` | claim with no evidence; claim with only contradiction |
| `stale-source.json` | only support older than policy |
| `conflicting-evidence.json` | current support and contradiction |
| `unresolved-claim.json` | below independence threshold plus a dangling reference → explicitly unresolved |
| `delivered-but-inaccurate.json` | verified delivery does not lift accuracy |

## 7. Automatic comparison of answers

[`src/research/evidenceReview.ts`](../src/research/evidenceReview.ts), tested in [`evidence-review.test.ts`](../tests/unit/evidence-review.test.ts) and [`research-evidence-wiring.test.ts`](../tests/unit/research-evidence-wiring.test.ts). Local and deterministic: no model, no network, nothing stored.

| Step | Rule |
|---|---|
| Statements | Sentences with a figure, a link or a negation. A plain sentence is used only when another one denies it. Headings, code, questions and source lists are left out. Each keeps the answer and researcher it came from |
| Sources | A link belongs to the sentence that contains it, directly or as a numbered reference. Pages are merged by canonical URL. Several pages of one site count as one site |
| Possible conflict | Same words and same years, but one figure of the same unit that differs by more than 2%, or one sentence denies the other. With at least four shared words, one extra word is allowed and the pair is marked "may be about different things" |
| Status | `conflicting`: in a possible conflict. `unsupported`: no source, or only disputed ones. `stale_source`: every source check is out of date. `supported`: two or more sites, or a source checked by the owner. `unresolved`: one unchecked site |

**Evidence score** (0 to 100): 40 points for one site, 60 for two, 70 for three or more; 20 more when a source was checked; 10 more when another researcher states the same. A possible conflict caps it at 20. Strong is 70 or more, moderate 50 or more. The score says how well a statement is sourced, never how likely it is to be true.

**Open points**, in this order: unanswered requests, possible conflicts, disputed sources, answers without sources, figures without a source, figures from one site. Each comes with a suggested follow-up question made from a fixed template.

Where it appears:

- **Report**: "Evidence check" with counts, up to 20 open points, up to 10 follow-up questions, and links in the summary that no researcher returned.
- **ChatGPT research loop**: the **Evidence check** card, only when the owner selects **Compare the latest documents** ([`waveReview.ts`](../src/research/loop/waveReview.ts)). It reads the verified documents of the newest wave, read-only, and shows the result. Nothing is stored or sent, and no gate, prompt or "Next" depends on it. Google Docs are read as Markdown, because plain text drops the addresses behind linked words; if Google refuses that format, plain text is read. A document that was moved, deleted or only confirmed by the owner is not read.
- **Coordinator hand-off**: up to 10 open points in their own block, with every `<` escaped. In the last round the coordinator is told to resolve them or name them as open. Nothing is added when there is no open point.

Limits: English wording only; other languages are compared by figures and links, and denials are not recognised. A sentence with two or more figures is not compared with others. Paraphrases with different words are missed. Two researchers who copied the same source look like two researchers but count as one site. At most 400 statements and 400,000 characters for each answer are compared, and the report says when something was left out.
