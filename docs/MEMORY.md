# Project memory (M9, #10)

Status: **storage foundation implemented; not yet used by the agent loop.** Records can be created, verified, retrieved and deleted through `MemoryStore`; nothing writes memory automatically and nothing reads it into a prompt unless a caller opts in.

Source: [types](../src/storage/memory/types.ts), [policy and migration](../src/storage/memory/records.ts), [IndexedDB store](../src/storage/memory/MemoryStore.ts), [opt-in context section](../src/agent/context/memory.ts). Tests: [unit](../tests/unit/memory-records.test.ts), [integration](../tests/integration/memory-store.test.ts).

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
* `purgeExpired()` removes expired `ttl` records; they are hidden from reads as soon as they expire, before any purge. No scheduler calls it yet.

## Storage and migration

Memory uses its own IndexedDB database, `browser-intelligence-agent-memory` (version 1, one `records` store with a `projectId` index), separate from the main task/research database. Wiping memory never touches tasks or research, and memory migrations never interleave with main-schema migrations.

Two migration layers:

* **Database** (`migrateDb`, keyed on `oldVersion`) for stores and indexes.
* **Record shape** (`RECORD_MIGRATIONS`, keyed on the version migrated from). `parseStoredRecord` upgrades step by step, checks each step lands on the next version, then validates strictly. A record from a newer schema is reported as `unsupported_version`: it is not returned, not trusted and not overwritten by an older build, but it can still be deleted. Updates write migrated records back in the same transaction.

Version 1 is the only shape ever stored, so `RECORD_MIGRATIONS` is empty; the mechanism is tested with a synthetic v1 → v2 step.

## Prompt integration (opt-in, off by default)

`renderVerifiedMemory(records, { enabled, projectId }, now)` returns an empty string unless `enabled` is true. When enabled it renders only trusted records of the given project, bounded in count and characters, inside the existing untrusted-content block (`sanitizeUntrusted`), so memory stays data and cannot close the block or imitate section markers. It is not wired into `renderContext` or the orchestrator yet.

## Privacy and security

* Local only: IndexedDB in the extension origin; no sync, export or network path.
* No credentials: token-shaped text is refused at the write path.
* Provenance `ref` is a local identifier; do not store private URLs or conversation links in it.
* Memory does not bypass approval, consent or domain policy: it can only add data to a prompt when enabled.

## Not yet done

* Wiring: a user setting and UI to enable memory, choosing the project scope for a task, writing records from task outcomes, and calling `renderVerifiedMemory` from the agent loop.
* A schedule for `purgeExpired()` (for example at service-worker start-up).
* User-facing review, export and deletion screens.
