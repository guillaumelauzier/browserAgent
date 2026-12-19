# Project memory (M9, #10)

Status: **implemented and wired into the agent, opt-in (off by default).** With the `memory.enabled` setting off, the agent neither reads nor writes memory. With it on, completed tasks are saved as unverified hypotheses of their site, and only records the user verified for that site are shown to the model.

Source: [types](../src/storage/memory/types.ts), [policy and migration](../src/storage/memory/records.ts), [IndexedDB store](../src/storage/memory/MemoryStore.ts), [context section](../src/agent/context/memory.ts), [agent wiring and project scope](../src/agent/context/taskMemory.ts), [side-panel routes](../src/background/memoryRoutes.ts), [Settings → Memory](../src/ui/components/MemorySettings.tsx). Tests: [unit](../tests/unit/memory-records.test.ts), [wiring unit](../tests/unit/task-memory.test.ts), [store](../tests/integration/memory-store.test.ts), [agent and routes](../tests/integration/memory-wiring.test.ts), [E2E](../tests/e2e/memory.spec.ts).

## Record contract

`MemoryRecord` (schema version 1):

| Field | Meaning |
|---|---|
| `id`, `projectId` | Identity. Both restricted to `[A-Za-z0-9._:-]`, at most 128 characters. Stored under the key `projectId + NUL + id`, so ids never collide across projects. |
| `kind` | `fact`, `observation` or `procedure`. |
| `title`, `content`, `tags` | Bounded text (200 / 8000 characters, 20 tags of 40). Credential-shaped text (anything `scrubSecrets` would redact) is refused, not stored. |
| `status` | `hypothesis` (default), `verified` or `rejected`. |
| `provenance` | `source` (`user`, `agent`, `research`, `workflow`), `actor`, optional local `ref` (task/run id), `capturedAt`. |
| `evidence` | Every verification entry ever recorded: `kind` (`user_confirmation`, `task_outcome`, `test_run`, `source_citation`), `ref`, `summary`, `observedAt` and the `revision` it verified. |
| `retention` | `{ kind: 'pinned' }` (kept until deleted) or `{ kind: 'ttl', expiresAt }`. |
| `revision` | Starts at 1; any change to title, content or tags increments it. |

## Trust rule (deterministic, outside any model)

`isTrusted(record, now)` is the only definition of a trusted record and is re-evaluated on every read; the stored `status` alone is never enough. A record is trusted only when:

1. `status === 'verified'` and `verifiedAt` is set;
2. it has not expired;
3. it has evidence bound to its **current** revision;
4. for a `procedure`, that evidence includes a `task_outcome`, `test_run` or `user_confirmation`. A `source_citation` can verify a fact, never a procedure.

Consequences, all covered by tests:

* Records are always created as hypotheses, whatever the caller passes.
* `verify` requires the revision the evidence was gathered for (`expectedRevision`); evidence for an older revision is refused (`conflict`).
* Editing a verified record returns it to `hypothesis`; its old evidence stays for audit but no longer counts.
* A record forged or migrated into `verified` without matching evidence is still not trusted.

## Isolation, retrieval and deletion

* Every operation takes a `projectId`; a record from another project is `not_found`, and `query` reads only the `projectId` index.
* `query({ projectId, trustedOnly, kinds, tags, limit })` returns newest first and never returns expired or unreadable records.
* Deletion is physical (no tombstones): `delete(projectId, id)`, `deleteProject(projectId)` (including unreadable or newer-schema records of the project) and `clear()`. Tests reopen the database to prove deleted records stay deleted after a restart.
* `purgeExpired()` removes expired `ttl` records; they are hidden from reads as soon as they expire, before any purge. The service worker calls it at every start, whether or not memory is enabled (retention applies to records kept from when it was).
* `listProjects()` returns every project with at least one stored record, for the review screen.

## Storage and migration

Memory uses its own IndexedDB database, `browser-intelligence-agent-memory` (version 1, one `records` store with a `projectId` index), separate from the main task/research database. Wiping memory never touches tasks or research, and memory migrations never interleave with main-schema migrations.

