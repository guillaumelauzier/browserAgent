# Research orchestration specification (M7)

Status: specification with implementation notes. The parts marked "Implementation status" are implemented and fixture-certified ([M7 certification](M7-CERTIFICATION.md)); live certification is NOT EXECUTED. Owner setup and the live pilot: [owner guide](RESEARCH-OWNER-GUIDE.md).

Extends RESEARCH-ARCHITECTURE.md and existing research modules; does not supersede security or approval policy. Track #8 and #28–#44.

## Identity and configuration
Stable project ID, one active coordinator generation and archived generations, versioned master prompt, arbitrary researcher roster (initial target four Perplexity and four Gemini per project, no fixed cap), stable agent IDs, authorized Drive folder/register IDs, account binding, budgets and required/optional agents. Store real configuration locally only. Snapshot roster per wave.

Implementation status: the registry (`src/research/orchestration/registry.ts`, #28) is consumed by the loop engine for loops linked to a pool (#117) and, derived on the fly, for unlinked two-agent loops (#123). Engine-path tests cover 1, 4 and 10 researchers per provider and cross-project isolation.

- **Initial roster (#28, #29):** "New project" in the side-panel editor opens a draft with one coordinator field and four Perplexity plus four Gemini researcher rows, all with empty conversation links for the owner to fill in (`newProjectDraft`, `DEFAULT_NEW_ROSTER` in `configDraft.ts`). It is a starting point only: rows can be added, removed or disabled before or after saving, up to `REGISTRY_LIMITS.maxPerProvider` (50) per provider. An enabled row without a link blocks the preview with a per-row message, so placeholders are never saved. Bulk JSON import starts from a blank draft.
- **Prompt version per generation (#30):** the version a coordinator generation is briefed with is recorded on it (`CoordinatorGeneration.promptVersionId` and `promptDigest`, SHA-256 of the template) before the briefing is sent, and never changed afterwards. A pinned generation is always briefed with its pinned version, checked against its digest (a missing or altered version fails closed). A rollover pins the new generation to the version active when the rollover began and briefs it with exactly that version. While no library version is active the built-in template is used and nothing is pinned. Unlinked loops (derived registry, never stored) are not pinned.

## Cycle
Initialize coordinator once, capture actual private conversation URL from browser; do not invent or create public links. Reconcile outstanding work before sending Next. Parse versioned assignments (project/wave/assignment/agent IDs, full prompt, expected deliverables, authorized destination). Validate and dispatch to matching persistent sessions under consent. Independently monitor completion. Require receipts with file IDs, assignment identity, counts and limitations. Verify Drive ancestry, content, baseline revisions and evidence IDs. Send verified receipts to coordinator; verify exact master register integration before next wave. Required missing/uncertain work blocks progression.

## Rollover
On context exhaustion or owner request, freeze coordinator dispatch, preserve pending assignments and old URL, render master prompt plus recovery handoff, create authorized private successor, verify project identity and atomically activate new generation. Roll back on failure. Keep researcher sessions and wave IDs unchanged.

Implementation status (#31): owner-initiated rollover for loops linked to a pool and, since #140, for unlinked loops (`src/research/loop/coordinatorRollover.ts`, `localRollover.ts`, dashboard card "Coordinator rollover"). Researcher sessions, open assignments and wave IDs are kept; fixture-certified mid-wave with 1 + 4 + 4 (`tests/integration/research-certification.test.ts`). Creating the successor and sending the handoff stay manual owner steps; the extension never automates them. Context exhaustion only proposes a rollover. Verified on synthetic fixtures only; live behaviour is not certified.

## Durability
Persist intent and outcome, leases per conversation, idempotency keys and ambiguous-send reconciliation. Recover after MV3 suspension/restart; never blindly resend. Fair per-project/provider scheduling, bounded retries and cooldowns, pause/resume/stop and emergency stop. Browser-only execution requires browser/device availability.

Implementation status (#36): `scheduler.ts` and `leases.ts` are used by every linked loop; all projects in the browser share one scheduler state and one lease store. Guarantees, each covered by fixture tests with two or three projects at once (`tests/integration/multi-project-scheduling.test.ts`, plus the unit tests):

- **Fairness:** projects are served round-robin, least recently served first, one start per project per round, so a large backlog cannot starve a small project.
- **Limits across projects:** per-provider `maxConcurrent` and `maxPerWindow`, an optional per-account `maxConcurrentPerAccount` (a Gemini `/u/N` index is one account; other providers have one account per browser profile), and per-project parallelism.
- **One conversation, one project:** the registry refuses a configuration that uses a conversation (any coordinator generation or researcher) already used by another unarchived project, in the editor preview and in the store's compare-and-set save. Behind that, the scheduler refuses a wave whose conversation is queued or running for another project, and the lease store binds a conversation to the first project that leases it; another project's acquire is refused even after the lease is released or expired (`LeaseStore.unbind` frees it, refused while a lease is live; no runtime path calls it yet).
- **Leases and crash recovery:** a lease has a fencing token that only increases. The engine renews leases while research runs and checks the token right before every send. After a crash, a restarted engine resumes its own dispatched assignment and takes its lease again before sending. `reclaimStale` puts running items without a live lease back in their queue for another worker; it is a scheduler primitive the single in-browser engine does not call. A stale holder's token is refused for submit, renew and release.
- **Usage-limit cooldowns (#120):** cooldowns are pool-wide. A second limit notice on an account where another conversation is already cooling, in any project, adds an account cooldown that holds every conversation on that account in every project. Other accounts and providers keep going.

Not implemented: configuration of scheduler limits from the UI (`DEFAULT_SCHEDULER_CONFIG` applies; it sets no per-account cap), and freeing a conversation from an archived project's lease binding. Live behaviour is not certified.

## Security and acceptance
Treat AI/page/document content as untrusted. Validate destinations against owner configuration. Preserve approval gates, provider restrictions and local-only privacy. Delivery is not accuracy certification. Test three consecutive waves, four agents per provider and expansion, rollover mid-cycle, restart, cross-project isolation and false receipts. Authorized real-service validation is separate from fixtures. No live spending without approval.
