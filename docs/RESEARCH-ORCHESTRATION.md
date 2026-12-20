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

Archived generations are capped at `REGISTRY_LIMITS.maxArchivedGenerations` (200). At the cap, a rollover prunes the oldest archived generations (`archiveGeneration` in `registry.ts`) and counts them in `coordinator.prunedArchived`, a tombstone count, so validation never refuses the activation and rollover never blocks on history. A pruned generation's conversation link is gone from the registry (and so no longer reserved against other projects); unlinked loops prune the same way without keeping the count.

Implementation status (#31): owner-initiated rollover for linked and unlinked loops (`src/research/loop/coordinatorRollover.ts`, dashboard card "Coordinator rollover"), by hand or **automatic after one owner approval per rollover** (owner decision 2026-12-19, `src/research/loop/autoRollover.ts`). After the approval, the extension opens ChatGPT's new chat in a background tab. It checks the session, sends the handoff, captures the successor URL locally, verifies the confirmation and activates by compare-and-set. Failures roll back, and an unclear send is held for the owner. Context exhaustion only proposes a rollover. Researcher sessions, open assignments and wave IDs are kept; the manual path is fixture-certified mid-wave with 1 + 4 + 4 (`tests/integration/research-certification.test.ts`). Verified on synthetic fixtures and mock pages only; live ChatGPT behaviour is not certified.

## Durability
Persist intent and outcome, leases per conversation, idempotency keys and ambiguous-send reconciliation. Recover after MV3 suspension/restart; never blindly resend. Fair per-project/provider scheduling, bounded retries and cooldowns, pause/resume/stop and emergency stop. Browser-only execution requires browser/device availability.

Implementation status (#36): `scheduler.ts` and `leases.ts` are used by every linked loop; all projects in the browser share one scheduler state and one lease store. Guarantees, each covered by fixture tests with two or three projects at once (`tests/integration/multi-project-scheduling.test.ts`, plus the unit tests):

- **Fairness:** projects are served round-robin, least recently served first, one start per project per round, so a large backlog cannot starve a small project.
- **Limits across projects:** per-provider `maxConcurrent` and `maxPerWindow`, an optional per-account `maxConcurrentPerAccount` (a Gemini `/u/N` index is one account; other providers have one account per browser profile), and per-project parallelism.
- **One conversation, one project:** the registry refuses a configuration that uses a conversation (any coordinator generation or researcher) already used by another unarchived project, in the editor preview and in the store's compare-and-set save. Behind that, the scheduler refuses a wave whose conversation is queued or running for another project, and the lease store binds a conversation to the first project that leases it; another project's acquire is refused even after the lease is released or expired (`LeaseStore.unbind` frees it, refused while a lease is live; no runtime path calls it yet).
- **Leases and crash recovery:** a lease has a fencing token that only increases. The engine renews leases while research runs and checks the token right before every send. After a crash, a restarted engine resumes its own dispatched assignment and takes its lease again before sending. `reclaimStale` puts running items without a live lease back in their queue for another worker; it is a scheduler primitive the single in-browser engine does not call. A stale holder's token is refused for submit, renew and release.
- **Usage-limit cooldowns (#120):** cooldowns are pool-wide. A second limit notice on an account where another conversation is already cooling, in any project, adds an account cooldown that holds every conversation on that account in every project. Other accounts and providers keep going.

- **Owner-editable limits (item 63, owner decisions 2026-12-19):** **Settings → Research scheduling** edits the scheduler limits. They are stored in `chrome.storage.local` under `research.schedulerConfig` (`schedulerSettings.ts`), validated against `SCHEDULER_CONFIG_BOUNDS` by `validateSchedulerSettings`, read at worker start-up and applied to the next plan after every change, without a restart. Routes: `orchSchedulerGet`, `orchSchedulerSet`, `orchSchedulerReset`. Defaults (`DEFAULT_SCHEDULER_CONFIG`): 8 researchers per project at once (a full 4+4 wave), 8 Perplexity and 8 Gemini conversations at once shared by every project (extra work queues), 20 starts per provider per hour, no per-account cap, 8 starts per step, `maxActiveProjects` 3 (applied by the engine's project admission, `src/research/loop/projectAdmission.ts`), and the research loop's page-action limits: 4 browser actions (typing, Send) and 8 read-only inspections at once across every project (`chatActionLimiter.ts`), and 1 local model call at once for research-layer callers (`localInferenceLimit.ts`; the loop itself makes none). See [loop performance](RESEARCH-LOOP-PERFORMANCE.md#capacity-limits-and-monitoring-audit-items-62-63-64-69-30).

  | Setting | Field | Default | Minimum | Maximum |
  |---|---|---|---|---|
  | Researchers per project at once | `maxParallelPerProject` | 8 | 1 | 32 |
  | Projects active at once | `maxActiveProjects` | 3 | 1 | 20 |
  | Running at once, per provider (all projects) | `budgets.<provider>.maxConcurrent` | 8 | 1 | 16 |
  | Starts per hour, per provider (all projects) | `budgets.<provider>.maxPerWindow` (window fixed at one hour) | 20 | 1 | 200 |
  | Running at once on one account (optional) | `budgets.<provider>.maxConcurrentPerAccount` | none | 1 | 16, and not above the provider cap |
  | Starts per scheduler step | `maxStartsPerTick` | 8 | 1 | 64 |
  | Browser actions at once (typing, Send; all projects) | `maxConcurrentBrowserActions` | 4 | 1 | 16 |
  | Page inspections at once (read-only; all projects) | `maxConcurrentInspections` | 8 | 1 (not below browser actions) | 32 |
  | Local model calls at once (research layer) | `maxLocalInference` | 1 | 1 | 4 |

  A stored value that is no longer valid falls back to the defaults. Settings never lift a usage-limit hold: cooldowns live in the scheduler state and are checked before any of these limits, whatever the settings say. There are no cooldown settings: a cooldown lasts as long as the provider's notice says, else `DEFAULT_QUOTA_COOLDOWN_MS` (30 min).

Not implemented: freeing a conversation from an archived project's lease binding, and one local-inference limiter shared with the agent's own model calls (Session 01). Live behaviour is not certified.

### "Next": exact mode (owner decision) and the legacy protocol-v2 nonce line

**Owner decision (latest, 2026-12-19):** BrowserAgent sends the coordinator exactly `Next`: no nonce line and no BrowserAgent briefing. This is the new `exact` loop mode, which becomes the default for new projects. It is built in its own change (branch `claude/upbeat-bardeen-5cis0w-exact`) and is **not on main yet**; until it lands, the behaviour described below is what the code does.

**Legacy option: structured protocol v2.** The protocol-v2 mode (`bia.assignments/v2`) keeps its nonce line, and remains available only as an explicit legacy option. In that mode the extension types:

```
Next
[bia nonce n-<16 characters>]
```

The first "Next" a coordinator generation receives in that mode (before it has answered once in `bia.assignments/v2`) is preceded by the briefing (master prompt and roster), with the same nonce tag also at its start so ChatGPT's 500-character view of the message keeps it.

What the nonce line does in the legacy mode:

- **It matches a reply to its round.** The coordinator echoes the nonce in its envelope, and the reply is read only when the last user message carries that round's tag (`readCoordinatorReply`). A reply to anything else (a message the owner typed, an earlier "Next", another wave) is refused as stale instead of being dispatched.
- **It prevents duplicates.** The nonce is written ahead with the round, so after a restart or an uncertain send the engine recognises its own message in the conversation and never sends a second "Next" or dispatches the same wave twice.

How exact mode keeps those guarantees without a nonce is specified with that mode.

### Cut-off coordinator replies (item 25)

A coordinator reply that stops part-way is **incomplete**, not invalid. `detectCutOffReply` (`adapters/chatgpt.ts`) flags a code block that never closes, an assignment envelope whose JSON is still open (or inside a string) when the text ends, ChatGPT's "Continue generating" label reaching the reply text or a notice, and the content side's optional `interrupted` signal. A structure closed by a code fence is malformed instead and gets the usual single correction. For an incomplete reply the engine waits up to `LoopTiming.cutOffWaitMs` (2 minutes) of an unchanged page, then holds the coordinator turn for the owner: "The coordinator's reply was cut off. Ask it to continue in the conversation, then resume." No correction is typed, no partial envelope is parsed, and the extension never presses "Continue generating" itself. Resume reads the page again: a reply that was continued to the end is read normally; one still cut off is held again.

## Security and acceptance
Treat AI/page/document content as untrusted. Validate destinations against owner configuration. Preserve approval gates, provider restrictions and local-only privacy. Delivery is not accuracy certification. Test three consecutive waves, four agents per provider and expansion, rollover mid-cycle, restart, cross-project isolation and false receipts. Authorized real-service validation is separate from fixtures. No live spending without approval.