Two migration layers:

* **Database** (`migrateDb`, keyed on `oldVersion`) for stores and indexes.
* **Record shape** (`RECORD_MIGRATIONS`, keyed on the version migrated from). `parseStoredRecord` upgrades step by step, checks each step lands on the next version, then validates strictly. A record from a newer schema is reported as `unsupported_version`: it is not returned, not trusted and not overwritten by an older build, but it can still be deleted. Updates write migrated records back in the same transaction.

Version 1 is the only shape ever stored, so `RECORD_MIGRATIONS` is empty; the mechanism is tested with a synthetic v1 → v2 step.

## Agent integration (opt-in, off by default)

**Setting.** `Settings.memory.enabled` (`false` by default; `sanitize` turns anything but an explicit `true` off; settings stored before memory existed get the default). Toggled in Settings → Memory. Turning it off stops all reads and writes at the next decision; stored records stay until the user deletes them or they expire.

**Project scope.** A task's project is the site of the first page the agent observes while memory is enabled: `site:<host>`, lower-cased, without a leading `www.` and without the port (`https://www.shop.example/cart` → `site:shop.example`; subdomains are separate projects). It is stored on the task as `memoryProjectId` and does not change when the task moves to other sites, so memory from one site is never shown on another task's site and a task's outcome is filed under the site it started on. Pages that are not `http(s)` (`chrome://`, `file:`, `about:`) have no project: memory is not used for that task. There is no explicit per-task project choice yet.

**Reading.** Before every decision, `TaskMemory.contextFor` queries `trustedOnly` records of the task's project and renders them with `renderVerifiedMemory` (at most 10 records, 4,000 characters) inside the untrusted-content block, as the `VERIFIED PROJECT MEMORY` section of `renderContext`. Hypotheses, rejected, expired and re-revised records never reach the model. A memory failure leaves the section out; it never fails the task.

**Writing.** When a task completes, `TaskMemory.recordOutcome` saves one `observation` record: title `Task: <instruction>`, content with the instruction, the agent's summary (labelled unverified) and step/action counts; tag `task-outcome`; provenance `{ source: 'agent', actor: 'agent', ref: <task id> }`; retention 30 days. It is always a hypothesis. Not saved: failed, stopped or paused tasks; table-job rows (they carry the user's table data); tasks without a project; text the store refuses as credential-shaped (the outcome is simply dropped).

**Verifying.** Only the user verifies, in Settings → Memory: **Verify…** asks for a note on how they checked it, stored as `user_confirmation` evidence for the revision displayed (a stale revision is refused). The trust rule above is unchanged; nothing in the agent loop can verify a record.

**Review screen** (Settings → Memory): pick a site, see each record with its state (Verified, Hypothesis, Needs re-verification, Rejected), provenance and retention; **Verify…**, **Reject**, **Delete** (confirmed, permanent); **Delete site**; **Export site** / **Export all** as a JSON file (`format: "browser-agent-memory"`, `schemaVersion`, `exportedAt`, records with their `trusted` flag) downloaded locally. Requests: `memoryProjects`, `memoryList`, `memoryVerify`, `memoryReject`, `memoryDelete`, `memoryDeleteProject`, `memoryExport` ([types](../src/shared/types/memoryMessages.ts)); none of them sends anything to a model.

## Privacy and security

* Local only: IndexedDB in the extension origin; no sync or network path. Export is a file the user downloads explicitly.
* Off by default; when off, nothing from memory is sent to the model (tested at unit, integration and E2E level).
* No credentials: token-shaped text is refused at the write path.
* Provenance `ref` is a local identifier; do not store private URLs or conversation links in it.
* Memory does not bypass approval, consent or domain policy: it can only add data to a prompt when enabled.

## Not yet done

* An explicit per-task project choice (scope is by site only).
* Records other than task outcomes (for example procedures captured from workflows or research) and an edit screen; `MemoryStore.revise` exists but has no UI.
* Import of an exported file.
