# Multi-agent orchestration (M10, design)

Status: **accepted design (ADR-014) with an executable contract model, durable delegation records, classified child outcomes with provenance, runtime wiring behind an experimental setting that is off by default, a side panel, and fault-injection and E2E suites (mock providers only).** Issue #11. The typed contracts, the ADR-014 defaults, a deterministic in-memory simulation and its durable write-ahead log live in `src/agent/multi/` and are covered by `tests/unit/multi-agent-orchestration.test.ts`, `tests/unit/multi-agent-durable-delegation.test.ts` and `tests/unit/multi-agent-child-outcomes.test.ts`. Gate 4 wires them into the task orchestrator through `src/agent/multi/DelegationService.ts` when `agent.delegation.enabled` is literally `true` ([Runtime wiring](#runtime-wiring-gate-4)); with the setting off, behaviour is unchanged and the delegation database is never opened. All [rollout gates](#rollout-gates) are done: 1 (ADR-014), 2 (durable records and restart reconciliation), 3 (M8 classification of child failures, M9 provenance for child results), 4 (runtime enforcement), 5 (side panel) and 6 (fault-injection and E2E suites over the runtime, [below](#fault-injection-and-end-to-end-restart-gate-6)). Every result is from mock providers, mock tabs and a local mock model server: **this is not live certification**, and the setting stays experimental and off by default.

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

## Runtime wiring (gate 4)

`src/agent/multi/DelegationService.ts` (policy, durable log, audit) and `src/agent/orchestrator/delegationRuntime.ts` (task-record glue), called through thin hooks in `src/agent/orchestrator/ExecutionOrchestrator.ts`; wired in `extension/background/index.ts`.

**Setting.** `Settings.agent.delegation.enabled`, off unless literally `true` (`SettingsStore.sanitize` drops anything else). Since gate 5 it is a Settings toggle (Agent limits → "Delegate to helper agents (experimental)"); the background `updateSettings` request sets it too. With it off, or with no service wired, no `delegate_task` tool is offered, no task gets a delegation record and the delegation database is never opened (the service opens its store on first use only).

**Coordinator.** A task started (`startTask`) while the setting is on is a coordinator (`TaskRecord.delegation.role = 'coordinator'`; table-job and workflow tasks never are). In act steps it is offered `delegate_task { role: reader | writer, instruction, required? }`. The model chooses only the role, the instruction and `required`; the label, grant, budget, limits, lease TTLs and priorities are code-owned. ADR-014 D1 holds at runtime: a coordinator's own page changes are refused before execution (`NOT_GRANTED`, "use delegate_task with a writer helper"), before and after its tree starts.

**Delegation.** The tree starts at the first delegation (`createRoot`, root grant `adr014RootGrant(scopeForTask(task))`: the task's tabs and allowed sites, read and page-write tools, never `spend`; root budget = what is left of the task's run limits). Each `delegate_task` becomes a `delegate` command persisted through `DurableDelegation` before anything starts:
- Grant: the role's grant on the coordinator's working tab only, no resources, no further delegation. `checkDelegatedGrant`, the role narrowing, D3 limits and the exclusive-holder rule run unchanged in the model.
- Budget: `DELEGATED_CHILD_BUDGET` (20 actions, 40 model calls, 10 minutes) reserved from the coordinator's ledger; more than is left is refused (`BUDGET_EXCEEDED`) and nothing starts.
- Task label: always assigned, `<step>.<role>.<FNV-1a of the normalized instruction>`, so the same work is never held by two live helpers and is not delegated again after a denied or uncertain outcome (`NOT_RETRYABLE`).
- A refusal is returned to the model as a note and logged; nothing starts.

**Helpers.** A helper is an ordinary orchestrator task (`delegation.parentTaskId`): it interprets, plans, decides and acts through the same controller, policy, approvals, verification and recovery. Its execution mode is its grant's (a writer is at most `supervised`, so its plan always waits for the user's approval). The coordinator pauses while its helper runs (one task runs at a time) and resumes when the helper ends; `resume` of a waiting coordinator is refused. Before each action of any agent in a tree, `beforeAction` records it as an `act` command charged to its ledger (1 action); a page change first acquires or renews the agent's lease on `tab:<id>` (D4: 60 s) and presents its fence. A refused action is logged as `REFUSED (<code>)` and never reaches the browser. A helper's model calls and active time are enforced per task against its reserved budget; when one is used up the helper fails (it cannot be raised mid-run).

