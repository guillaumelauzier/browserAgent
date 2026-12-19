# Multi-agent orchestration (M10, design)

Status: **accepted design (ADR-014) with an executable contract model, durable delegation records, and classified child outcomes with provenance; not yet wired into the runtime.** Issue #11. Nothing here is wired into the extension runtime: the background worker, side panel, research loop and workflow engine are unchanged. The typed contracts, the ADR-014 defaults, a deterministic in-memory simulation and its durable write-ahead log live in `src/agent/multi/` and are covered by `tests/unit/multi-agent-orchestration.test.ts`, `tests/unit/multi-agent-durable-delegation.test.ts` and `tests/unit/multi-agent-child-outcomes.test.ts`. Rollout needs the gates in [Rollout gates](#rollout-gates). Gates 1 (ADR-014), 2 (durable records and restart reconciliation) and 3 (M8 classification of child failures, M9 provenance for child results) are done for the contract model.

Read with [architecture](ARCHITECTURE.md), [AI architecture](AI-ARCHITECTURE.md), [security](SECURITY.md), [workflows](WORKFLOWS.md), [research orchestration](RESEARCH-ORCHESTRATION.md) and the [M7 integration contract](M7-INTEGRATION-CONTRACT.md).

## Goal and non-goals

M10 lets one user task be split between specialized agents, for example a coordinator that delegates read-only extraction to one agent and a single spreadsheet write to another. It must not create a second orchestration engine (M7 contract, "Parallel implementation boundary"), widen what the user approved, or weaken any existing gate.

Non-goals for this design slice: model routing, parallel browser automation in production, cross-device agents, and any new provider or network access.

## Existing source this builds on

