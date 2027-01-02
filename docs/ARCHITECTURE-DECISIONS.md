# Architecture decisions

Accepted entries below summarize existing architecture and M6 report; proposals are not historical decisions.

| ADR | Context and options | Decision / rationale | Consequences | Status |
|---|---|---|---|---|
| 001 | Extension runtime | MV3 service worker and side panel | Worker can terminate | Accepted |
| 002 | Build plugin vs plain Vite | Separate ES module and IIFE builds; fewer dependencies | Two build targets | Accepted |
| 003 | DOM vs vision | DOM first; semantic targets and ambiguity refusal | Visual fallback pending | Accepted |
| 004 | Synthetic vs CDP input | Synthetic default; avoids debugger permission | No trusted activation | Accepted |
| 005 | Always-on vs injected scripts | On-demand injection; least privilege | Host grants needed | Accepted |
| 006 | Direct calls vs facades | BrowserController and ModelProvider abstractions | Centralized contracts | Accepted |
| 007 | Implicit vs explicit consent | Explicit consent and human approval | User intervention | Accepted |
| 008 | Consumer UI vs API | Official APIs and manual relay | No assumed consumer automation | Accepted |
| 009 | Volatile vs durable state | IndexedDB and local settings | Migration and recovery needed | Accepted |
| 010 | Full Drive vs limited scope | drive.file and optional identity | Restricted destinations | Accepted |
| 011 | Blind retry vs reconciliation | Write-ahead sending and uncertain state | User resolves ambiguity | Accepted |
| 012 | Separate vs existing recovery | Extend existing orchestrator | Requires interface review | Proposed |
| 013 | Implicit record shapes vs versioned protocol documents | JSON Schema 2020-12 files plus a dependency-free runtime validator; explicit `schemaVersion`, closed objects, forward-only migration table | Unknown versions rejected; new fields need a version bump | Accepted (contract); runtime adoption proposed |
| 014 | One engine with a delegation tree vs a second multi-agent engine vs no delegation | Delegation tree of existing orchestrator tasks; grants only narrow; reserved budgets; fenced leases; write-ahead log ([design](MULTI-AGENT-ORCHESTRATION.md)) | Owner accepted D1–D6 defaults on 2026-12-19; runtime wiring follows the design's rollout gates 2–6 | Accepted |
| 015 | Local OCR language data: English only vs a Latin pack vs per-language opt-in vs runtime download | English only stays bundled; other languages through the DOM path; no runtime download ([calibration](OCR-CALIBRATION.md)) | Text drawn in other scripts is refused, not misread; any extra language must pass the corpus with no wrong target | Accepted |

Evidence: [architecture](ARCHITECTURE.md), [security](SECURITY.md), [M6 report](MILESTONE-6-REPORT.md). New ADRs must record context, alternatives, decision, rationale, consequences, status and evidence commit.

## Selected CRM reader (#76)

**Status** Draft for owner review. Baseline 2985cb1. See the linked #76 change for evidence commits.

The owner requested a narrow exception for selected worksheet rows on 2026-12-22. Allowing a general agent to navigate to the provider would expand the authority of unrelated tasks. Keeping only manual entry would require retyping every contact. Use an injected, fixed-purpose reader with no agent tool, supplied selectors, arbitrary navigation or API access. Preserve general restrictions and require separate approval for sheet changes.

