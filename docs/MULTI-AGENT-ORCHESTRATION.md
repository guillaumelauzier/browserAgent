# Multi-agent orchestration (M10, design)

Status: **accepted design (ADR-014) with an executable contract model; not yet wired into the runtime.** Issue #11. Nothing here is wired into the extension runtime: the background worker, side panel, research loop and workflow engine are unchanged. The typed contracts and a deterministic in-memory simulation live in `src/agent/multi/` and are covered by `tests/unit/multi-agent-orchestration.test.ts`. Rollout needs the gates in [Rollout gates](#rollout-gates); gate 1 (ADR-014) is accepted.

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

Proposed initial roles (fixtures only, not shipped): coordinator (delegates, reads), reader (read-only extraction on granted tabs and sites), writer (one leased external resource, e.g. a sheet range), researcher (one leased conversation, M7).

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

## Determinism, durability and replay

Every command is validated by deterministic code, never by a model. The simulation appends each command to its log **before** applying it and records the outcome after (write-ahead, like workflow checkpoints). A refused command changes no state. `MultiAgentSimulation.replay(roles, log)` rebuilds identical agents, leases and events and throws if any recorded outcome diverges. A runtime would persist the same records in IndexedDB and reconcile on worker restart; that is not implemented here.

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

Before rollout, the same oracle must run against the real orchestrator with mock browser and provider fixtures, plus restart-during-delegation and restart-during-write cases.

## Dependencies on other milestones

| Milestone | Needed from it | Status |
|---|---|---|
| M5 (#4, #18–#20) | Durable checkpoints and uncertain-step reconciliation for each agent; per-task tab ownership and budgets; workflow `allowedDomains` | Partly delivered (engine 5.1, #18–#20); workflow-level budgets and per-domain profiles open |
| M7 (#8, #21–#23, #28–#44) | Stable opaque agent ids, conversation leases, fair scheduling and ambiguous-send reconciliation (#36/#39); researcher roles must map onto this lease and grant model rather than fork it | Initial loop delivered; expanded contract open |
| M8 (#9) | Deterministic failure taxonomy that decides when a child is `failed` versus retried; reliable usage reporting for model-call/token budgets | Open |
| M9 (#10) | Verified versus hypothetical records so child results are stored with provenance; isolation so one tree cannot read another's memory | Open |

## Rollout gates

1. [ADR-014](ARCHITECTURE-DECISIONS.md#adr-014--specialized-agent-delegation-m10) accepted by the owner, with decisions D1–D6 (roles, failure policies, delegation limits, lease TTLs, priority source, budget dimensions) recorded in #11. Status: Accepted (2026-12-19, defaults as written).
2. M5 checkpoints extended to delegation records; restart reconciliation tests (crash after delegate, after lease, during write) pass.
3. M8 taxonomy wired into `fail` decisions; M9 provenance for child results.
4. Runtime enforcement reuses `checkDelegatedGrant`, the budget ledger and the lease table unchanged, with `checkInvariants` in tests and audit.
5. UI shows the delegation tree, each agent's grant, budget and leases, and lets the user stop any subtree.
6. Fault-injection and E2E suites with mock providers pass; live use stays behind existing consent and approval; no claim of live certification without owner-authorized runs.

## Known limitations

- Simulation only: no persistence, no worker-restart handling, no browser or provider calls, no UI.
- Single-process clock; distributed leases are out of scope (the extension is one worker).
- Token and money budgets are not modelled.
- Arbitration priority is a caller-supplied integer; who may set it is a runtime policy decision still to be made.
