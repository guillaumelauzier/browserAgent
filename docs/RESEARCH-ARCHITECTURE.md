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
 G -->|Yes| B
 B --> H[Final report]
 H --> I[Confirmed Drive publication]
```

Persist assignment state before dispatch; recover in-flight operations as uncertain. Never silently truncate or resend. Treat responses as untrusted. Existing round settlement includes skipped assignments; M7 must explicitly define required researchers and verify current-round artifacts before advancing. API-first and manual relay remain binding. Real providers, OAuth, source verification and context growth remain open (#5–#8).

## Data contracts and identity

Source: [research types](../src/research/types.ts), [database schema](../src/storage/indexeddb/db.ts).

| Entity | Identity and relationships |
|---|---|
| ResearchSession | id, role, transport, configured URL/API, consent origin |
| ResearchProject | id, coordinatorId, researcherIds, budget, currentRunId |
| ResearchRun | id, projectId, round, coordinatorAssignmentId, final flag |
| ResearchAssignment | id, projectId, runId, sessionId, idempotencyKey, attempts |
| ResearchResponse | id, projectId, assignmentId, sessionId, full text, finish reason |
| ResearchArtifact | id, projectId, report markdown and publication attempts |
| ReportPublication | key, state, account, fileId, verified flag |

Existing artifact type is a project-level report, not a round-specific researcher deliverable. M7 must introduce an explicit relationship and verification contract rather than infer identity from filenames.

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

Diagram summarizes outcome classes, not every allowed transition. Consult AssignmentDispatcher for exact transitions. Only completed and skipped are settled in current orchestration; required-researcher semantics are a proposed stricter gate. Manual relay requires the user; official APIs do not imply access to consumer chat histories.

## Proposed M7 acceptance contract

Bind every required deliverable to project, run, assignment and session IDs. Verify destination, file identity, provenance and current-round membership; reject stale or mismatched artifacts. Persist verification evidence before advancing. Missing, incomplete or uncertain required work blocks progression until resolved or explicitly waived by the user. Preserve coordinator context and raw responses; no silent truncation. Test restart between dispatch, response, publication and verification. Track #21–#23.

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
