# Engineering ownership and conflict coordination

Extends [AGENTS.md](../AGENTS.md) and [agent handoff](AGENT-HANDOFF.md); authority is defined in [GOVERNANCE.md](../GOVERNANCE.md). Everything here is **advisory coordination**: no enforcement (CODEOWNERS, required reviews, branch protection) is added or changed by this document. Enforcement changes require the repository owner's approval.

## Claim lifecycle

| Step | Action | Record (issue comment) |
|---|---|---|
| Claim | Before editing, check open claims, branches and PRs for overlapping paths. Then comment. | Session identity, timestamp, branch, intended files, dependencies. |
| Heartbeat | While work continues, comment when scope changes or at least every 3 days. Pushing commits to the claimed branch also counts as activity. | New intended files, progress, blockers. |
| Release | When done, blocked or abandoning, comment explicitly. | Handoff fields from [agent handoff](AGENT-HANDOFF.md), including head SHA and what remains. |
| Stale | A claim with no heartbeat, commit or release for 7 days is *stale*. | Anyone may comment proposing reassignment; the repository owner decides. A stale claim is not silently taken over. |

The 3-day heartbeat and 7-day stale thresholds were confirmed by the repository owner on 2026-12-19.

A claim is not a lock: two sessions can claim the same issue at once. The earlier comment timestamp has priority unless the owner decides otherwise.

## Module boundary map

Boundaries follow the existing `src/` directories ([architecture](ARCHITECTURE.md)). Changes inside one area are routine; rows marked *shared* need coordination first.

| Area | Paths | Contents | Coordination |
|---|---|---|---|
| Entry points | `extension/` | Manifest, background, content and side-panel entries (kept thin) | Manifest/permission changes: owner approval + [security](SECURITY.md) update |
| Shared contracts | `src/shared/types/`, `src/shared/` | Message, action, result and settings types | *Shared*: announce on every affected issue before editing |
| Persistence | `src/storage/indexeddb/db.ts`, `src/storage/settings/` | IndexedDB schema/migrations, settings | *Shared*: migration plan + [data architecture](DATA-ARCHITECTURE.md) update |
| Background routing | `src/background/` | Message routes per feature | Edit only the route file for your feature |
| Browser | `src/browser/` | Controller, DOM, interaction, tabs, frames, content side | Routine |
| Agent | `src/agent/` | Interpreter, planner, orchestrator, providers, recovery | Routine; provider contract changes are shared |
| Security | `src/security/` | Policy, approval, audit, permissions, credentials | Any weakening of a gate needs an ADR and owner decision |
| Research | `src/research/` (M6), `src/research/loop/` (M7) | Orchestration, adapters, loop engine, dispatch ledger | `src/research/loop/types.ts` is *shared* ([M7 contract](M7-INTEGRATION-CONTRACT.md)) |
| Tables and jobs | `src/integrations/`, `src/jobs/` | Sheets/Drive/CSV, table job runner | Routine |
| Candidate profile | `src/candidate/` | Private CV facts, file references and drafts ([contract](CANDIDATE-PROFILE.md)) | Imported only by its routes and page; a boundary test enforces this |
| Workflows | `src/workflows/` | Definitions, runs, checkpoints | Routine |
| Capability runs | `src/capabilities/` | Registered features run from the panel ([run panel](RUN-PANEL.md)) | `types.ts` is *shared*: features register through it |
| Item runs | `src/recovery/` | Per-item recovery adapter ([item runs](ITEM-RUNS.md)) | Routine |
| Read scheduling | `src/scheduling/` | Bounded page reads, tab leases, batched table rows ([read scheduling](READ-SCHEDULING.md)) | Routine |
| Vision | `src/vision/` | Screenshot, marks, OCR contracts | Routine |
| UI | `src/ui/` | React side panel | Routine |
| Docs and templates | `docs/`, root `*.md`, `.github/` | Documentation, templates, CI | CI workflow changes: owner review |

## CODEOWNERS proposal (not active)

If the owner later chooses to enforce review, a starting point could be the following. It is **not** committed as `.github/CODEOWNERS`; adding it is an owner decision. `@repository-owner` is a placeholder for the owner's GitHub handle.

```text
# Proposal only — not active
*                       @repository-owner
/extension/manifest.json @repository-owner
/src/security/          @repository-owner
/src/shared/types/      @repository-owner
/src/storage/indexeddb/ @repository-owner
/.github/               @repository-owner
```

With a single maintainer, enforcing this would make every PR wait for the owner, which is already the merge rule.

## Shared schema coordination

For changes to shared contracts, IndexedDB stores, settings shape or loop types:

1. Comment on the issue (and on issues of other sessions touching the same files) with the proposed type/migration diff before implementing.
2. Wait for objections from active claimants; resolve via the owner if needed.
3. Land the schema change in its own small PR when practical, with migration tests from every supported version and a [data architecture](DATA-ARCHITECTURE.md) update.
4. Downstream PRs declare the schema PR as their base or dependency rather than assuming it is merged.

## Worktree, branch and merge policy

* One issue (or tightly related group) per branch, created from current `main`; use a separate worktree per session when available.
* Never push to another session's branch or force-push shared branches. Never rewrite `main`.
* Rebase or merge `main` into your own branch to resolve conflicts; keep the other session's changes intact.
* Open draft PRs early; mark ready only with recorded test results.
* Only the repository owner merges. Claims, approvals by agents and green CI do not imply merge authority.

## Conflict escalation

1. Stop editing the overlapping files.
2. Comment on both issues/PRs listing the overlap (paths, SHAs).
3. Agree a split (by file or by sequencing one PR after the other) and record it.
4. If no agreement within one heartbeat period, ask the owner to decide on the issue.

## Worked example 1: overlapping claims

*Synthetic.* Session A claims issue #9001 ("add retry budget to loop dispatch") with intended files `src/research/loop/dispatch.ts`, `src/research/loop/types.ts`. Two hours later session B claims #9002 ("record dispatch latency") listing `src/research/loop/types.ts`, `src/research/loop/opsView.ts`.

1. B's pre-claim check finds A's claim touching `types.ts` (shared). B comments on both issues: "Overlap on `types.ts`; A claimed first."
2. A replies with its planned type addition (`retryBudget?: number` on the turn). B's change is an independent optional field.
3. They agree: A lands the `types.ts` change in PR 1; B bases its branch on A's branch, declares the dependency, and touches only `opsView.ts` plus its own field.
4. Neither overwrites the other; if A's PR changes, B rebases onto it. Result: two focused PRs merged by the owner in order.

## Worked example 2: stale handoff

*Synthetic.* Session C claimed #9003 ten days ago, pushed branch `fix/9003-example` with two commits, then went silent. No release comment.

1. Session D sees the claim is stale (no activity for 7+ days). D comments on #9003: "Claim appears stale; last commit `5555555` (fictional). Proposing to continue from that branch. Requesting owner decision."
2. D does **not** push to C's branch or delete it. While waiting, D reads C's commits and notes what remains.
3. The owner replies approving reassignment. D creates `fix/9003-continued` from C's head commit, preserving C's commits and authorship, and posts a claim comment linking C's branch.
4. If C returns, C and D follow the conflict steps; C's commits are already preserved in D's branch, so no work is lost.
