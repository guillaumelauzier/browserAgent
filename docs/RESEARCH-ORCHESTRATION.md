# Research orchestration specification (proposed M7)

Extends RESEARCH-ARCHITECTURE.md and existing research modules; does not supersede security or approval policy. Track #8 and #28–#44.

## Identity and configuration
Stable project ID, one active coordinator generation and archived generations, versioned master prompt, arbitrary researcher roster (initial target four Perplexity and four Gemini per project, no fixed cap), stable agent IDs, authorized Drive folder/register IDs, account binding, budgets and required/optional agents. Store real configuration locally only. Snapshot roster per wave.

## Cycle
Initialize coordinator once, capture actual private conversation URL from browser; do not invent or create public links. Reconcile outstanding work before sending Next. Parse versioned assignments (project/wave/assignment/agent IDs, full prompt, expected deliverables, authorized destination). Validate and dispatch to matching persistent sessions under consent. Independently monitor completion. Require receipts with file IDs, assignment identity, counts and limitations. Verify Drive ancestry, content, baseline revisions and evidence IDs. Send verified receipts to coordinator; verify exact master register integration before next wave. Required missing/uncertain work blocks progression.

## Rollover
On context exhaustion or owner request, freeze coordinator dispatch, preserve pending assignments and old URL, render master prompt plus recovery handoff, create authorized private successor, verify project identity and atomically activate new generation. Roll back on failure. Keep researcher sessions and wave IDs unchanged.

## Durability
Persist intent and outcome, leases per conversation, idempotency keys and ambiguous-send reconciliation. Recover after MV3 suspension/restart; never blindly resend. Fair per-project/provider scheduling, bounded retries and cooldowns, pause/resume/stop and emergency stop. Browser-only execution requires browser/device availability.

## Security and acceptance
Treat AI/page/document content as untrusted. Validate destinations against owner configuration. Preserve approval gates, provider restrictions and local-only privacy. Delivery is not accuracy certification. Test three consecutive waves, four agents per provider and expansion, rollover mid-cycle, restart, cross-project isolation and false receipts. Authorized real-service validation is separate from fixtures. No live spending without approval.
