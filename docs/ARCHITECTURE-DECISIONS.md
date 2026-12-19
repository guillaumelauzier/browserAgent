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

Evidence: [architecture](ARCHITECTURE.md), [security](SECURITY.md), [M6 report](MILESTONE-6-REPORT.md). New ADRs must record context, alternatives, decision, rationale, consequences, status and evidence commit.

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
