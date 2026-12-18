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

Preserve existing records and identifiers, test upgrade from every supported version, handle blocked connections, validate cascade deletion and interruption recovery. Retention, export, deletion and provenance for future memory are proposed requirements (#10), not existing guarantees. See [security](SECURITY.md) and [testing](TESTING.md).
