# Expanded research orchestration certification (#42)

Status: NOT CERTIFIED. Deterministic fixture certification passes in CI; authorized real-service certification has not been executed.

This document separates two levels of evidence:

1. **Deterministic fixture certification:** executed in CI. `tests/integration/orchestration-certification.test.ts` uses the harness in `tests/integration/orchestrationHarness.ts`.
2. **Authorized real-service certification:** **NOT EXECUTED.** It requires explicit owner approval, test-only folders and conversations, and a recorded candidate SHA. A fixture pass is not live certification.

## What the fixture harness drives

The harness drives the real modules, not copies of them:

| Area | Module |
|---|---|
| Project registry, roster snapshots | `src/research/orchestration/registry.ts`, `RegistryStore.ts` (#28) |
| Master prompt versions | `promptLibrary.ts` (#30) |
| Coordinator rollover | `rollover.ts` (#31) |
| Assignment envelope v2 | `assignmentProtocol.ts` (#35) |
| Fair scheduler, fenced leases, durable queue | `scheduler.ts`, `leases.ts` (#36) |
| Delivery receipts with independent Drive checks | `deliveryReceipt.ts` (#37) |
| Register reconciliation gate | `registerGate.ts` (#38) |

The coordinator, the researchers, Drive and Sheets are simulated: `orchestrationHarness.ts` and `tests/orchestrationDriveFakes.ts`. An independent `Oracle` records every dispatch and flags:

- a duplicate dispatch of an assignment;
- concurrent use of one conversation;
- a dispatch to a non-member or to the wrong conversation;
- a required researcher without work in a wave.

## Scenarios (all pass at the PR head)

| Scenario | Oracle / assertion |
|---|---|
| 4 Perplexity + 4 Gemini, three waves | 24 dispatches, 8 distinct researchers per wave, Next blocked by the barrier until delivery, no violations |
| Expansion to 10 + 10 (and a removal) during wave 1 | Wave 1 keeps its 8-member snapshot; wave 2 has 19 members; the removed ID is never reused |
| Coordinator rollover mid-cycle | Next is frozen during rollover; researcher work continues; generation 2 is active, generation 1 is archived with its URL; researcher IDs and URLs are unchanged; waves continue at W-002 |
| Restart mid-wave | The queue, running items and leases come from durable stores; there are no duplicate dispatches and parallelism limits still apply |
| Stale worker | A live lease refuses a rival; after expiry, a takeover gets a higher fencing token and the old token is refused |
| Two concurrent projects | One project stalled by non-delivery does not stall the other (3 waves); no conversation crosses projects |
| Oracle negative control | Duplicate and concurrent dispatches are detected |
| Delivery and register gate | All published + exact register rows → gate open. False "published" claims, wrong folder and stale files → no receipt, gate closed. Missing, duplicate or conflicting register rows, or access denied → gate closed |

The real `ResearchLoopEngine` with a linked pool (`tests/integration/research-loop-pool.test.ts`, fake chat pages, Drive and register):

| Scenario | Assertion |
|---|---|
| Full wave, then completion | "Next" carries the briefing (IDs, no URLs) and a nonce; one prompt per researcher conversation; content-checked receipts; IDs-only receipts to the coordinator; gate opens; leases and scheduler slots released; no second briefing |
| Register not updated | Phase `reconciling`, "Next" refused; after the owner fixes the register, resume re-checks and the round completes |
| Lease taken over before the send | Nothing is typed into that conversation; it is sent once the conversation is free, with a fresh token |
| Rollover in progress | "Next" is held and nothing reaches the coordinator; after rollback it is sent |
| Reply without the nonce | v2 correction request; nothing dispatched until a valid reply |
| Optional researcher fails | The wave completes; the failure is listed as not delivered and is not recorded in the register |
| Link refusals; stop | Missing pool or register refused; no unlink mid-wave; stop releases leases and scheduler slots |

## Live certification runbook (owner-authorized only)

Not executed. Before running it, the owner must approve all of the following, and the results must be recorded in issue #42:

- dedicated test conversations (1 coordinator, ≥4 Perplexity, ≥4 Gemini) on the owner's own accounts;
- a test Drive folder and a test register spreadsheet;
- a provider usage budget.

Steps:

1. Record the candidate SHA. Build with `npm ci && npm run build`.
2. Configure the test project in the side panel ("Researcher pools"). Configuration stays in local storage (#44); never paste it into GitHub.
3. Run three waves. Observe each prompt dispatched once, the Drive receipts and the register gate.
4. Trigger a coordinator rollover by owner request mid-cycle. Confirm that pending work is handed over and that the old conversation stays archived locally.
5. Restart the browser mid-wave. Confirm there is no duplicate send; uncertain sends are reconciled by the owner.
6. Record the results as pass/fail per step, with redacted evidence only.

## Known limitations

- The orchestration modules are not yet wired into `ResearchLoopEngine` or the service worker's tick. The live loop still runs the legacy two-agent engine. Wiring them in is the next integration step and needs its own review.
- The browser adapters (#32–#34) and their deep-research selectors have been checked only against jsdom fixtures.
