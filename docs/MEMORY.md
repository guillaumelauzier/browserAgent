# Project memory (M9, #10; follow-up #135)

Status: **implemented and wired into the agent, opt-in (off by default).** With the `memory.enabled` setting off, the agent neither reads nor writes memory. With it on, completed tasks are saved as unverified hypotheses of their site, and only records the user verified for that site are shown to the model.

Source: [types](../src/storage/memory/types.ts), [policy and migration](../src/storage/memory/records.ts), [IndexedDB store](../src/storage/memory/MemoryStore.ts), [context section](../src/agent/context/memory.ts), [agent wiring and project scope](../src/agent/context/taskMemory.ts), [import](../src/storage/memory/importFile.ts), [side-panel routes](../src/background/memoryRoutes.ts), [Settings → Memory](../src/ui/components/MemorySettings.tsx) and [its forms](../src/ui/components/MemoryRecordForms.tsx). Tests: [unit](../tests/unit/memory-records.test.ts), [import and project choice unit](../tests/unit/memory-import.test.ts), [wiring unit](../tests/unit/task-memory.test.ts), [store](../tests/integration/memory-store.test.ts), [agent and routes](../tests/integration/memory-wiring.test.ts), [E2E](../tests/e2e/memory.spec.ts).

## Record contract

`MemoryRecord` (schema version 1):