**Helper failures.** A helper does not ask the user about a classified failure: a possible effect, a policy or approval denial, a permission or budget failure, or recovery running out ends it with the M8 classification from `RecoverySupervisor` (other errors are classified by `classifyHelperError` with the same taxonomy). The coordinator reports it with `fail { failure }` and applies D2: `retry` relaunches the helper within its budget; `uncertain` puts the decision to the user on the coordinator (below) with the tab held at its fence; `denied`/`role_policy` either fail the coordinator (required reader) or ask the user on it. A helper the user stops is cancelled in the tree; stopping a coordinator cancels its subtree and stops its helper tasks.

**Results and memory.** A completed helper reports its summary and remembered values as a result (`report`, an M9 hypothesis with provenance). The coordinator verifies it with `task_outcome` evidence only when every step of the helper passed the result verifier (no step accepted "on the model's evidence only"), then promotes it. Only a promoted result enters the coordinator's context: as `helper_<label>` in VALUES (the untrusted block); the history line names the label only. Helpers' own outcomes are not recorded to memory. When `memory.enabled` is on, a promoted result is also written to the coordinator's site project with its provenance and tag `delegated-result`, as an unverified hypothesis with a 30-day TTL (the M9 trust rule: only the user verifies memory).

**Restart and uncertain commands.** On worker start, `recover()` first reconciles the log of every unfinished tree (`DurableDelegation.open` → `reconcileLog`), then pauses interrupted tasks as before. Each uncertain command is put to the user on the root task as a question (`pending.uncertainSeq`); the tasks it touched stay paused (`resume` is refused with "Needs your decision") and its resources stay quarantined, even after their leases expire. The user answers "continue" or "stop" (or the background route `delegationResolveUncertain { id, seq, decision }`); agents whose task has ended or never started are then cancelled, and the root stays paused until resumed. A log that cannot be saved pauses the task; the tree is reopened, and so reconciled, on next use. `delegationView { id }` returns the tree (agents, grants, remaining budgets, leases, uncertain records, quarantine) for gate 5.

**Audit.** Every applied command is followed by `checkInvariants`; violations are written to the audit log as `actionType: 'delegation'`, `errorCode: 'DELEGATION_INVARIANT'`, redacted with `redactUrlsInText`, and do not stop the user's work. Delegations (applied or refused), uncertain records found on restart and the user's decisions are audited too.

## Side panel (gate 5)

`src/ui/components/agent/DelegationTree.tsx`, shown by `src/ui/pages/AgentPage.tsx` in a "Delegation" card for any task that carries `delegation` (a coordinator or one of its helpers); the Settings toggle is in `src/ui/pages/SettingsPage.tsx`.