| Concern | Existing module | How M10 reuses it |
|---|---|---|
| Single-agent loop | `src/agent/orchestrator/ExecutionOrchestrator.ts` | Each agent in the tree is one orchestrator task; M10 adds a parent/child relation, not a new loop. |
| Tab ownership, budgets | `src/agent/orchestrator/taskGuards.ts` (#20) | A child's `tabs` and budget are carved out of the parent's; `checkRunBudget` semantics (check before the next action, pause on exhaustion) are kept. |
| Allowed sites | `checkAllowedDomains` / workflow `allowedDomains` (M5) | Same pattern syntax (`domainMatches`); a child's `domains` must be covered by its parent's. |
| Approval and policy | `src/security/approval`, `src/security/policy` | Unchanged and still per action. A grant only narrows; it never pre-approves. |
| Durable intent | `src/workflows/checkpoints.ts` (#19) | Delegation, lease and action intents are logged before they take effect (write-ahead), as checkpoints are. |
| Research concurrency | `src/research/adapters/SessionGate.ts`, `src/research/loop/isolation.ts` | Conversations become lease resources (`conv:<opaque-ref>`); the "one unfinished project per conversation" rule is the same single-holder rule. |
| Provider capability evidence | `src/research/loop/capabilities.ts` (#41) | Unchanged; a capability blocked by evidence is never re-enabled by delegation. |

## Roles and capability contracts

Types: `src/agent/multi/types.ts`. Checks: `src/agent/multi/capabilities.ts`.

An **AgentRole** is a named upper bound (`grant`) plus a child-failure policy. A **CapabilityGrant** has these axes, each an upper bound:

| Axis | Meaning | Narrowing rule |
|---|---|---|
| `tools` | Browser tools (`ActionType`) the agent may call | subset |
| `effects` | `read`, `browser.write`, `external.write`, `spend` | subset; `external.write` and `spend` still require the existing approvals |
| `domains` | Site patterns; `undefined` = no extra restriction, `[]` = none | every child pattern covered by a parent pattern; a child cannot drop a restriction its parent has |
| `tabs` | Tabs it may lease | subset |
| `resources` | Other lease keys (`sheet:…`, `conv:…`) | subset |
| `executionMode` | `assisted` < `supervised` < `autonomous` | never more autonomous |
| `maxDelegationDepth` | Further levels it may delegate | at most parent − 1 |
| `maxChildren` | Simultaneous children | at most parent's |

`checkDelegatedGrant(parent, child)` validates the child grant structurally, then reports **every** axis the child would expand (refusal `PERMISSION_EXPANSION`). The role then narrows the accepted grant further (`intersectGrants`). The root grant is what the user granted for the task, capped by the root role. No path can produce a grant wider than the parent's; the tree-wide oracle `checkInvariants` verifies this transitively.

### ADR-014 defaults (D1–D6)

`src/agent/multi/defaults.ts` encodes the accepted decisions as constants. `adr014Roles(scope)` cuts the four roles from what the user granted for the task (`TaskScope`), so no role holds anything the user did not grant, and none holds `spend`.

| Role | Grant (upper bound) | Own use | If it fails as a child (D2) | Priority (D5) |
|---|---|---|---|---|
| coordinator | the task scope; `maxDelegationDepth` 2, `maxChildren` 3 | read tools and `read` only (`self`); it holds write tools and effects only to delegate them | parent's policy (`escalate`) | 0 |
| reader | read tools, `read`, scope tabs and sites, no resources | whole grant | `escalate`; `fail` when delegated with `required: true` | 1 |
| writer | read and write tools, `read`/`browser.write`/`external.write`, non-`conv` resources; at most `supervised` | whole grant; at most **one** resource, and one live writer per resource (`exclusiveResources`) | `escalate` | 3 |
| researcher | as writer, `conv:` resources only; at most `supervised` | at most one conversation, one live researcher per conversation | `escalate` | 2 |

- D3: `ADR014_LIMITS` = depth 2 below the root, 3 children, 1 writer per resource. A sub-coordinator at depth 1 can delegate one more level.
- D4: `ADR014_LEASE_TTL_MS` = tab 60 000 ms, sheet 120 000 ms (maximum TTL per acquisition, renewable under the same fence). `conv` is absent, so conversation leases are refused (`NOT_GRANTED`) until the M7 per-conversation lease (#36) defines them.
- D5: a role with `priority` overrides the priority in any lease request; ties break on depth, then id. A model or page cannot raise priority.
- D6: `ADR014_BUDGET_DIMENSIONS` = `actions`, `modelCalls`, `activeMs`.

The simulation enforces the new role fields (`self`, `asChild`, `maxResources`, `exclusiveResources`, `priority`) and the TTL table (`SimulationOptions.leaseTtlMs`); `checkInvariants` also checks resource counts and exclusive holders.

## Delegation graph

A delegation **tree** per user task (no cycles, no shared children). Agent ids are opaque and stable (never array positions, as required by the M7 contract). Delegation is refused (`DELEGATION_LIMIT`) when the parent is not `running`, has no depth left or already has `maxChildren` live children. Results flow back up as claims; the parent's verification step (existing `ResultVerifier`) remains the authority. A child's output is untrusted input to its parent, like page content.

## Budgets

`src/agent/multi/budget.ts`. Dimensions mirror `AgentLimits`: `actions`, `modelCalls`, `activeMs`.

- Creating a child **reserves** its budget from the parent's remaining budget; a request larger than what is left is refused (`BUDGET_EXCEEDED`).
- An agent's own actions are charged to its `spent`; an action that does not fit is refused before it happens, as `checkRunBudget` does today.
- When a child ends, its whole subtree's consumption is charged to the parent (`childSpent`) and the rest of its grant is released.
- Ledger identity per agent: `granted = spent + reserved + childSpent + remaining`, `remaining ≥ 0`.
- Conservation per tree: `root.granted = Σ spent(all agents) + Σ remaining(root and live agents)`. Budget is never created or lost by delegation, failure or cancellation.

Token and money budgets are deliberately not modelled: providers do not always report usage, and cost must not be inferred without pricing (AI architecture). They can be added as further dimensions once M8 reports usage reliably.

## Leases, concurrency and conflict arbitration

`src/agent/multi/leases.ts`. Every shared resource (tab, sheet range, research conversation) is held through a lease.

- One live holder per resource. A live lease is **never pre-empted**, even by a higher priority request (`LEASE_CONFLICT`). The holder can renew it under the same fence.
- A lease is expired once `now ≥ expiresAt`. Time comes only from an injected clock.
- Each acquisition issues a **fence** strictly greater than any earlier one for that resource. Every non-read action names the leased resource and its fence; a lease the agent no longer holds (`LEASE_NOT_HELD`) or an old fence (`STALE_FENCE`) is refused, so a slow agent cannot write to a resource someone else now owns.
- An agent may only lease resources in its grant (`NOT_GRANTED`).
- Simultaneous requests are **arbitrated** in a total order: priority (descending), depth (ascending, nearer the root first), agent id (lexicographic). The result is independent of arrival order (tested over all permutations).
- An ending agent releases all its leases.

In a runtime, an uncertain external write after lease expiry follows the existing rule: the step becomes uncertain and a person decides; it is never blindly retried with a new fence.

## Failure propagation and cancellation

`src/agent/multi/simulation.ts`.

- A failed agent first cancels its own live descendants, then is marked `failed` with a `failureCause` chain (originating agent first).
- Its parent applies its role's `onChildFailure` policy:
  - `fail`: the parent fails too (cancelling its other children) and the failure keeps propagating;
  - `escalate`: the parent pauses in `awaiting_user` (existing "ask the user" boundary); siblings keep running; the paused parent can neither act nor delegate until the user resumes it.
- **Cancellation cascades** deepest first: every live descendant is cancelled before its parent, leases are released and budgets settled.
- An agent cannot complete while it has live children (`CHILDREN_ACTIVE`); terminal agents refuse every command (`AGENT_TERMINAL`).

### Classified child failures (gate 3)

`src/agent/multi/childOutcomes.ts`; applied by the simulation. A child reports a failure as `fail { failure }` with its M8 classification from `classifyActionResult` or `classifyProviderError` (`src/agent/recovery/failureTaxonomy.ts`, [recovery](RECOVERY.md)).

The parent does not take the report on trust:
- the tier is looked up from the class (`recoveryTierOf`);
- `uncertain_effect` always means a possible effect;
- a possible effect is never retry-safe;
- an unknown class or malformed code is refused (`INVALID_INPUT`) and changes nothing.

ADR-014 D2 is then applied to the classified failure (`childFailureDisposition`). The rules are checked in this order:

| Disposition | When | What happens |
|---|---|---|
| `uncertain` | effect `possible` (`uncertain_effect`) | Never retried and never failed. The child pauses (`awaiting_user`). Every resource it holds a lease on, or was granted, is quarantined at its current fence (an uncertain record, as in gate 2). The parent pauses whatever the role policy. A person resolves it with `resolveUncertain`. |
| `denied` | `policy`, `permission`, `user_decision`, `stale_approval` | Never retried. The child fails and the parent applies the role policy. That parent cannot delegate the same task again (`NOT_RETRYABLE`). |
| `retry` | deterministic tier (`transient`, `navigation`), retry-safe, no effect, fewer than M8 `maxRetries` (2) retries so far, and at least one action left in the child's own budget | The child keeps running and retries within its budget (`child_retry` event). The parent is not involved. |
| `role_policy` | everything else: replannable classes, escalation-tier and provider classes, exhausted retries or budget | The child fails. The parent applies D2 for the child's role: required reader → `fail`; others → `escalate`. |

Related rules:
- A delegation can carry a code-assigned `task` label. A task is delegated to at most one live child at a time (`DELEGATION_LIMIT`). After a denied or uncertain outcome, the same parent cannot delegate that task again (`NOT_RETRYABLE`). The user can still start new work.
- An unclassified `fail` keeps the gate 1 behaviour, which is the same as `role_policy` for class `internal`.
- `SimulationOptions.maxChildRetries` overrides the retry limit.

### Child results and provenance (gate 3)

A child returns a result to its parent with `report { result: { id, kind, title, content, evidenceRefs } }`.

The result is stored as an M9 memory record built by `createRecord` (`src/storage/memory/records.ts`):
- it is always a `hypothesis`;
- its `projectId` is the tree's root id, so one tree's results are kept apart from another's;
- M9 validation applies: length limits, and anything credential-shaped is refused.

Its provenance (`ChildResultProvenance`) extends M9 `MemoryProvenance` with these fields, fixed when the result is reported:

| Field | Value |
|---|---|
| `source` | `agent` |
| `actor` / `childId` | the child |
| `ref` / `task` | the delegated task |
| `capturedAt` | the clock time of the report |
| `roleId` | the child's role |
| `recipient` | the child's parent |
| `evidenceRefs` | the local ids the child offers as support |
| `verified` | always `false` |

A child cannot claim its result is verified; any such field is ignored. `toMemoryProvenance` and `toNewMemoryRecord` hand the result to the M9 store unchanged.

Only the recipient, while running, may act on the result:
- `verifyResult` records M9 verification evidence through `verifyRecord`. The evidence must be observed between the report and now, and must be sufficient for the kind; for example, a citation alone never verifies a procedure (`UNVERIFIED`).
- `rejectResult` rejects it.
- `promote` relies on it. Promotion is refused unless `isTrusted` holds (`UNVERIFIED`).

The reporting child, its siblings and its grandparent are refused (`NOT_GRANTED`).

These are ordinary logged commands, so `DurableDelegation` persists them and replay reproduces results, verification and promotion exactly. They are internal commands: if one is interrupted by a restart, it is abandoned (not applied), so an interrupted report leaves no result and an interrupted promotion leaves the result unpromoted.

## Determinism, durability and replay

Every command is validated by deterministic code, never by a model. The simulation appends each command to its log **before** applying it and records the outcome after (write-ahead, like workflow checkpoints). A refused command changes no state. `MultiAgentSimulation.replay(roles, log, startAt, options)` rebuilds identical agents, leases, quarantines and events and throws if any recorded outcome, sequence number or clock diverges.

### Durable delegation records and restart reconciliation (gate 2)

`src/agent/multi/durableLog.ts` persists the log; `src/agent/multi/reconcile.ts` reconciles it. Not wired into the runtime.

- **Storage.** Its own IndexedDB database, `browser-intelligence-agent-delegation` v1, with one `entries` store (key `<logId>:<seq>`, index `logId`), following the memory store's separate-database pattern. The main task/research schema is unchanged. Each record carries `schemaVersion` 1; a newer record is refused rather than misread. Entries are added, never overwritten; an outcome is written only onto an entry without one, checked in the same transaction, and a commit with any conflict aborts entirely.
- **Write-ahead.** `DurableDelegation.dispatch` saves the intent (`seq`, clock, command) before applying it and the outcome after. One command at a time. If the outcome cannot be saved, the instance refuses further commands until the log is reopened.
- **Reconciliation on reopen** (`DurableDelegation.open` → `reconcileLog`). Settled entries are replayed and must match. An entry with an intent and no outcome is **never retried**:
  - An external-effect command (`createRoot`, `delegate`, `acquire`, `arbitrate`, `act`) is re-validated. Validation is deterministic and runs before any effect, so if it refuses now, it was refused then (`refused`). Otherwise it is recorded as **`uncertain`**: it is applied conservatively (the child exists, the lease fence is consumed, the cost is charged), every agent it touched is paused (`awaiting_user`), and every resource it touched is **quarantined**. A quarantined resource cannot be leased or renewed, so no new fence is issued while the holder's write is uncertain, even after the lease expires or the holder is cancelled.
  - An internal command (`tick`, `release`, `complete`, `fail`, `cancel`, `resume`, `restart`, `resolveUncertain`) changed nothing outside the extension; it is recorded as `abandoned` and not applied.
  - Then a `restart` command pauses every agent still running. Nothing continues until the user resumes it.
  - Reconciliation is idempotent; its outcomes and the `restart` entry are saved before the log is used again.
- **User decision.** `resume` is refused (`UNCERTAIN_PENDING`) for an agent with an unresolved uncertain command. `resolveUncertain { seq, decision }` lifts the quarantine and either continues (the agents it paused resume) or stops (their subtrees are cancelled, budgets returned). The next lease then gets a strictly higher fence.
- **Invariants.** `checkInvariants` adds: agents with an unresolved uncertain command are not running; a quarantined resource's fence has not moved; every quarantine belongs to an open uncertain record. Resolving one record keeps the hold if another open record covers the same resource.
- **Gate 3 invariants.**
  - Every recorded failure's tier matches its class, and a possible effect is always `uncertain`.
  - Denials are always `denied`; a retry is always deterministic and retry-safe, and retries stay within the limit.
  - `denied` and `role_policy` failures leave the agent `failed`.
  - No task is held by two live siblings, and none is delegated again after a denied or uncertain outcome.
  - Every result's provenance matches its child, role, task, parent and tree and says `verified: false`.
  - A verified result has sufficient current evidence observed after the report, and a promoted result is verified.

## Evaluation and fault injection

`tests/unit/multi-agent-orchestration.test.ts` (synthetic fixtures only):

| Invariant | Positive and negative evidence |
|---|---|
| No child expands permissions | subset accepted; each of 10 expansion axes refused; malformed grants refused; refused delegation leaves state unchanged; role narrowing |
| Budgets conserved | reservation, overspend refusal, unused budget returned, subtree charging, conservation after failure and cancellation |
| Leases and arbitration deterministic | single holder, no pre-emption, expiry boundary, renew keeps fence, stale fence refused, writes require a lease, all 24 arrival orders give one outcome, tie-breaking |
| Failure propagates, cancellation cascades | `fail` chain to root with siblings cancelled and leases released; `escalate` pause and resume; deepest-first cancellation |
| Determinism | log replay reproduces state and events; tampered log detected |
| Oracle itself | corrupted grant, reservation and conservation are detected |
| Fault injection | 5 seeded runs × 400 random commands (delegation with expanding grants, lease contention, stale fences, clock jumps, injected failures and cancellations, resumes); invariants checked after every step; refused commands verified to be side-effect free; final replay matches |

`tests/unit/multi-agent-durable-delegation.test.ts` (fake-indexeddb, synthetic fixtures):

| Case | Evidence |
|---|---|
| ADR-014 constants | values for D1–D6; every role valid and within the root grant via `checkDelegatedGrant`; no `spend`; writers at most `supervised`; coordinator cannot write itself |
| D2–D5 in the simulation | required reader fails the coordinator, others escalate; depth 2, 3 children, one writer per resource and one resource per writer; TTL caps and refused conversation leases; role priority beats request priority, then depth |
| Replay equality | a durable run reopened equals an in-memory replay plus `restart`; reopening twice changes nothing |
| Crash after delegate | child exists paused, budget still reserved, not re-delegated, `resume` refused until resolved; `stop` returns the budget; a refused delegation settles as `refused` |
| Crash after lease | fence 1 consumed, no renewal, no new fence after expiry until resolved; then fence 2 |
| Crash during write | cost charged, writer paused, `act` logged once; after cancel and expiry a new writer cannot lease the sheet until resolved |
| Internal command | interrupted `tick` abandoned, clock unchanged |
| Store | no outcome overwrite, atomic commits, duplicate keys refused, newer records refused, per-log isolation |
| Seeded crash injection | 5 seeds × 150 commands under ADR-014 roles, crashing after every command: reconciled state satisfies `checkInvariants`, no agent left running, the interrupted command unchanged, replay equal, second reconciliation a no-op |

`tests/unit/multi-agent-child-outcomes.test.ts` (gate 3; fake-indexeddb, synthetic fixtures):

| Case | Evidence |
|---|---|
| Normalization | tier from the class; `uncertain_effect` and possible effects never retry-safe; a reported tier is ignored; malformed reports refused without changing state |
| Disposition table | all 22 M8 classes mapped; retries stop at `maxRetries`, an empty child budget, or `maxChildRetries: 0` |
| M8 integration | classifications straight from `classifyActionResult` (timeout of a non-idempotent click → uncertain; of a snapshot → retry; approval rejected → denied) |
| Class × role | 22 classes × 5 child cases (reader, required reader, writer, researcher, sub-coordinator): child and parent status, sibling cancelled only when the failure propagates, uncertain records and quarantine, `NOT_RETRYABLE` re-delegation after denied or uncertain outcomes |
| Uncertain write | lease fence held through expiry until a person resolves it; then fence 2 |
| Provenance | every field; a child's `verified: true` claim ignored; M9 `createRecord` accepts `toNewMemoryRecord` |
| Verification and promotion | only the recipient; empty, early, future or (for procedures) citation-only evidence refused; rejected results cannot be verified or promoted; no double promotion |
| Durability | classified failures and results replay exactly after reopen; interrupted report, verification, promotion and uncertain failure are abandoned |
| Oracle | forged provenance, unverified promotion, wrong disposition and re-delegated denial detected |
| Fault injection | 5 seeds × 300 random commands with classified failures, reports, verification, promotion and rejection; invariants after every step; refused commands side-effect free; replay equal; every disposition and the gate 3 refusals exercised |

Before rollout, the same oracle must run against the real orchestrator with mock browser and provider fixtures.

## Dependencies on other milestones

| Milestone | Needed from it | Status |
|---|---|---|
| M5 (#4, #18–#20) | Durable checkpoints and uncertain-step reconciliation for each agent; per-task tab ownership and budgets; workflow `allowedDomains` | Partly delivered (engine 5.1, #18–#20); workflow-level budgets and per-domain profiles open |
| M7 (#8, #21–#23, #28–#44) | Stable opaque agent ids, conversation leases, fair scheduling and ambiguous-send reconciliation (#36/#39); researcher roles must map onto this lease and grant model rather than fork it | Initial loop delivered; expanded contract open |
| M8 (#9) | Deterministic failure taxonomy that decides when a child is `failed` versus retried; reliable usage reporting for model-call/token budgets | Taxonomy used by gate 3 (`FAILURE_CLASSES`, `recoveryTierOf` exported additively); usage reporting open |
| M9 (#10) | Verified versus hypothetical records so child results are stored with provenance; isolation so one tree cannot read another's memory | Record, provenance and verification rules reused by gate 3; persisting promoted results to the memory store is gate 4 |

## Rollout gates

1. [ADR-014](ARCHITECTURE-DECISIONS.md#adr-014--specialized-agent-delegation-m10) accepted by the owner, with decisions D1–D6 (roles, failure policies, delegation limits, lease TTLs, priority source, budget dimensions) recorded in #11. Status: Accepted (2026-12-19, defaults as written).
2. M5 checkpoints extended to delegation records; restart reconciliation tests (crash after delegate, after lease, during write) pass. Status: done for the contract model (durable log and reconciliation in `src/agent/multi/`); the runtime must persist through the same module when wired in gate 4.
3. M8 taxonomy wired into `fail` decisions; M9 provenance for child results. Status: done for the contract model (`src/agent/multi/childOutcomes.ts` and the simulation's `fail { failure }`, `report`, `verifyResult`, `rejectResult` and `promote` commands, with invariants). The runtime must report every child failure with its M8 classification, and only promoted results may enter the parent's reasoning as facts, when wired in gate 4.
4. Runtime enforcement reuses `checkDelegatedGrant`, the budget ledger and the lease table unchanged, with `checkInvariants` in tests and audit.
5. UI shows the delegation tree, each agent's grant, budget and leases, and lets the user stop any subtree.
6. Fault-injection and E2E suites with mock providers pass; live use stays behind existing consent and approval; no claim of live certification without owner-authorized runs.

## Known limitations

- Contract model only: durable records and restart reconciliation exist but are not called by the background worker; no browser or provider calls, no UI. Roles are not stored with the log, so a role or TTL change between versions makes replay throw (detected, not silently reinterpreted).
- Single-process clock; distributed leases are out of scope (the extension is one worker).
- Token and money budgets are not modelled.
- Arbitration priority comes from the role when the role defines one (all ADR-014 roles do); custom roles without `priority` still use the request's value.
- Conversation leases (`conv:`) have no TTL until the M7 per-conversation lease (#36) lands.
- Gate 3 limitations:
  - `task` labels are optional in the contract model; gate 4 must assign one to every delegation.
  - `NOT_RETRYABLE` is scoped to the same parent and task label; new work the user starts is not blocked.
  - An interrupted `fail` report is abandoned like any internal command. The child is paused by `restart`, and its own M5 checkpoint reconciles the uncertain step.
  - Promoted results are not yet written to the M9 store.
