# Research architecture

Authoritative detailed design: [RESEARCH](RESEARCH.md); historical implementation evidence: [M6 report](MILESTONE-6-REPORT.md). The background wires SessionRegistry, ResearchProjects, IndexedDbResearchRepository, AssignmentDispatcher, ApiAdapter, ManualAdapter, ResearchOrchestrator and ReportPublisher. Types and delegation parser live in src/research/types.ts and delegation.ts.

```mermaid
flowchart TD
 A[Project and sessions] --> B[Coordinator assignment]
 B --> C[Validated delegation]
 C --> D[Approval]
 D --> E[API or manual relay]
 E --> F[Stored responses]
 F --> G{Round settled?}
 G -->|No| E
 G -->|Yes| K{Required researchers answered?}
 K -->|No: wait for user| E
 K -->|Yes: record barrier| B
 B --> H[Final report]
 H --> I[Confirmed Drive publication]
```

Persist assignment state before dispatch; recover in-flight operations as uncertain. Never silently truncate or resend. Treat responses as untrusted. Round settlement includes skipped assignments, but a project may name required researchers whose complete answer every round needs before hand-off (see [required researcher barrier](#required-researcher-completion-barrier-21)); reports carry their round identity and are verified on Drive by it (see [Drive artifact identity](#drive-artifact-identity-22)). API-first and manual relay remain binding. Real providers, OAuth, source verification and context growth remain open (#5–#8).

## Data contracts and identity

Source: [research types](../src/research/types.ts), [database schema](../src/storage/indexeddb/db.ts).

| Entity | Identity and relationships |
|---|---|
| ResearchSession | id, role, transport, configured URL/API, consent origin |
| ResearchProject | id, coordinatorId, researcherIds, requiredResearcherIds (optional), budget, currentRunId |
| ResearchRun | id, projectId, round, coordinatorAssignmentId, final flag, barrier evidence |
| ResearchAssignment | id, projectId, runId, sessionId, idempotencyKey, attempts |
| ResearchResponse | id, projectId, assignmentId, sessionId, full text, finish reason |
| ResearchArtifact | id, projectId, runId, round, assignmentId (coordinator turn), report markdown and publication attempts |
| ReportPublication | key, state, account, fileId, identity, verification, verified flag |

The artifact type is still a project-level report, not a round-specific researcher deliverable (researcher deliverables written to Drive are #37). Its identity is explicit (project, run, round, coordinator assignment), never inferred from file names.

## Assignment lifecycle

```mermaid
stateDiagram-v2
 [*] --> pending
 pending --> sending
 sending --> completed
 sending --> incomplete
 sending --> uncertain
 sending --> failed
 sending --> needs_user
 pending --> skipped
```

Diagram summarizes outcome classes, not every allowed transition. Consult AssignmentDispatcher for exact transitions. Only completed and skipped are settled; for required researchers the stricter barrier below also applies. Manual relay requires the user; official APIs do not imply access to consumer chat histories.

## Proposed M7 acceptance contract

Bind every required deliverable to project, run, assignment and session IDs. Verify destination, file identity, provenance and current-round membership; reject stale or mismatched artifacts. Persist verification evidence before advancing. Missing, incomplete or uncertain required work blocks progression until resolved or explicitly waived by the user. Preserve coordinator context and raw responses; no silent truncation. Test restart between dispatch, response, publication and verification. Track #21–#23.

## Required researcher completion barrier (#21)

Source: [barrier.ts](../src/research/barrier.ts), [ResearchOrchestrator](../src/research/ResearchOrchestrator.ts). Tests: [unit](../tests/unit/research-barrier.test.ts), [orchestrator](../tests/integration/research-orchestrator.test.ts).

Before #21 a round was handed to the coordinator as soon as every research assignment was `completed` or `skipped` (`collecting()`), so skipping every request, or a coordinator that left a researcher out, still advanced the project. A project can now name `requiredResearcherIds` (a subset of its researchers, chosen in the project form; absent on older projects, which keep the old behaviour):

| Point | Rule |
|---|---|
| Start | Refused while a required researcher is disabled, deleted or no longer a researcher. |
| Delegation | A round that gives a required researcher no request is unusable: the coordinator is asked to correct it (counted correction), and nothing from it is sent. A `done` reply is refused until some earlier round has passed the barrier. |
| Disabled mid-project | The coordinator's reply is kept and not parsed; the project waits (`blockedReason`). After re-enabling, pause and resume re-evaluates it without asking the coordinator again. |
| Approval and skip | Skipping every remaining request of a required researcher is refused; optional researchers can still be skipped. |
| Hand-off | Each required researcher needs one `completed` assignment in this run whose response has the same project, assignment and session id and finished `stop` or `manual`. Cut-off, uncertain, failed, needs-user, skipped or mismatched answers hold the round with an explanation in `blockedReason`. Nothing is re-sent automatically; the user pastes or confirms a resend. |
| Evidence | The run stores `barrier: { required, answeredBy, satisfiedAt }` when it is handed off. |

Limitations: no waiver other than stopping the project; re-enabling a session does not wake the project by itself (pause and resume); the barrier does not cover the final report round, which has no research.

## Drive artifact identity (#22)

Source: [artifactIdentity.ts](../src/research/artifactIdentity.ts), [ReportPublisher](../src/research/ReportPublisher.ts), [DriveClient](../src/integrations/google-drive/DriveClient.ts). Tests: [unit](../tests/unit/research-artifact-identity.test.ts), [publisher](../tests/integration/research-publish.test.ts).

Before #22 an upload carried only a random `biaPublishKey`; read-back checked `getFile(id).id === id`, and `check` took the first file found by key. A report now records the run, round and coordinator assignment that wrote it, and every upload is labelled with app properties `biaPublishKey`, `biaProject`, `biaArtifact`, `biaRun`, `biaRound`, `biaAssignment` (private to the extension under `drive.file`). Drive reads request `appProperties`.

* Before upload (preview and again at confirmation): the report must belong to a run of its project that is completed with the coordinator's report, written by the named coordinator assignment, with the same round number, and no newer report may exist for the project. Otherwise nothing is uploaded.
* After upload and on `check`: the file is matched by key and identity. `verified`: exactly one file, all labels match. `duplicate`: several files carry the key; the upload counts as published but unverified, nothing is deleted. `unlabelled`: labels not returned; published but unverified. `wrong_project`, `wrong_artifact`, `stale_round`, `wrong_assignment`: the file is not adopted, the publication is `failed` and the user may publish again (after confirmation, never automatically). `missing`: as before.
* The verdict is stored on the publication (`verification`) and in the audit entry; the audit outcome is `failed` verification for an identity mismatch.

Reports saved before #22 have no identity: they are uploaded with the key only and verified by key. Researcher deliverables in Drive and independent content checks remain #37.

## Coordinator context across rounds (#23)

Source: [`context.ts`](../src/research/context.ts), [`AssignmentDispatcher`](../src/research/AssignmentDispatcher.ts).

Behaviour before #23 (evidence): API turns replayed the session's completed exchanges from storage, ordered by the assignment's mutable `updatedAt`; manual relays sent the instructions only with the very first message and afterwards only the new request, assuming the web chat held everything. A coordinator moved from API to manual relay, or given a new conversation URL, therefore received round N's hand-off without rounds 1…N-1, silently.

Now:

* Replay order is by round, then by when each answer arrived; touching a record no longer reorders the conversation.
* Every stored answer records where it was obtained (`ResearchResponse.via`: transport and, for manual relay, the conversation URL).
* A manual relay into a chat that has not seen some earlier exchanges carries them in full, oldest first, inside `<earlier_exchange>` blocks (markers in replayed text are escaped), before the new request. The instructions are added when the chat has seen nothing of the project. The UI says how many exchanges were included. Nothing is shortened or dropped.
* A chat that holds an exchange is assumed to hold everything before it (the relay text that produced it carried what was missing), so a recap is not repeated.
* Answers stored before #23 have no `via` and are treated as seen by the current chat (previous behaviour).

Limits: if the user types a request into the chat instead of pasting the relay text, the chat may lack context the extension believes it has. Context size is unchanged: long projects can still exceed a model's context window and fail visibly (MILESTONE-6-REPORT §5.1). The M7 ChatGPT loop (`src/research/loop`) and coordinator rollover (#31) are not covered.
