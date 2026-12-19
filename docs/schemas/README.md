# Research protocol schemas (#56)

Versioned, machine-readable contracts for the research orchestration documents described in [RESEARCH-ORCHESTRATION](../RESEARCH-ORCHESTRATION.md) and [M7 integration contract](../M7-INTEGRATION-CONTRACT.md). Decision record: [ADR-013](../ARCHITECTURE-DECISIONS.md#adr-013--versioned-research-protocol-documents).

| File | Kind | Purpose | Related issues |
|---|---|---|---|
| [project-roster.v1.json](project-roster.v1.json) | `project-roster` | Coordinator generation and an arbitrary roster of researcher agents with stable opaque ids, provider, enabled/required flags | #28, #35 |
| [assignment.v1.json](assignment.v1.json) | `assignment` | One validated assignment for one roster agent in one wave | #35, #18 |
| [receipt.v1.json](receipt.v1.json) | `receipt` | The agent's untrusted publication claim plus the extension's own read-only Drive check | #37, #22 |
| [coordinator-recovery.v1.json](coordinator-recovery.v1.json) | `coordinator-recovery` | Persisted intent of a coordinator rollover: frozen dispatch, pending work, successor verification, activation or rollback | #31, #30 |

All schemas are JSON Schema draft 2020-12 with `$id` under `https://browser-agent.invalid/schemas/research/` (a non-resolvable placeholder host; the files in this folder are authoritative). Every document has `kind` and an integer `schemaVersion` constant. Each schema file also carries a top-level string `version` annotation equal to its `schemaVersion` (required by the docs gate; not a validation keyword).

## Status

Implemented: the schema files, the dependency-free runtime validator [`src/research/protocol/schemas.ts`](../../src/research/protocol/schemas.ts) (`parseProtocolDocument`, `migrateDocument`, `checkWave`), read-only importers from the current loop records (`rosterFromLoopConfig`, `assignmentFromLoop`), synthetic fixtures in [`tests/fixtures/research-protocol`](../../tests/fixtures/research-protocol) and [`tests/unit/research-protocol-schemas.test.ts`](../../tests/unit/research-protocol-schemas.test.ts).

Not implemented (proposed): the loop engine, IndexedDB stores and UI do not yet read or write these documents. Dynamic rosters (#28), coordinator rollover (#31) and per-assignment receipts (#37) will adopt them; until then the schemas are the agreed target contract and the importers prove the current records map onto them.

## Validation rules

The validator enforces everything in the JSON Schema plus cross-field rules JSON Schema cannot express:

- Unknown `kind`, missing/non-integer `schemaVersion` and versions newer than the build are rejected with an explicit message. Older versions go through `MIGRATIONS[kind][n]` (n → n+1); a gap in the chain is an error.
- Objects are closed (`additionalProperties: false`): a new field requires a new schema version.
- Roster: agent ids unique case-insensitively, `coordinator` reserved, conversation references unique and different from the coordinator's, required ⇒ enabled, 1–256 agents (no fixed provider cap; the bound only limits input size).
- Assignment: limits reuse `PROTOCOL_LIMITS` from [`loop/protocol.ts`](../../src/research/loop/protocol.ts) (prompt ≤ 20 000 chars, objective ≤ 2 000, lists ≤ 20 items × 500 chars, file name ≤ 200 without slashes); research id pattern is the protocol's `RESEARCH_ID`.
- Wave (`checkWave`): same project/wave/round, every agent known, enabled and of the stated provider, unique assignment ids and idempotency keys, unique expected file per agent, and every required enabled agent has a required assignment.
- Receipt: `verified` requires method, content mode, file id and modified time; `contentChars` only with a content check; reported URL must be a Docs/Drive https URL; evidence ids unique.
- Recovery: `toGeneration = fromGeneration + 1`; `verifying`/`activated` need a successor reference that differs from the previous one; `activated` needs `activatedAt ≥ frozenAt` and is the only state with `activatedAt`; `rolled_back` needs `rolledBackAt`; pending assignment ids and used research ids unique (research ids case-insensitively).

A unit test checks that every JSON Schema file declares exactly the `required` and `properties` sets of `SCHEMA_SHAPES` at the same paths, the same identifier patterns, and the `kind`/`schemaVersion` constants. It is a structural check, not a JSON Schema engine (no new dependencies).

## Field mapping to the current runtime

Stored records use camelCase; the coordinator and agents exchange snake_case JSON ([`loop/protocol.ts`](../../src/research/loop/protocol.ts)). The schemas use the stored (camelCase) names.

| Schema field | Loop wire field (coordinator / agent JSON) | Stored record field | Notes |
|---|---|---|---|
| assignment.researchId | `research_id` | `LoopAssignment.researchId` | same pattern |
| assignment.round | `round` | `LoopAssignment.round` | |
| assignment.waveId | — | `LoopAssignment.roundId` | **renamed**: a wave is the loop's round record |
| assignment.assignmentId | — | `LoopAssignment.id` | |
| assignment.agentId | `agent` | `LoopAssignment.agent` | **divergence**: runtime agent key is the provider name (`perplexity`/`gemini`); the schema uses an opaque id. Legacy ids are preserved as-is by the importer |
| assignment.provider | — (implied by `agent`) | `SESSION_PLATFORM[agent]` | explicit in the schema |
| assignment.prompt / objective | `prompt` / `objective` | same | |
| assignment.deliverables | `deliverables` | same | the parser silently keeps the first 20 items; the schema rejects more |
| assignment.completionRequirements | `completion_requirements` | same | as above |
| assignment.destination.driveFolderId | `drive_folder` | `LoopAssignment.driveFolderId` | nested to allow other authorized destinations later |
| assignment.expectedFile | `expected_file` | same | |
| assignment.idempotencyKey | — | same | |
| assignment.required | — | — | **new**: the loop treats every enabled agent as required; M6 uses `requiredResearcherIds` (#21) |
| receipt.reported.* | `publication_report`: `status`, `document_title`, `drive_url`, `file_id` | `PublicationReport` | untrusted |
| receipt.verification.status | — | `VerifyResult.status` (`DriveVerifier.ts`) | same enum |
| receipt.verification.method / content / contentChars / fileId / modifiedTime | — | `VerifiedArtifact` | `verifiedAt` → `checkedAt` (also set when not verified) |
| receipt.evidenceIds | — | — | **new** (#37/#62); see [research quality](../RESEARCH-QUALITY.md) |
| roster.agents[].conversationRef | `perplexity_url` / `gemini_url` | `LoopAgentConfig.url` | **divergence**: the schema never carries the private URL, only `conversationRef()` from `loop/isolation.ts` |
| roster.agents[].required | — | `ResearchProject.requiredResearcherIds` (M6) | |
| roster.coordinator.generation | — | — | **new** (#31) |
| recovery.usedResearchIds / lastAcceptedRound | — | `DelegationContext.usedResearchIds` / `lastRound` | |

M6 API-relay records (`src/research/types.ts`: `ResearchProject.researcherIds`, `ResearchAssignment.sessionId`) map `sessionId → agentId` and `ResearchSession.platform → provider`; no importer is provided for them yet.
