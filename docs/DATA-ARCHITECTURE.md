# Data architecture

Source: [IndexedDB schema](../src/storage/indexeddb/db.ts), [agent types](../src/agent/types.ts), [research types](../src/research/types.ts).

| Migration | Stores |
|---|---|
| v1 | audit, tasks, checkpoints, workflows |
| v2 | jobs, tables |
| v3 | researchProjects, researchRuns, researchAssignments, researchResponses, researchArtifacts |
| v4 | loopProjects, loopRounds, loopAssignments, loopTurns, loopEvents |

Audit has timestamp and executionId indexes; checkpoints have taskId; research child stores have projectId. Workflow store existence does not establish a working workflow engine.

Workflow records reuse the v1 stores without a migration ([workflow types](../src/workflows/types.ts)):
* `workflows` holds published definitions keyed `${workflowId}@${version}`; records are immutable (added, never overwritten) and re-validated when read.
* `checkpoints` holds each workflow run as `run:${runId}` and its step checkpoints as `${runId}:${seq}` (zero-padded), all with `taskId = runId`, so the `taskId` index returns, and deletes, a run's records. A run update and its checkpoints commit in one transaction; checkpoint ids come from the next sequence number and are added, so a concurrent writer's commit fails as a whole.

Database opens close on versionchange; blocked opens reject. Await transaction completion, not merely individual request success.

Settings and provider configuration use Chrome local storage; Google tokens are session-scoped according to existing security documentation. Pending approvals are volatile. Task inFlight and research sending records are durable recovery boundaries. Do not persist credentials in task logs or research artifacts.