| Field | Meaning |
|---|---|
| `id`, `projectId` | Identity. Both restricted to `[A-Za-z0-9._:-]`, at most 128 characters. Stored under the key `projectId + NUL + id`, so ids never collide across projects. |
| `kind` | `fact`, `observation` or `procedure` (see [Record kinds](#record-kinds)). |
| `title`, `content`, `tags` | Bounded text (200 / 8000 characters, 20 tags of 40). Credential-shaped text (anything `scrubSecrets` would redact) is refused, not stored. |
| `status` | `hypothesis` (default), `verified` or `rejected`. |
| `provenance` | `source` (`user`, `agent`, `research`, `workflow`), `actor`, optional local `ref` (task/run id), `capturedAt`. |
| `evidence` | Every verification entry ever recorded: `kind` (`user_confirmation`, `task_outcome`, `test_run`, `source_citation`), `ref`, `summary`, `observedAt` and the `revision` it verified. |
| `retention` | `{ kind: 'pinned' }` (kept until deleted) or `{ kind: 'ttl', expiresAt }`. |
| `revision` | Starts at 1; any change to kind, title, content or tags increments it. |
| `importedFrom` | Optional; imported records only: the record's `id` in the imported file. A trace for the user, never looked up and never given to the model. Records without it stay valid, so the schema version is unchanged (an older build ignores the field, and drops it if it rewrites the record). |

## Record kinds

The set is deliberately small and unchanged since schema version 1, so no migration is needed and older builds read every record:

| Kind | Use | Verified by |
|---|---|---|
| `fact` | Something true about the project, including the user's preferences ("prefer the CSV export"). | Any evidence, including a source citation. |
| `procedure` | How to do something (steps). | A task outcome, test run or user confirmation; never a citation alone. |
| `observation` | Something seen once, such as a task outcome the agent saved. | Any evidence. |

The agent only ever writes `observation` records (task outcomes) and helper results; the user writes and edits records of any kind in Settings → Memory.

## Trust rule (deterministic, outside any model)

`isTrusted(record, now)` is the only definition of a trusted record and is re-evaluated on every read; the stored `status` alone is never enough. A record is trusted only when:

1. `status === 'verified'` and `verifiedAt` is set;
2. it has not expired;
3. it has evidence bound to its **current** revision;
4. for a `procedure`, that evidence includes a `task_outcome`, `test_run` or `user_confirmation`. A `source_citation` can verify a fact, never a procedure.

Consequences, all covered by tests:

* Records are always created as hypotheses, whatever the caller passes.
* `verify` requires the revision the evidence was gathered for (`expectedRevision`); evidence for an older revision is refused (`conflict`).
* Editing a verified record (kind, title, content or tags) returns it to `hypothesis`; its old evidence stays for audit but no longer counts.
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

**Project scope.** A task's project is the site of the first page the agent observes while memory is enabled: `site:<host>`, lower-cased, without a leading `www.` and without the port (`https://www.shop.example/cart` → `site:shop.example`; subdomains are separate projects). It is stored on the task as `memoryProjectId` and does not change when the task moves to other sites, so a task's outcome is filed under the site it started on. The site's memory is given to the model only while the task is on that site: on another site, a subdomain or a non-web page the section is left out, and it returns when the task does (#44 ISO-3). Pages that are not `http(s)` (`chrome://`, `file:`, `about:`) have no project: memory is not used for that task.

**Explicit project choice (#135).** While memory is on, the Agent page shows **Memory project for this task**: *Automatic: site of the first page* (the default, the behaviour above), any existing project, or *Other project…* with a name such as `project:weekly-report`. `startTask` carries it as `memoryProjectId`; the orchestrator validates it with the same id rule as every project (`memoryProjectChoice`; invalid → `INVALID_ACTION`, empty → default) and stores it on the task before the first decision, so the task reads only that project's verified records, on every site it visits, and files its outcome there (`memoryProjectPicked`). Helpers of a coordinator task inherit it. The choice has no effect while memory is off.

**Reading.** Before every decision, `TaskMemory.contextFor` queries `trustedOnly` records of the task's project and renders them with `renderVerifiedMemory` (at most 10 records, 4,000 characters) inside the untrusted-content block, as the `VERIFIED PROJECT MEMORY` section of `renderContext`. Hypotheses, rejected, expired and re-revised records never reach the model. A memory failure leaves the section out; it never fails the task.

**Writing.** When a task completes, `TaskMemory.recordOutcome` saves one `observation` record: title `Task: <instruction>`, content with the instruction, the agent's summary (labelled unverified) and step/action counts; tag `task-outcome`; provenance `{ source: 'agent', actor: 'agent', ref: <task id> }`; retention 30 days. It is always a hypothesis. Not saved: failed, stopped or paused tasks; table-job rows (they carry the user's table data); tasks without a project; text the store refuses as credential-shaped (the outcome is simply dropped).

**Verifying.** Only the user verifies, in Settings → Memory: **Verify…** asks for a note on how they checked it, stored as `user_confirmation` evidence for the revision displayed (a stale revision is refused). The trust rule above is unchanged; nothing in the agent loop can verify a record.

**Review screen** (Settings → Memory): pick a project, see each record with its state (Verified, Hypothesis, Needs re-verification, Rejected), kind, tags, provenance, retention and, for an imported record, its id in the file; **Verify…**, **Edit**, **Reject**, **Delete** (confirmed, permanent); **Delete site**; **Export site** / **Export all** as a JSON file (`format: "browser-agent-memory"`, `schemaVersion`, `exportedAt`, records with their `trusted` flag) downloaded locally.

**Writing and editing (#135).** **New record…** writes a record of any kind for an existing or new project: provenance `{ source: 'user', actor: 'user', ref: 'side-panel' }`, retention pinned, always a hypothesis. **Edit** changes kind, title, text and tags of the revision shown (`memoryRevise` carries that revision; a record changed since is refused as a conflict). Any change starts a new revision and returns a verified record to hypothesis until the user verifies it again. Both are user actions in the side panel only; the agent has no path to them.

**Import (#135).** **Import an exported memory file** takes a file from **Export** (or the same format):

1. *Preview* (`memoryImportPreview`) writes nothing. The file must be at most 2,000,000 characters (also checked on the file size before reading), JSON, `format: "browser-agent-memory"`, `schemaVersion` not newer than this build, and hold at most 1,000 records; otherwise it is refused as a whole. Each record then goes through the stored-record path (`parseStoredRecord`: migration and strict validation) and the new-record validation (bounds, credential-shaped text refused, retention). Each is reported as **will import**, **duplicate**, **invalid** (with the reason) or **expired**.
2. *Duplicates* are decided deterministically in file order: a record is a duplicate when its project already holds a record with the same kind, title and content, or an earlier record of the file has them. Ids and status do not count. Duplicates are skipped; nothing existing is overwritten, and re-importing the same file adds nothing.
3. *Approval*: the preview returns the SHA-256 digest of the file text. **Import N record(s)** sends the file with that digest (`memoryImportApply`); a different file or digest is refused (`INVALID_STATE`, nothing written). Apply re-plans against the store as it is then, so a duplicate added since the preview is still skipped.
4. *Written records* are new hypotheses with new ids: status, evidence, `verifiedAt` and `trusted` from the file are discarded; provenance keeps the original source, ref and capture time with actor `import`; the tag `imported` is added (when under the tag limit), and `importedFrom` keeps the record's id in the file. They reach the model only after the user verifies them on this device.
5. *All or nothing*: the records are written in one IndexedDB transaction (`MemoryStore.createAll`). If any write fails (for example storage full), none is kept, the error says nothing was imported, and the user can approve the same file again.

Requests: `memoryProjects`, `memoryList`, `memoryVerify`, `memoryReject`, `memoryDelete`, `memoryDeleteProject`, `memoryExport`, `memoryCreate`, `memoryRevise`, `memoryImportPreview`, `memoryImportApply` ([types](../src/shared/types/memoryMessages.ts)); none of them sends anything to a model.

## Privacy and security

* Local only: IndexedDB in the extension origin; no sync or network path. Export is a file the user downloads explicitly; import reads a file the user picks, and writes only after the user approves its preview.
* Off by default; when off, nothing from memory is sent to the model (tested at unit, integration and E2E level).
* No credentials: token-shaped text is refused at the write path.
* Provenance `ref` is a local identifier; do not store private URLs or conversation links in it.
* Memory does not bypass approval, consent or domain policy: it can only add data to a prompt when enabled.

## Not yet done

* Automatic capture of procedures from workflow runs or research (records other than task outcomes are written by the user, or kept from helper results).
