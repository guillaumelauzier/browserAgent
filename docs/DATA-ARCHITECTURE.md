# Data architecture

Source: [IndexedDB schema](../src/storage/indexeddb/db.ts), [agent types](../src/agent/types.ts), [research types](../src/research/types.ts).

| Migration | Stores |
|---|---|
| v1 | audit, tasks, checkpoints, workflows |
| v2 | jobs, tables |
| v3 | researchProjects, researchRuns, researchAssignments, researchResponses, researchArtifacts |

Audit has timestamp and executionId indexes; checkpoints have taskId; research child stores have projectId. Workflow store existence does not establish a working workflow engine. Database opens close on versionchange; blocked opens reject. Await transaction completion, not merely individual request success.

Settings and provider configuration use Chrome local storage; Google tokens are session-scoped according to existing security documentation. Pending approvals are volatile. Task inFlight and research sending records are durable recovery boundaries. Do not persist credentials in task logs or research artifacts.

## Migration requirements

Preserve existing records and identifiers, test upgrade from every supported version, handle blocked connections, validate cascade deletion and interruption recovery. Retention, export, deletion and provenance for future memory are proposed requirements (#10), not existing guarantees. See [security](SECURITY.md) and [testing](TESTING.md).