QA journey runs (#349) use a separate database, `browser-intelligence-agent-qa-journeys` v2 ([store](../src/qa/journeys/store.ts)). `runs`, keyed by run id: the definition with its test data, the step about to act, and the report; the last 20 are kept. `definitions`, keyed by project, journey id and version: what the owner saved, removed with the project.

## Migration requirements

Preserve existing records and identifiers, test upgrade from every supported version, handle blocked connections, validate cascade deletion and interruption recovery. Project memory (#10) uses a separate database, `browser-intelligence-agent-memory` v1 (`records` store, `projectId` index), with record-level schema versions, provenance, retention and deletion; see [memory](MEMORY.md). Multi-agent delegation records (#11, not yet wired into the runtime) use another separate database, `browser-intelligence-agent-delegation` v1 (`entries` store, `logId` index, record `schemaVersion`), append-only with write-once outcomes; see [multi-agent orchestration](MULTI-AGENT-ORCHESTRATION.md#durable-delegation-records-and-restart-reconciliation-gate-2). QA runs and the owner's notes on findings (#355) use `browser-intelligence-agent-qa` v1 (`runs` with a `fingerprints` index, `records`, `annotations`); see [QA reports](QA-REPORTS.md#storage). Links between findings and GitHub issues, and posts whose outcome is open (#356), use `browser-intelligence-agent-qa-issues` v1 (`issues`, by fingerprint); see [GitHub issues](QA-GITHUB-ISSUES.md#storage). The candidate profile (#342) uses `browser-intelligence-agent-candidate` v1 (`profiles`; `facts`, `attachments` and `drafts` keyed by `[profileId, id]`); see [candidate profile](CANDIDATE-PROFILE.md). Project profiles and run plans (#344) use a separate database, `browser-intelligence-agent-projects` v1 (`profiles`, `plans` with a `projectId` index, `meta`), with a `schemaVersion` per record; a record from a newer version blocks every decision; see [projects](PROJECTS.md). Capability runs (#370) keep their item records in `browser-intelligence-agent-item-runs` and their settings in `chrome.storage.local`; see [run panel](RUN-PANEL.md). Memory export is a user-initiated local JSON download (Settings → Memory). See [security](SECURITY.md) and [testing](TESTING.md).

QA retests (#357) use `browser-intelligence-agent-qa-retests` v1: `projects`, `conditions` (by run), `runs` and `history` (index `projectKey`) and `state`. History entries are added, never replaced; a run is claimed and closed in one transaction each. See [QA retests](QA-RETESTS.md#storage).

The connections import (#358) also uses its own database, `browser-intelligence-agent-connections` v1 (`imports`, `rows`, `jobs`, `written`; [store](../src/crm/connections/importStore.ts)): approved rows until their outcome is known, the sync job being worked on, and which columns were filled under a keyed hash. CRM deletion, retention and wipe reach it; see [CRM](CRM.md#connections-export-import).

## Additive record fields (no migration)

Optional fields added to stored records without a schema version change. Older records simply lack them; code treats a missing field as its default.

| Record | Field | Meaning | Issue |
|---|---|---|---|
| `CrmState` (`crm` key) | `suppressed?` | Keyed hashes of contacts the owner skipped or deleted, so an import does not bring them back. | #358 |
| `ContactCapture` (`crm` key) | `history?` | Up to five local revisions with source, processing basis, timestamps and field names. Previous values are not copied. The owner can delete the history with the contact and each revision expires independently. | #70 |
| `JobRecord` | `columnDrift?` | Header-row mismatch detected before a write; the job stays paused until a remap or matching headers clear it. | #14 |
| `JobRecord` | `setupPending?` | Start-of-run writes (status header, duplicate marks) were blocked; Resume performs them first. | #14 |
| `JobRecord.current` | `manualValues?` | Typed manual values held back by column drift; written on Resume under the confirmed mapping. | #14 |
| `TaskRecord` | `ownedTabs?` | Tabs the task may act on; derived from `tabId` when missing. | #20 |
| `TaskRecord` | `openedTabs?` | Tabs the task opened and has not closed (tab budget). | #20 |
| `TaskRecord` | `activeMs?` | Running time summed over runs (time budget). | #20 |
| `Settings.agent` | `maxModelCallsPerTask`, `maxTabsPerTask`, `maxTaskMinutes` | New limits; stored settings without them get defaults (150, 5, 30) via `mergeSettings`. | #20 |
| `ResearchResponse` | `via?` | Transport (and manual conversation URL) the answer came through; drives context recaps. Missing = treated as seen by the current chat. | #23 |

**Reviewed pool launch:** the optional local `LoopProject.exactPoolLaunch` records the approved linked registry ID/revision, required researcher IDs and optional one-time coordinator preparation. It is stored on the existing project record; older records need no migration. The actual send uses the existing durable round/turn ledger. Pasted legacy proposals are checked, not persisted as executable workflows.

## Run records (CORE-01, #337)

Contracts only: no store exists yet, and no IndexedDB version changes. See
[architecture](ARCHITECTURE.md#run-records-and-verified-outcomes-core-01-337).

* **Versions:** a record names its `schemaVersion`. A build reads the versions it
  lists and refuses any other, so a newer record is never half-read.
* **Older history:** `runFromTask` reads an existing task as a run without
  changing it. The caller names the project, because tasks do not. A completed
  task becomes `executed` at most: it never recorded what its result had to show.
  An unconfirmed click or an interrupted action becomes `uncertain`.
* **Private fields:** the objective, step titles, expected and actual values,
  evidence text, `localRef`, `sha256`, and the project, run and evidence ids.
  Evidence is `private` unless marked `shareable`. Typed text and field values are
  never copied from an action.
* **Export:** only `exportRun` produces a shareable form. A `page_audit` gives
  statuses, checks without their values, and statements whose evidence is all
  shareable. `crm_row`, `application`, `business_record` and `browser_task` give
  counts only.
* **Retention:** `retainUntil` says when a record may be deleted; without it, the
  record is kept until the owner deletes it. No default periods are set and
  nothing deletes automatically yet. Both belong to the store (#345) and are the
  owner's choice.

## Local business ventures (#367, #368)

`businessWorkspaces` in `chrome.storage.local` is a new, versioned store. Existing business observations remain readable, with optional industry and market fields. The store holds venture and company labels, approved public domains, company evidence, selected page dates and change hashes, registry check metadata and human evidence decisions. It stores neither raw pages nor source CSV contents. The extension service worker serializes mutations, and every company operation takes both the venture and company IDs. Deleting a venture removes its local company data; an unknown store version is refused without replacing it.

The separate versioned `businessDirectories` local store holds a venture's market brief, evidence-bound role decisions, and approved account and numeric worksheet bindings. Each write stores its intent before the request. The store records verified cells only after readback and retains uncertain intent across worker restarts. A venture cannot be unlinked or deleted while one of its writes is awaiting reconciliation.