- **Toggle.** Off by default, with an explanation of what changes (coordinator, helpers with narrower permissions, one tab, `DELEGATED_CHILD_BUDGET`, same site rules and approvals, writer plans always approved by the user). With it off, tasks carry no `delegation`, `delegationView` returns null and no card is rendered.
- **Tree.** Fed by `delegationView`, reloaded whenever a task of the tree changes. Helpers are nested under their parent. Each agent shows its role, status (and its task's status when it differs), its task's goal, the work label, its grant (effects, execution mode, tabs, sites, delegation limits, tools), its budget per dimension as used / granted / left (and what is reserved for unfinished helpers), and the tab leases it holds with fence and expiry on the tree's clock, plus resources held until an uncertain command is decided. The view gained `granted`, `spent` (ledger, own plus finished subtree) and `reserved` per agent, additively. Because the ledger charges actions only (gate 4), a helper's model calls and active time come from its own task's counters (the larger of ledger and task is shown as used).
- **Stop subtree.** Every live helper has a Stop button (`aria-label` "Stop <role> helper and its helpers"); it uses the existing `stopTask` route with the agent id (agent ids are task ids), so the runtime's own cascade runs: the helper is cancelled in the tree with its subtree, its helpers are stopped, and the coordinator asks the user whether to continue without its result. The root is stopped with the task's own Stop. No new background route was needed.
- **Uncertain commands.** Each unresolved record is shown above the tree with what is uncertain (its redacted message, the command type, the resources held) and Continue / Stop buttons that call `delegationResolveUncertain { id, seq, decision }` (the existing question on the root task still works too).
- **Results awaiting verification.** The runtime does not expose a user verify/reject step for helper results: the coordinator verifies a result from the helper's own result verification, and only promoted results reach it. With `memory.enabled`, promoted results are kept as unverified hypotheses that the user verifies or rejects in Settings → Project memory (tag `delegated-result`); the card says so.
- **Privacy and accessibility.** Reasons, goals, domains and uncertain messages are passed through `redactUrlsInText` (the audit and timeline helper: credentials and token parameters) and `redactPrivate` (private conversation and Drive/Docs URLs and ids) before display. Buttons are native and labelled; the tree is nested labelled lists; a polite live region announces agent statuses and how many decisions are needed.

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

`tests/integration/delegation-runtime.test.ts` (gate 4; real `ExecutionOrchestrator`, mock provider and tabs, fake-indexeddb; the oracle is run on the durable log after each scenario):

| Case | Evidence |
|---|---|
| Setting off | no `delegate_task` in any model request, no delegation record, store factory never called (also with no service wired) |
| Delegate → reader completes → promote | helper task on the coordinator's tab with a code label; result verified and promoted; only then in the coordinator's VALUES; provenance; audit entry; no invariant violation |
| Memory | promoted result written with provenance and tag only when `memory.enabled`; never with a status |
| Unverified result | a helper step accepted on its own word: result not promoted, not in the coordinator's context |
| Coordinator writes / writer helper | coordinator click refused (`NOT_GRANTED`); writer runs `supervised` (plan approval); its click is logged with `tab:1` fence 1; lease released at the end; coordinator `resume` refused while waiting |
| Budget exhaustion | delegation larger than the ledger refused (`BUDGET_EXCEEDED`), nothing starts, audited |
| Failure per class | policy → `denied`, user asked, same work refused `NOT_RETRYABLE`; timeout of a click → `uncertain`, tab quarantined until "stop", never retried; transient → `retry` and completes; unexpected error of a required reader fails the coordinator, of an optional one asks the user |
| Stop | stopping the coordinator cancels the helper task and the subtree |
| Lease conflict | a second writer cannot write a tab another holds (`LEASE_CONFLICT`); a coordinator cannot write; reads need no lease |
| Restart mid-delegation | delegate interrupted before its outcome was saved: reconciled as uncertain on restart, root asks, "stop" cancels the phantom helper, nothing re-delegated automatically |
| Restart mid-write | writer's click logged but not settled: click never dispatched; helper paused, tab held past lease expiry (`UNCERTAIN_PENDING`), helper resume refused until "continue"; then the next write gets fence 2 |

`tests/unit/delegation-runtime-policy.test.ts`: the setting is on only for literal `true`; `delegate_task` is offered only to coordinators in act steps and accepts only `reader`/`writer` (budgets or other fields from the model are ignored); labels; helper error classification; `checkInvariants` violations reach the audit log redacted. `tests/e2e/delegation.spec.ts` (real extension, mock model server): off by default the tool is not offered; on, a coordinator delegates to one reader helper end to end, the verified result is promoted, kept in memory as a hypothesis, and the tree view shows both agents completed with no leases or uncertain records. Gate 5 adds: off, the Settings toggle is unchecked and the task page has no tree; the toggle turns delegation on, a coordinator delegates to a reader helper that waits for the user, the panel's tree shows both agents with the reader's grant, budget (of 20 actions, 40 model calls, 10 minutes) and leases, the root has no subtree Stop, and the reader's Stop cancels it in the tree (the coordinator then asks the user); turning the toggle off clears the setting. `tests/unit/delegation-tree.test.tsx` (jsdom): nesting, grant, budget used/left (ledger and helper task counters, never negative), lease fence and expiry, live region, Stop only on live helpers and by agent id, uncertain Continue/Stop through the route with redacted text, nothing rendered when the route returns null, reload when a tree task changes, and refusals reported.

## Fault injection and end-to-end restart (gate 6)

`tests/integration/delegation-fault-injection.test.ts` drives the **real** runtime: `ExecutionOrchestrator`, `DelegationService` and `DurableDelegation` on fake-indexeddb, with a mock model provider and mock tabs. Synthetic fixtures only; no network.

**Worker model.** A "worker" is one orchestrator, one service and one mock provider over a persistent task store, delegation log and audit log. A restart kills the worker at an instant: from then on every write it attempts (task records, log commits, audit entries, browser actions, model calls) is lost, as when Chrome stops the service worker. A new worker is built over the same stores and `recover()` runs.

**Faults injected.**
- Restarts at a log-commit boundary (before the commit, so the intent is lost; after it, so the outcome or the next intent is lost), in the middle of a page write (before the browser applies it, and after it applied it but before the result came back), and between user steps.
- Provider errors of every M8 provider class (`classifyProviderError`: not configured, offline, timeout, 401, 404, 429, 5xx, context overflow, invalid output, cancelled, unexpected), some carrying a URL with credentials and a token.
- Action failures across the M8 action classes (uncertain effect, policy, permission, user decision, stale approval, targeting, tab, transient, navigation, internal, budget).
- Lease contention (an agent asks for its tab's write lease out of turn) and lease expiry (clock jumps just under and past the D4 TTL).
- Budget exhaustion: run budgets too small to delegate, and a helper that never stops reading.
- User stops at random points, including in the middle of a run, plus random approvals, answers, resumes and uncertain decisions (through the question and through the `delegationResolveUncertain` route).

**Oracle, after every step.**
- `checkInvariants` on the tree rebuilt from the durable log (`reconcileLog`), and the log replays.
- No page write is dispatched on a tab while a write there has an unknown outcome and the user has not decided (an interrupted write, an uncertain delegation command, or a failed write that may have taken effect).
- No `acquire` issues a fence for a resource while an uncertain command holds it (scanned over the log, independently of `checkInvariants`).
- A tree never completes with an uncertain command undecided.
- Budgets never go negative in the ledger; a helper task never uses more actions than its reservation.
- Nothing is active right after `recover()`.
- The audit log has no invariant violation and no unredacted secret or token URL.

**Runs.**
- Seeded: 10 seeds × 150 steps (1 500 steps, 300 tasks). Deterministic: two runs give identical statistics.
- At every boundary: a writer delegation with a restart before and after each of its 36 log commits (72 runs), and in the middle of its click (2 runs). The user then always continues, every task ends, and the click reached the page at most once.
- Exploration, outside CI: 140 more seeds × 150 steps (`FI_SEEDS=60` and `FI_SEEDS=80 FI_BASE=5000`) passed after the fixes below. To reproduce a seed: `FI_SEED=<n> FI_DUMP=1`.

**Measured coverage of the CI seeds** (sums over 10 seeds): 192 restarts, 85 at a commit boundary (48 before, 37 after), 20 in the middle of a write (7 before, 13 after); all 11 provider classes; 11 action failure codes; open uncertain delegation records found 10 times after restarts; 117 user decisions; 100 user stops (60 in the middle of a run); 48 lease probes; 218 clock jumps; 50 page writes. Runtime about 12 s for the seeded runs and under 1 s for the boundary sweep.

**Bugs found and fixed**, each with a regression test in `tests/integration/delegation-runtime.test.ts` that fails without its fix:

| Bug | Found by | Fix |
|---|---|---|
| Stopping a helper whose write was uncertain left the record open. The coordinator's question was replaced by "helper was stopped", so the user never decided, and the tree could complete with the write still undecided. | The write oracle (seed 89), then the "tree completes undecided" oracle | `DelegationService.childEnded` treats the user's Stop of a helper as their "stop" decision on every open uncertain command that touched only its subtree (audited). |
| Stopping the coordinator left its open uncertain records in the ended tree, which kept asking for a decision that could no longer matter. | Seed 23 | `rootEnded('stopped')` resolves them as "stop" before cancelling the root (audited). A failed or completed root is not treated as a decision. |
| A Stop interrupted by a restart, after the task was saved as stopped but before the tree recorded it, left the tree open forever (recovery skips finished tasks). | Seed 23 with a crash plan | `DelegationRuntime.view` ends the tree of a finished root task when it is next shown. |
| An action retried after a transient failure bypassed the delegation gate and the helper's budget check. The retry was not logged or charged in the ledger, and a helper could exceed its reserved actions (21 of 20). | The helper budget oracle (exploration seed 1011) | The orchestrator's retry branch rechecks the budget and the delegation gate for tasks in a tree (`ExecutionOrchestrator.ts`, additive). |

**End to end** (`tests/e2e/delegation.spec.ts`, "background restart mid-write", real extension and mock model server):
1. A coordinator delegates a click to a writer helper, and the user approves its plan.
2. The fixture `tests/e2e/fixtures/slow-save.html` keeps the page busy for 4 s on that click. While the click is in flight, the real background service worker is stopped through the Chrome DevTools Protocol (`ServiceWorker.stopAllWorkers`). No test-only route was needed.
3. The next message restarts the worker. Recovery pauses both tasks with "Interrupted". The reconciled tree shows both agents paused and the helper still holding `tab:<id>` at fence 1.
4. Resuming the helper asks the user first (M5 uncertain step). The reopened panel shows "Check before continuing" next to the tree and its lease.
   - **Continue:** the helper completes without clicking again (the page counter stays at 1) and the coordinator completes, with no leases, no uncertain records and no audited invariant violation.
   - **Stop:** the helper is cancelled in the tree, its lease is released, and the coordinator asks how to go on.

   Both variants were run 3 more times without a failure.

The narrow window between a log intent and its outcome cannot be hit reliably in a real browser. That window is covered by the boundary sweep and the gate 4 restart tests, not by E2E.

**CI.** `npm test` runs `tests/integration/**` (vitest config), so the new suites run on every push. The E2E job runs the whole Playwright suite (`npm run test:e2e`), including the new specs.

## Dependencies on other milestones

| Milestone | Needed from it | Status |
|---|---|---|
| M5 (#4, #18–#20) | Durable checkpoints and uncertain-step reconciliation for each agent; per-task tab ownership and budgets; workflow `allowedDomains` | Partly delivered (engine 5.1, #18–#20); workflow-level budgets and per-domain profiles open |
| M7 (#8, #21–#23, #28–#44) | Stable opaque agent ids, conversation leases, fair scheduling and ambiguous-send reconciliation (#36/#39); researcher roles must map onto this lease and grant model rather than fork it | Initial loop delivered; expanded contract open |
| M8 (#9) | Deterministic failure taxonomy that decides when a child is `failed` versus retried; reliable usage reporting for model-call/token budgets | Taxonomy used by gate 3 (`FAILURE_CLASSES`, `recoveryTierOf` exported additively); usage reporting open |
| M9 (#10) | Verified versus hypothetical records so child results are stored with provenance; isolation so one tree cannot read another's memory | Record, provenance and verification rules reused by gate 3; gate 4 writes promoted results to the memory store (as hypotheses, only with `memory.enabled`) |

## Rollout gates

1. [ADR-014](ARCHITECTURE-DECISIONS.md#adr-014--specialized-agent-delegation-m10) accepted by the owner, with decisions D1–D6 (roles, failure policies, delegation limits, lease TTLs, priority source, budget dimensions) recorded in #11. Status: Accepted (2026-12-19, defaults as written).
2. M5 checkpoints extended to delegation records; restart reconciliation tests (crash after delegate, after lease, during write) pass. Status: done for the contract model (durable log and reconciliation in `src/agent/multi/`); the runtime must persist through the same module when wired in gate 4.
3. M8 taxonomy wired into `fail` decisions; M9 provenance for child results. Status: done for the contract model (`src/agent/multi/childOutcomes.ts` and the simulation's `fail { failure }`, `report`, `verifyResult`, `rejectResult` and `promote` commands, with invariants). The runtime must report every child failure with its M8 classification, and only promoted results may enter the parent's reasoning as facts, when wired in gate 4.
4. Runtime enforcement reuses `checkDelegatedGrant`, the budget ledger and the lease table unchanged, with `checkInvariants` in tests and audit. Status: done behind `agent.delegation.enabled` (default off); see [Runtime wiring](#runtime-wiring-gate-4).
5. UI shows the delegation tree, each agent's grant, budget and leases, and lets the user stop any subtree. Status: done (Settings toggle, tree, subtree Stop, uncertain Continue/Stop); see [Side panel](#side-panel-gate-5).
6. Fault-injection and E2E suites with mock providers pass; live use stays behind existing consent and approval; no claim of live certification without owner-authorized runs. Status: done with mock providers only; see [Fault injection and end-to-end restart](#fault-injection-and-end-to-end-restart-gate-6). No live or owner-authorized run has been made, so nothing here certifies live use.

## Known limitations

- Roles are not stored with the log (the runtime re-derives them from the `createRoot` grant), so a role or TTL change between versions makes replay throw (detected, not silently reinterpreted; the tree's tasks then pause on the storage error).
- Single-process clock; distributed leases are out of scope (the extension is one worker).
- Token and money budgets are not modelled.
- Arbitration priority comes from the role when the role defines one (all ADR-014 roles do); custom roles without `priority` still use the request's value.
- Conversation leases (`conv:`) have no TTL until the M7 per-conversation lease (#36) lands.
- Gate 3 limitations:
  - `task` labels are optional in the contract model; gate 4 must assign one to every delegation.
  - `NOT_RETRYABLE` is scoped to the same parent and task label; new work the user starts is not blocked.
  - An interrupted `fail` report is abandoned like any internal command. The child is paused by `restart`, and its own M5 checkpoint reconciles the uncertain step.
  - Promoted results are not yet written to the M9 store.
- Gate 4 limitations:
  - Experimental and off by default; the panel toggle and tree view landed in gate 5.
  - Helpers run one at a time on the coordinator's working tab; the coordinator waits. Only `reader` and `writer` are delegated: `researcher` waits for conversation leases (#36), and sub-coordinators are not offered.
  - The ledger charges browser actions; a helper's model calls and active time are enforced per task against its reservation, not charged to the ledger, and the coordinator's own model calls are limited by its run limits as before.
  - Leases cover tabs only (`resources` is empty); `sheet:` leases need the Sheets writer to name its range.
  - A helper's instruction is model output that becomes its goal; it cannot widen the helper's grant, and a writer helper's plan always needs the user's approval (THREAT-MODEL T9).
  - The coordinator verifies a result from the helper's own result verification (`task_outcome`), not by re-reading the page.
  - An interrupted `act` whose outcome was saved is reconciled by the helper task's own M5 checkpoint (`inFlight`), not by the delegation log.
- Gate 6 limitations:
  - Mock providers, mock tabs and a local mock model server only. No live provider or real site was used, and none of this certifies live use.
  - Leases and quarantine belong to one tree. Across trees, a tab is protected by M5 tab ownership: a new task cannot take a tab an unfinished task owns. Once the user stops a task, the tab is free.
  - In the browser, the E2E restart lands during the page write (the M5 in-flight step). The narrower window between a delegation log intent and its outcome is covered by the integration suites only.
  - A finished tree whose end was lost in a restart is ended when it is next shown (`delegationView`), not during recovery.
  - The fault model is a single worker, so there are no concurrent writers.
- Gate 5 limitations:
  - The tree reloads on task events; lease expiry is shown against the tree's clock when it was loaded, not counted down live.
  - The panel switches to a newly started helper task (existing behaviour for new live tasks); the tree is shown on helpers too, so the coordinator stays reachable from History.
  - No user verify/reject step for helper results before promotion (the runtime verifies them); memory hypotheses are verified in Settings → Project memory.
  - A helper's active time comes from its task record, which adds a run's time when the run ends, so it lags while the helper runs.