The new panel request binds rows to the imported queue and an opaque worksheet key. Optional job metadata records processing basis, row fingerprint and missing contact fields. Older plans continue using manual formatting. Read failures have no write or colour effect. The tradeoffs are dependence on the visible layout and labels (English, French and German; anything else stops the batch), profile visits in browser history and manual restart after an interrupted scan. Rows already read stay in worker memory for up to 10 minutes and are used only after a new confirmation (#359). The browser and service tests use synthetic data. Release requires review of provider restrictions and an installed-extension test.

## Individual decision records

### ADR-001 — Extension runtime

- Status: Accepted
- Context and alternatives: Extension runtime; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: MV3 service worker and side panel.
- Consequences: Worker can terminate.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-002 — Build plugin vs plain Vite

- Status: Accepted
- Context and alternatives: Build plugin vs plain Vite; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Separate ES module and IIFE builds; fewer dependencies.
- Consequences: Two build targets.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-003 — DOM vs vision

- Status: Accepted
- Context and alternatives: DOM vs vision; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: DOM first; semantic targets and ambiguity refusal.
- Consequences: Visual fallback pending.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-004 — Synthetic vs CDP input

- Status: Accepted
- Context and alternatives: Synthetic vs CDP input; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Synthetic default; avoids debugger permission.
- Consequences: No trusted activation.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-005 — Always-on vs injected scripts

- Status: Accepted
- Context and alternatives: Always-on vs injected scripts; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: On-demand injection; least privilege.
- Consequences: Host grants needed.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-006 — Direct calls vs facades

- Status: Accepted
- Context and alternatives: Direct calls vs facades; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: BrowserController and ModelProvider abstractions.
- Consequences: Centralized contracts.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-007 — Implicit vs explicit consent

- Status: Accepted
- Context and alternatives: Implicit vs explicit consent; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Explicit consent and human approval.
- Consequences: User intervention.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-008 — Consumer UI vs API

- Status: Accepted
- Context and alternatives: Consumer UI vs API; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Official APIs and manual relay.
- Consequences: No assumed consumer automation.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-009 — Volatile vs durable state

- Status: Accepted
- Context and alternatives: Volatile vs durable state; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: IndexedDB and local settings.
- Consequences: Migration and recovery needed.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-010 — Full Drive vs limited scope

- Status: Accepted
- Context and alternatives: Full Drive vs limited scope; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: drive.file and optional identity.
- Consequences: Restricted destinations.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-011 — Blind retry vs reconciliation

- Status: Accepted
- Context and alternatives: Blind retry vs reconciliation; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Write-ahead sending and uncertain state.
- Consequences: User resolves ambiguity.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-012 — Separate vs existing recovery

- Status: Proposed
- Context and alternatives: Separate vs existing recovery; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Extend existing orchestrator.
- Consequences: Requires interface review.
- Evidence: [AI architecture](AI-ARCHITECTURE.md) (proposal).

### ADR-013 — Versioned research protocol documents

- Status: Accepted for the contract and validator; adoption by the loop engine, storage and UI is Proposed (#28, #31, #35, #37).
- Context: The research loop's roster, assignments, receipts and coordinator rollover were implicit in TypeScript records (`src/research/loop/types.ts`) and in snake_case JSON exchanged with the coordinator (`loop/protocol.ts`). Dynamic rosters (#28), rollover (#31) and receipts (#37) need contracts that several sessions can implement against, that survive extension upgrades and that reject what an older build cannot understand.
- Alternatives: (a) keep types only in TypeScript — no machine-readable contract, no version gate; (b) JSON Schema with a validation library such as ajv — adds a dependency and a second source of truth at runtime; (c) open objects that ignore unknown fields — silently drops data written by a newer build; (d) JSON Schema files plus a small handwritten validator sharing one shape table, closed objects and an explicit version gate.
- Decision and rationale: (d). Four schemas under [docs/schemas](schemas/README.md) (`project-roster`, `assignment`, `receipt`, `coordinator-recovery`, each `v1`) with `kind` and integer `schemaVersion` constants. `src/research/protocol/schemas.ts` validates the same rules plus cross-field rules (uniqueness, required ⇒ enabled, generation step, verified ⇒ file evidence) and the wave rules in `checkWave`. A test asserts the schema files and the validator's `SCHEMA_SHAPES` agree on required and allowed fields and identifier patterns.
- Compatibility rules: readers reject unknown kinds, missing versions and versions newer than they know (no best-effort reading); objects are closed, so any new field is a new version; a version-n document is upgraded only by `MIGRATIONS[kind][n]` (n → n+1), chained, and a gap is an error; migrations are pure and never drop data silently; legacy records without a version are mapped by explicit importers (`rosterFromLoopConfig`, `assignmentFromLoop`) that keep legacy agent ids (`perplexity`, `gemini`). Private conversation URLs never appear in these documents; only non-reversible `conversationRef` values do.
- Consequences: additive only — no change to existing loop types, IndexedDB schema or engine behaviour; documents can be exchanged and stored once the engine adopts them. Every field addition costs a version bump and a migration. The wire format from the coordinator stays snake_case; mapping is documented in [docs/schemas/README.md](schemas/README.md).
- Evidence: base commit e4aa2bf; implementation, fixtures and the agreement test in the PR for #56 (head SHA recorded in the PR and the #56 handoff). Tests: `tests/unit/research-protocol-schemas.test.ts`.

### ADR-014 — Specialized agent delegation (M10)

- Status: **Accepted** on 2026-12-19 by the repository owner, with the proposed defaults for D1–D6 below as written (recorded in issue #11). Acceptance approves the design and these parameters only; runtime wiring still follows rollout gates 2–6, each in its own reviewed PR.
- Context: #11 asks for specialized agents (for example a coordinator that hands read-only extraction to one agent and a single sheet write to another) without a second orchestration engine (M7 contract, "Parallel implementation boundary"), without widening what the user approved, and with budgets, concurrency control, cancellation and arbitration designed and tested before implementation. The design and an executable contract model were merged in #87: [MULTI-AGENT-ORCHESTRATION.md](MULTI-AGENT-ORCHESTRATION.md), `src/agent/multi/`, `tests/unit/multi-agent-orchestration.test.ts`.
- Alternatives:
  - (a) **No delegation.** Keep one agent per task. This is simplest and the current state. Rejected as the long-term answer because research (M7) and table jobs already run several conversations or rows under one user intent.
  - (b) **A separate multi-agent engine** beside `ExecutionOrchestrator`. Rejected: it duplicates approval, policy, verification and recovery paths, and the M7 contract forbids a second engine.
  - (c) **Model-negotiated delegation**, where agents agree permissions and arbitration among themselves. Rejected: policy must be deterministic code outside the model (AGENTS.md).
  - (d) **A delegation tree of ordinary orchestrator tasks** with narrowing grants, reserved budgets, fenced single-holder leases, deterministic arbitration and a write-ahead command log.
- Decision and rationale: (d).
  - Every child is an existing single-agent task, so per-action approval, domain policy, verification and M8 recovery stay the only enforcement points.
  - `checkDelegatedGrant` refuses any expansion on any axis.
  - Budgets are reserved and settled, so they are conserved per tree.
  - Leases are never pre-empted, and stale fences are refused, so a slow agent cannot write to a resource it no longer owns.
  - The same `checkInvariants` oracle used in the simulation must hold in the runtime.
- Owner decisions (accepted as written; values in brackets):
  - **D1 — Initial roles and grants.** [coordinator: read + delegate, no writes; reader: read-only tools on leased tabs and granted sites; writer: one leased external resource, `external.write` still approval-gated; researcher: one leased conversation (M7).] No role may run more autonomously than the user's execution mode.
  - **D2 — Child-failure policy per role.** [`escalate` (pause the parent for the user) for writer and researcher children; `fail` only for reader children of a coordinator whose step cannot proceed without them.]
  - **D3 — Delegation limits.** [`maxDelegationDepth` 2 below the root task; `maxChildren` 3; one writer per external resource at a time.]
  - **D4 — Lease TTLs.** [tab 60 s and sheet range 120 s, both renewable by the holder under the same fence; research conversation per the M7 per-conversation lease (#36).] An uncertain write after expiry becomes an uncertain step for the user and is never re-tried with a new fence.
  - **D5 — Who sets arbitration priority.** [Deterministic code only, derived from role (writer > researcher > reader > coordinator) and then depth. Models and page content cannot set or raise priority.]
  - **D6 — Budget dimensions at launch.** [actions, model calls and active time only. Token and money budgets wait for reliable M8 usage reporting.]
- Consequences:
  - Implement in the order of the design's rollout gates.
    - M5 checkpoints are extended to delegation records, with restart tests during delegation and during writes.
    - The M8 taxonomy drives `fail` decisions, and M9 provenance applies to child results.
    - Runtime enforcement reuses the contract modules unchanged, with `checkInvariants` in tests and audit.
    - A delegation-tree view lets the user stop any subtree.
    - Fault-injection and E2E suites pass against mock providers.
  - Until gates 2–6 land, `src/agent/multi/` stays an unwired contract model, and option (a) remains the product behaviour.
- Evidence: design and simulation in #87 (merged); invariant tests `tests/unit/multi-agent-orchestration.test.ts` (36 tests, including 5 seeded fault-injection runs of 400 commands each). Dependencies: M5 checkpoints (#19, merged), M7 stable ids and per-conversation leases (#28, #36), M8 failure taxonomy (#9, merged), M9 provenance (#10).

### ADR-015 — Local OCR language data

- Status: **Accepted** on 2026-12-20 by the repository owner: English only, as decided below (recorded in #136 and its PR). It keeps current behaviour (English only, accepted with #3). Adding a language needs a new decision and must pass the corpus with no wrong target.
- Context:
  - #3 bundled Tesseract.js with English data only (`@tesseract.js-data/eng` 1.0.0, `4.0.0_best_int`, 2.9 MB). #136 asks whether to bundle more.
  - Constraints from #3, unchanged: nothing is fetched at runtime (no CDN), the image never leaves the browser, and local OCR has its own consent (`privacy.allowLocalOcr`, off by default).
  - OCR is a fallback. `resolveVisualTarget` resolves exactly named elements from the DOM first, in any language and script.
- Measurements ([OCR-CALIBRATION.md §7](OCR-CALIBRATION.md#7-multilingual-recognition)), 28 synthetic screens, shipped pipeline and options:
  - **English only:**
    - Accented Latin words: recall 0.375, 6 of 18 targets.
    - Cyrillic, Greek, CJK, Arabic and Hebrew: none read.
    - 0 wrong picks by OCR alone or by the resolver.
    - All 34 non-English button targets were still found through the DOM.
  - **English + French, German, Spanish, Portuguese:**
    - Accented targets: 13 of 18.
    - Word precision: 0.743 → 0.626.
    - OCR alone: 3 wrong picks (the resolver refused or corrected all of them).
    - Load: 160 → 447 ms. Engine time: +70 %.
  - **English + one language:**
    - French: accented 9 of 18, 1 OCR-alone wrong pick.
    - German: accented 10 of 18, 2 OCR-alone wrong picks.
    - Russian: Cyrillic 4 of 16, no wrong pick, +30 % time.
- Sizes (`4.0.0_best_int`, gzip), as each would add to the package, which already carries about 7 MB of OCR files:
  - fra 0.7 MB, deu 1.3 MB, por 1.4 MB, ita 1.7 MB, spa 2.1 MB;
  - rus 2.7 MB; `chi_sim` and `jpn` are larger (npm packages 22 MB and 18 MB unpacked, both variants).
- Licences: every `@tesseract.js-data/*` package is MIT. The model data comes from tesseract-ocr/tessdata_best, which is Apache-2.0. Each package ships no licence file, so each needs a reviewed text in `scripts/license-texts/`, like `eng` (see [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md)).
- Alternatives:
  - (a) **English only** (current).
  - (b) **A bundled Latin pack** loaded together with English. Rejected for now: lower precision on every page and more misreads, for gains only on drawn accented text.
  - (c) **Bundled per-language data, opt-in per language in Settings**, loaded alone or with English when the page's `lang` matches.
  - (d) **Runtime download** of language data. Rejected: it breaks the "nothing fetched at runtime" rule of #3 and would add a network dependency to a local-only feature.
- Decision and rationale: (a).
  - The DOM path already covers named elements in every language.
  - Extra data measurably raises false reads. On this corpus the resolver caught them, but the evidence is synthetic and small.
  - Package size grows with each language.
- Consequences:
  - Text drawn in canvases or images in other languages is refused, never misplaced. The agent asks the user.
  - If (c) is wanted later:
    - one owner-approved language at a time;
    - its licence text reviewed;
    - its size recorded;
    - the same consent (data stays local; no new permission);
    - `OCR_LANGS=eng+<lang> npm run eval:ocr` must show no wrong target for OCR alone or the resolver, and no loss of English recall beyond the calibration rule's 5 %.
- Evidence: the #136 PR (base `e6658265`), `tests/integration/ocr-corpus.test.ts`, and the experiment procedure in OCR-CALIBRATION.md §7. The extra data was evaluated from a scratch folder and is not in the repository.

### ADR-016 — Bind researcher page actions to an existing conversation

- Status: **Proposed** for #33 and #34.
- Context: an MV3 worker can observe the assigned Gemini or Perplexity tab, wait for a browser permit, and then send a message to the same tab after its conversation has changed.
- Alternatives: use the tab ID alone; persist a new browser-session identifier; carry the existing authorized conversation identity with the transient action.
- Decision: send an optional expected conversation URL with the local insert, submit and confirmation requests. The worker checks the actual tab and its domain policy. The content script independently checks the assigned conversation before any write and checks again during confirmation. Browser or worker interruption after a possible Send still requires reconciliation through the existing dispatch record.
- Consequences: the request fields are additive, and existing coordinator calls keep their existing contract. No stored schema, permission, external transfer or verification authority changes. The worker retains the conversation URL only where it was already authorized for that session.
- Evidence: the #33 and #34 provider session PR, `tests/unit/research-browser-limits.test.ts`, `tests/unit/research-provider-page.test.ts`, and the two-wave installed-extension fixture in `tests/e2e/research-pool-wave.spec.ts`.

### ADR-018 — Preserve researcher Send evidence across a restart

- **Status** Proposed for #33, #34 and #435.
- **Context** A provider may post a prompt after a browser bridge timeout. A preceding user turn may also change while the provider rehydrates the transcript. A message count and a matching newest prompt cannot detect that second change.
- **Alternatives** Comparing only during the click misses restart reconciliation. Persisting the preceding prompt would duplicate private text.
- **Decision** Save the existing normalized comparison fingerprint of the preceding posted user message in the local turn baseline when that message can be read. The live inspection supplies the second-to-last user's fingerprint. Accept a reconciled send only when the conversation, expected count, newest prompt and available saved preceding evidence agree. After a bridge timeout, perform a read-only check.
- **Consequences** Existing records without the field still compare the saved count and latest prompt. The schema version, scopes and owner authorization model stay the same. Raw prompts are excluded from these diagnostics. A change to the preceding message can require owner review.
- **Evidence** Base `7d8cf28c`. See the exact mode timeout cases in `tests/integration/research-loop-exact.test.ts` and the provider DOM suites linked in [Provider compatibility](PROVIDER-COMPATIBILITY.md).

## Proposed · Owner-mediated task inbox (#321)

The extension accepts a fixed title check from a conversation bound by the
owner to one test project, tab and Chromium document. The owner transfers
versioned packets in Settings. A checked side-panel message can import a
proposal, approve an observation, cancel it, or release a coarse result.
There is no network listener, external extension message handler, manifest
change, model call, or browser write. Content scripts cannot import packets.

Use trusted session storage for short-lived pairings and attempt records. It
survives a service-worker restart. Browser and extension reloads end pairing.
Persist intent before observation. An orphaned intent becomes uncertain
without resuming. A terminal receipt requires two consistent bound
observations and a separate local release. Pairing verifies project scope
and its revision, domain restrictions and document identity again before
using a packet. Keep private values out of the transferable response.

A native messaging host or private connector transport would reduce copy
steps. Either needs an independent architecture review, transport identity
and revocation checks. The local protocol lets reviewers exercise the state
machine without increasing Chrome permissions or exposing a control endpoint.

### ADR-017 — Keep read-only coordinator adoption bound to the posted prompt

- **Status** Proposed for #32.
- **Context** Exact mode can start reading while ChatGPT is streaming the first wave. The service worker can restart before that reply finishes. Counts alone miss a user edit in place and can mistake an already rendered streaming bubble for a previous response.
- **Alternatives** Counting turns alone misses edits. Storing the full owner prompt duplicates private content. An in-memory comparison loses its evidence on restart.
- **Decision** Save the existing full-message comparison fingerprint as optional `TurnBaseline.adoptedUserFingerprint` in the local turn record. Compare it and the saved user count when accepting the reply. A visible streaming assistant bubble can finish in place. A matching fingerprint alone does not establish that a reply is complete. For writes, pass the already authorized conversation or plain new-chat address to the tab and content checks. Send requires the draft evidence from that same loaded page.
- **Consequences** Existing turn records without the field still compare their saved user count. The fingerprint stays local and is excluded from read diagnostics. The provider interface, wire schemas and storage version stay the same.
- **Evidence** Base `7d8cf28c`. The implementation and restart regressions are in the #31/#32 completion PR. See `tests/integration/research-loop-exact.test.ts` and `tests/integration/research-loop-exact-modes.test.ts` for the acceptance cases.


### ADR-019 — Make Structured coordinator checkpoints atomic

- **Status** Proposed for #42.
- **Context** A worker could stop after persisting a coordinator receipt intent or next-wave record but before attaching it to the saved project. A restart could create another intent or add a wave that had never been requested to the progress history.
- **Decision** Persist each new request or receipt intent in one IndexedDB transaction with its wave and project. A next-wave checkpoint also records the consumed automatic wave budget. A restart sees the preceding phase or the complete checkpoint.
- **Consequences** Browser writes still use the existing write-ahead record and page reconciliation. This uses the existing local stores and schema. Older projects can still read their saved waves and turns.
- **Evidence** The worker termination tests in `tests/integration/research-loop-mv3-durability.test.ts` exercise both sides of each checkpoint. The three-project acceptance test closes and reopens the IndexedDB connection during reconciliation.

## Proposed · Dated business evidence revisions (#367–#369)

- Context. A changed page or a newly imported registry edition used to leave older values eligible for current research. Importing an old edition also made it appear in earlier historical comparisons.
- Decision. Accept optional `supersededAt` only on company website observations and optional `retrievedAt` only on registry observations. Keep both timestamps local. An attributable recapture can replace a page's prior observations. Registry comparisons keep the source date distinct from the receipt date and report contradictory editions of the same date together. An optional `businessModels` evidence set accepts recognized terms only when a source explicitly states them.
- Compatibility. The added fields are optional in version 1. Stored observations without them retain their original date and expiry. Source links, original values and IDs remain available to the owner. Application permissions, Google scopes and the exported worksheet schema are unaffected.
- Evidence. Workbench tests for dated refresh and registry editions, the two-tab Sheets regression, and the installed-extension Business fixture cover the behavior.
