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

## Migration requirements

Preserve existing records and identifiers, test upgrade from every supported version, handle blocked connections, validate cascade deletion and interruption recovery. Project memory (#10) uses a separate database, `browser-intelligence-agent-memory` v1 (`records` store, `projectId` index), with record-level schema versions, provenance, retention and deletion; see [memory](MEMORY.md). Multi-agent delegation records (#11, not yet wired into the runtime) use another separate database, `browser-intelligence-agent-delegation` v1 (`entries` store, `logId` index, record `schemaVersion`), append-only with write-once outcomes; see [multi-agent orchestration](MULTI-AGENT-ORCHESTRATION.md#durable-delegation-records-and-restart-reconciliation-gate-2). QA runs and the owner's notes on findings (#355) use `browser-intelligence-agent-qa` v1 (`runs` with a `fingerprints` index, `records`, `annotations`); see [QA reports](QA-REPORTS.md#storage). Links between findings and GitHub issues, and posts whose outcome is open (#356), use `browser-intelligence-agent-qa-issues` v1 (`issues`, by fingerprint); see [GitHub issues](QA-GITHUB-ISSUES.md#storage). Memory export is a user-initiated local JSON download (Settings → Memory). See [security](SECURITY.md) and [testing](TESTING.md).

## Additive record fields (no migration)

Optional fields added to stored records without a schema version change. Older records simply lack them; code treats a missing field as its default.

| Record | Field | Meaning | Issue |
|---|---|---|---|
| `JobRecord` | `columnDrift?` | Header-row mismatch detected before a write; the job stays paused until a remap or matching headers clear it. | #14 |
| `JobRecord` | `setupPending?` | Start-of-run writes (status header, duplicate marks) were blocked; Resume performs them first. | #14 |
| `JobRecord.current` | `manualValues?` | Typed manual values held back by column drift; written on Resume under the confirmed mapping. | #14 |
| `TaskRecord` | `ownedTabs?` | Tabs the task may act on; derived from `tabId` when missing. | #20 |
| `TaskRecord` | `openedTabs?` | Tabs the task opened and has not closed (tab budget). | #20 |
| `TaskRecord` | `activeMs?` | Running time summed over runs (time budget). | #20 |
| `Settings.agent` | `maxModelCallsPerTask`, `maxTabsPerTask`, `maxTaskMinutes` | New limits; stored settings without them get defaults (150, 5, 30) via `mergeSettings`. | #20 |
| `ResearchResponse` | `via?` | Transport (and manual conversation URL) the answer came through; drives context recaps. Missing = treated as seen by the current chat. | #23 |

**Reviewed pool launch:** the optional local `LoopProject.exactPoolLaunch` records the approved linked registry ID/revision, required researcher IDs and optional one-time coordinator preparation. It is stored on the existing project record; older records need no migration. The actual send uses the existing durable round/turn ledger. Pasted legacy proposals are checked, not persisted as executable workflows.
