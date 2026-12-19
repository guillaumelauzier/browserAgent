# Research quality and provenance standard (#62)

Status: the provenance, deduplication and claim-support rules below are implemented as pure functions in [`src/research/quality.ts`](../src/research/quality.ts) and tested with synthetic fixtures ([`tests/fixtures/research-quality`](../tests/fixtures/research-quality), [`tests/unit/research-quality.test.ts`](../tests/unit/research-quality.test.ts)). They are **not yet wired** into the orchestrator, the loop engine, the report builder or the UI; claim extraction from model text and independent source re-reading are not implemented. Related: #7 (source verification), #37 (receipts and content checks), #38 (register reconciliation), [receipt schema](schemas/receipt.v1.json).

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
- Claim extraction and stance labelling are not automated. If a model proposes them, they are untrusted input and must be reviewed; a model's assertion is not evidence.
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
