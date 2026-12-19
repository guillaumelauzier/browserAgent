# Backlog reconciliation

Issue #2. A point-in-time reconciliation of GitHub issues, pull requests, labels and milestones against `main` @ `f41a3fa55991b8324e168b8d3436f6b62ca0b5d7`, read on 2026-12-19 through the GitHub REST API (`issues?state=all&per_page=100&page=N`, `pulls?state=all`, `milestones?state=all`, `labels`, and each issue's timeline for cross-references).

**Applied on 2026-12-19 at the owner's request** (see [Applied changes](#applied-changes)): the proposed labels, the milestones and the five new issues (P1–P5 became #133–#137), plus record comments on #23 and #24. Issue states and repository settings were not changed. Agents must not change labels, milestones or issue states without the owner's request.

## Snapshot

- **Issues:** 69 (19 open, 50 closed). **Pull requests:** 61 (59 merged, 2 open drafts: #128 and #130).
- **Milestones:** none exist. Milestone membership is carried only in title prefixes (`M4:` … `M7:`, `M6-HARDEN:`, `META:`, `CI:`, `CRM:`).
- **Labels:** the 12 GitHub defaults only. On issues: `enhancement` 53, `bug` 2 (#6, #14), `documentation` 1 (#2). **13 issues have no label:** #15–#27.
- **Dependencies:** recorded in issue bodies and comments only (for example "Dependencies: #1"); GitHub sub-issues and dependency links are not used.

## Issues

"Delivering PRs" lists merged PRs that reference the issue: **bold** = closing keyword in the PR body; `part of` / `refs` = partial-delivery keyword; `mention` = the issue timeline shows a cross-reference but the PR body has no keyword. "Open PRs" lists open PRs that reference it.

| Issue | Title | State | Labels | Milestone | Delivering PRs (merged) | Open PRs |
|---|---|---|---|---|---|---|
| #2 | META: Repository governance, verified documentation and engineering backlog | open | documentation | (none) | #64 (mention), #68 (refs) | - |
| #3 | M4: Implement consent-gated visual intelligence and OCR | closed 2026-12-19 | enhancement | (none) | #69 (mention), #83 (part of), #108 (part of), **#118** (closes), #119 (refs) | - |
| #4 | M5: Implement persistent reusable workflow engine | closed 2026-12-19 | enhancement | (none) | #69 (mention), #92 (part of), #109 (part of), **#121** (closes) | - |
| #5 | M6-HARDEN: Validate real providers and Google OAuth | open | enhancement | (none) | #85 (part of), #93 (mention), #103 (mention), #107 (mention), #116 (mention) | - |
| #6 | M6-HARDEN: Context limits, timeouts and worker recovery | closed 2026-12-19 | bug | (none) | #91 (mention), #93 (part of), **#103** (closes), #107 (mention) | - |
| #7 | M6-HARDEN: Source verification and project management | closed 2026-12-19 | enhancement | (none) | #91 (part of), #93 (mention), #107 (part of), #114 (part of), **#116** (closes) | - |
| #8 | M7: Coordinator-driven research rounds and deliverable verification | closed 2026-12-19 | enhancement | (none) | #64 (mention), #78 (mention), #97 (mention), #100 (part of), #120 (mention), #123 (refs), #124 (refs) | - |
| #9 | M8: Local model recovery supervisor | closed 2026-12-19 | enhancement | (none) | **#86** (closes), #87 (mention) | - |
| #10 | M9: Persistent verified engineering and task memory | closed 2026-12-19 | enhancement | (none) | #84 (part of), #87 (mention), **#105** (closes), #106 (mention) | - |
| #11 | M10: Specialized agent orchestration architecture | closed 2026-12-19 | enhancement | (none) | #87 (part of), #101 (part of), #110 (part of), #115 (part of), #122 (part of), #125 (part of), **#129** (closes) | - |
| #12 | CI: Add reproducible typecheck, tests and build checks | closed 2026-12-19 | enhancement | (none) | #86 (mention), **#88** (closes), #94 (mention) | - |
| #13 | Security: Expand adversarial tests and credential threat model | closed 2026-12-19 | enhancement | (none) | #97 (mention), #98 (refs), **#106** (closes) | - |
| #14 | Bug: Detect spreadsheet column changes before writes | closed 2026-12-18 | bug | (none) | **#65** (closes), #99 (mention) | - |
| #15 | Implement screenshot consent and redaction boundary | closed 2026-12-19 | (none) | (none) | #79 (mention), **#82** (closes), #83 (mention), #106 (mention), #108 (mention), #118 (mention) | - |
| #16 | Implement OCR and visual target confidence contracts | closed 2026-12-19 | (none) | (none) | #79 (mention), **#81** (closes), #82 (mention), #83 (mention), #118 (mention) | - |
| #17 | Validate screenshot freshness and coordinate scaling | closed 2026-12-18 | (none) | (none) | **#69** (closes), #81 (mention), #82 (mention), #83 (mention) | - |
| #18 | Validate workflow schemas and versioned definitions | closed 2026-12-18 | (none) | (none) | **#69** (closes) | - |
| #19 | Persist workflow checkpoints and restart reconciliation | closed 2026-12-18 | (none) | (none) | **#69** (closes) | - |
| #20 | Implement multi-tab ownership and execution budgets | closed 2026-12-18 | (none) | (none) | **#65** (closes) | - |
| #21 | Enforce required researcher completion barrier | closed 2026-12-18 | (none) | (none) | **#64** (closes) | - |
| #22 | Verify Drive artifacts by project round and assignment identity | closed 2026-12-18 | (none) | (none) | **#64** (closes), #116 (mention) | - |
| #23 | Preserve coordinator context across research rounds | closed 2026-12-18 | (none) | (none) | (none) | - |
| #24 | Test approval expiry and stale target revalidation | closed 2026-12-18 | (none) | (none) | #98 (mention) | - |
| #25 | Expand multilingual and icon-only sensitive action detection | closed 2026-12-19 | (none) | (none) | #79 (mention), **#80** (closes), #82 (mention), #83 (mention), #84 (mention), #85 (mention), #86 (mention), #87 (mention), #88 (mention), #90 (mention), #91 (mention), #92 (mention) | - |
| #26 | Audit credential storage and provider origin isolation | closed 2026-12-19 | (none) | (none) | #78 (mention), **#79** (closes), #82 (mention), #86 (mention), #98 (mention) | - |
| #27 | Build adversarial prompt injection regression corpus | closed 2026-12-19 | (none) | (none) | #97 (refs), #98 (mention), #106 (mention), **#126** (closes) | - |
| #28 | M7: Project registry: dynamic researcher pools and coordinator generations | open | enhancement | (none) | #78 (mention), #95 (mention), #96 (mention), #97 (mention), #100 (mention) | #128 (refs) |
| #29 | M7: Project configuration generator and management UI | open | enhancement | (none) | #96 (mention), #97 (mention), #127 (refs) | - |
| #30 | M7: Versioned coordinator master prompt library | open | enhancement | (none) | #97 (mention), #127 (refs) | - |
| #31 | M7: ChatGPT coordinator rollover and atomic conversation replacement | open | enhancement | (none) | #78 (mention), #95 (mention), #96 (mention), #97 (mention), #100 (mention) | #128 (refs) |
| #32 | M7: ChatGPT browser adapter: Next and structured assignment extraction | open | enhancement | (none) | #85 (mention), #97 (mention) | - |
| #33 | M7: Perplexity browser adapter for persistent researcher sessions | open | enhancement | (none) | #97 (mention), #120 (refs) | - |
| #34 | M7: Gemini browser adapter for persistent researcher sessions | open | enhancement | (none) | #85 (mention), #97 (mention), #120 (refs) | - |
| #35 | M7: Research assignment protocol for variable agent rosters | open | enhancement | (none) | #78 (mention), #95 (mention), #97 (mention), #100 (mention) | - |
| #36 | M7: Research pool scheduler and per-conversation leases | open | enhancement | (none) | #78 (mention), #87 (mention), #97 (mention), #100 (mention), #110 (mention), #120 (refs), #122 (mention), #129 (mention) | - |
| #37 | M7: Research delivery receipt and independent Drive content checks | open | enhancement | (none) | #64 (mention), #95 (mention), #97 (mention), #100 (part of), #123 (mention) | #130 (refs) |
| #38 | M7: Master register reconciliation verification gate | open | enhancement | (none) | #97 (mention), #100 (part of), #123 (mention) | - |
| #39 | M7: Durable research dispatch ledger and ambiguous submission recovery | closed 2026-12-19 | enhancement | (none) | **#78** (closes), #87 (mention) | - |
| #40 | M7: Continuous research operations dashboard and intervention controls | closed 2026-12-19 | enhancement | (none) | **#78** (closes) | - |
| #41 | M7: Research remediation and provider capability checks | closed 2026-12-19 | enhancement | (none) | **#78** (closes) | - |
| #42 | M7: Research orchestration end-to-end certification | open | enhancement | (none) | #78 (mention), #85 (mention), #97 (mention), #113 (refs), #120 (refs), #123 (mention) | - |
| #43 | M7: Research orchestration security and privacy review | closed 2026-12-19 | enhancement | (none) | **#78** (closes) | - |
| #44 | P0 Privacy: Keep all real project configurations and conversation URLs local-only | open | enhancement | (none) | #94 (refs), #96 (mention), #97 (mention), #102 (mention), #127 (mention) | - |
| #46 | Repository security settings audit and hardening | open | enhancement | (none) | #94 (mention), #97 (mention) | - |
| #47 | Privacy release gate and local configuration leakage tests | closed 2026-12-19 | enhancement | (none) | **#94** (closes), #102 (mention) | - |
| #48 | Repository documentation index and root discoverability | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #49 | Public product vision, use cases and limitations | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #50 | Contributor governance and community health files | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #51 | Release engineering, changelog and version policy | closed 2026-12-19 | enhancement | (none) | **#94** (closes), #102 (mention) | - |
| #52 | Dependency licensing and supply-chain inventory | closed 2026-12-19 | enhancement | (none) | **#94** (closes), #102 (refs) | - |
| #53 | Issue and PR templates for parallel engineering sessions | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #54 | Engineering ownership and conflict coordination | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #55 | Provider compatibility certification matrix and maintenance | closed 2026-12-19 | enhancement | (none) | #78 (mention), **#95** (closes), #123 (mention) | - |
| #56 | Research protocol schemas and architecture decision records | closed 2026-12-19 | enhancement | (none) | #78 (mention), **#95** (closes), #100 (mention) | - |
| #57 | Operational installation, configuration and recovery guides | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #58 | Research benchmark inventory and independent evaluation plan | closed 2026-12-19 | enhancement | (none) | **#95** (closes) | - |
| #59 | Performance and scalability engineering plan | closed 2026-12-19 | enhancement | (none) | #95 (refs), **#111** (closes) | - |
| #60 | Chrome Web Store readiness and privacy disclosure checklist | closed 2026-12-19 | enhancement | (none) | **#94** (closes), #102 (mention) | - |
| #61 | Incident response and security threat model documentation | closed 2026-12-19 | enhancement | (none) | **#89** (closes) | - |
| #62 | Research quality and provenance verification standard | closed 2026-12-19 | enhancement | (none) | **#95** (closes) | - |
| #63 | Documentation CI and architecture consistency checks | closed 2026-12-19 | enhancement | (none) | **#94** (closes) | - |
| #66 | M7: Open and manage Chrome tabs automatically from configured research conversation links | open | enhancement | (none) | #67 (mention), #96 (refs), #111 (mention), #117 (refs) | - |
| #70 | CRM enrichment and ICP segmentation module | open | enhancement | (none) | #99 (refs) | - |
| #71 | CRM contact review queue and profile navigation | closed 2026-12-19 | enhancement | (none) | **#99** (closes) | - |
| #72 | User-assisted contact information capture and provenance | closed 2026-12-19 | enhancement | (none) | **#99** (closes) | - |
| #73 | CRM field mapping, deduplication and verified updates | closed 2026-12-19 | enhancement | (none) | **#99** (closes) | - |
| #74 | Configurable ICP taxonomy and explainable contact segmentation | closed 2026-12-19 | enhancement | (none) | **#99** (closes) | - |
| #75 | Contact enrichment privacy, compliance and regression testing | closed 2026-12-19 | enhancement | (none) | **#99** (closes) | - |
| #76 | CRM: Google Sheets contact enrichment and ICP synchronization | open | enhancement | (none) | #99 (refs), #104 (refs) | - |

Merged PRs that reference **no** issue: #1 (initial implementation, M0–M6), #45 (M7 initial loop), #77 (M4 visual intelligence), #90 (vision E2E fix for #25, named only in the title) and #112 (Dependabot). #23 and #24 were delivered by PR #65 (commits `a8b64d7` and `d04e4e7`), but #65's body names only #14 and #20.

## Discrepancies

| # | Finding | Evidence | Proposed action (owner) |
|---|---|---|---|
| D1 | No milestones exist, so M4–M10 and M6-HARDEN live only in titles | `milestones?state=all` returns `[]` | Create the milestones in [Proposed milestones](#proposed-milestones) and assign them as listed |
| D2 | 13 closed issues have no label (#15–#27) and no issue has an area or status label | Table above | Create and apply the labels in [Proposed labels](#proposed-labels) |
| D3 | #23 and #24 closed with no PR link | Timeline shows no closing PR; the commits arrived in merge `e347454` (PR #65) | Comment on #23 and #24 linking PR #65 (record only; keep closed) |
| D4 | PR #97 delivered #28–#38, #42, #44 and #46 (per its handoff comments on each issue), but its body references only #27 | PR body; issue handoff comments of 2026-12-19 00:45 | None needed beyond this record; future PRs should list every issue they touch |
| D5 | #6 closed; the context budget is still measured in characters, not tokens | [RESEARCH.md §16](RESEARCH.md#16-m6-harden-6-timeouts-context-budget-and-restart-reconciliation) "Not done yet"; the M6-HARDEN roadmap row listed it as open | New issue P1 below (#133); a per-provider token estimate with characters as the fallback is in review for #133 |
| D6 | #9 closed; live Ollama and llama.cpp validation is outstanding | [RECOVERY.md](RECOVERY.md) | New issue P2 below |
| D7 | #10 closed; an explicit per-task project choice, other record kinds and an edit screen, and import of an exported file are not done | [MEMORY.md](MEMORY.md) "Not yet done" | New issue P3 below |
| D8 | #3 closed; OCR thresholds are not calibrated on real sites and only English is bundled | [ROADMAP.md](ROADMAP.md) M4 "Open:" | New issue P4 below |
| D9 | `src/security/permissions/HostPermissionManager.ts` is not imported anywhere; the side panel calls `chrome.permissions` directly | `grep` over `src`, `extension` and `tests` | **Resolved (#137):** adopted. The side panel's site-access check, requests (site, all sites, embedded frames) and Settings list/revoke go through `HostPermissionManager`, which refuses restricted and non-http(s) pages and revokes only granted patterns; `tests/unit/host-permissions.test.ts`. Provider/research API origins and Google `identity` are still requested by their own settings screens |
| D10 | #8 closed while its expanded contract (#28–#38, #42, #44, #66) is open | #8 comments record owner decisions (PR #123, #124) | Keep #8 closed. Assign the open M7 issues to the M7 milestone so the parent's gap is visible |
| D11 | #46 is open: the in-repository work is merged (PR #97, `docs/REPOSITORY-SECURITY-SETTINGS.md`, the audit script, `.github/dependabot.yml`), and what remains needs the owner's settings access | [REPOSITORY-SECURITY-SETTINGS.md](REPOSITORY-SECURITY-SETTINGS.md#re-audit-2026-12-19-main-f41a3fa) | Apply the proposed `main` ruleset and remediations, then close #46; or close it and track the settings work in a new owner-only issue |
| D12 | #44 (P0 privacy) is open. Scanning, redaction, canaries and the local-only storage rules are merged (PR #94, #97, #102), but rollover (#31, open PR #128) is part of its acceptance | #44 acceptance criteria | Keep open until #31 merges; then review the acceptance list |
| D13 | #5, #70 and #76 are open only for owner-run live tests | Owner decisions on 2026-12-19 in #5, #70 and #76 | Apply the label `status: owner-live-test` |
| D14 | #66 is open after PR #67, #96 and #117 (all `refs`); #117's handoff lists the remaining items | #66 comments | Keep open |
| D15 | Roadmap rows disagreed with issue state | M5 shown "in progress" and 5.2 "◐" after #4 closed; the #20 note said profiles and budgets were open (#4, #18, #19) after they shipped in PR #92; the M6-HARDEN row listed a token budget as open under closed #6; the successor table said "all … proposed or partial foundations"; [INDEX.md](INDEX.md) said vision had "contracts only for OCR" and workflows "panel UI not yet" | **Fixed in this PR** (factual corrections only) |
| D16 | Issues #48–#63 (documentation and governance, from PR #68's backlog) are all closed with closing PRs #89, #94 and #95 | Table above | None |

## Proposed labels

Create these labels. Keep the GitHub defaults.

| Label | Colour | Apply to |
|---|---|---|
| `area: agent` | `1d76db` | #9, #11 |
| `area: browser` | `1d76db` | #17, #20 |
| `area: data` | `1d76db` | #14 (Sheets column drift) |
| `area: vision` | `1d76db` | #3, #15, #16, #17 |
| `area: workflows` | `1d76db` | #4, #18, #19, #20 |
| `area: research` | `1d76db` | #5–#8, #21–#23, #28–#43, #55, #56, #58, #62, #66 |
| `area: crm` | `1d76db` | #70–#76 |
| `area: security` | `d93f0b` | #13, #24–#27, #44, #46, #47 |
| `area: governance` | `0e8a16` | #2, #12, #48–#54, #57, #59–#61, #63 |
| `status: owner-live-test` | `fbca04` | #5, #42, #70, #76 (open; waiting for an owner-run live test) |
| `status: needs-owner-settings` | `fbca04` | #46 |
| `priority: P0` | `b60205` | #44 |

## Proposed milestones

| Milestone | Issues |
|---|---|
| M4 Visual intelligence (closed) | #3, #15, #16, #17 |
| M5 Workflows (closed) | #4, #18, #19, #20 |
| M6-HARDEN | #5, #6, #7, #14 |
| M7 Research orchestration | #8, #21, #22, #23, #28–#44, #66 |
| M8 Recovery (closed) | #9 |
| M9 Memory (closed) | #10 |
| M10 Specialized agents (closed) | #11 |
| Governance and security | #2, #12, #13, #24–#27, #46–#63 |
| CRM | #70–#76 |

## Proposed new issues

Each closes a "closed, but a documented gap remains" finding. Create them only if the owner wants the gap tracked; otherwise record the decision in the parent issue.

| # | Title | Scope | Acceptance |
|---|---|---|---|
| P1 | M6-HARDEN: token-based context budget | Estimate tokens per provider for `contextBudgetChars` (keep characters as the fallback) | Tests at the budget boundary for each configured provider; no request sent over budget |
| P2 | M8: live local-model recovery validation | Owner-run Ollama and llama.cpp checks of the M8 failure taxonomy | Dated, sanitized evidence in REAL-SERVICE-CERTIFICATION.md |
| P3 | M9: memory project choice, record kinds and import | The three items in MEMORY.md "Not yet done" | Unit and E2E tests; import validated and approval-gated |
| P4 | M4: OCR threshold calibration and languages | Calibrate `localOcr` thresholds on a synthetic real-site corpus; decide on extra language data | Recorded precision on a fixed corpus; an ADR for languages |
| P5 | Security: remove or adopt `HostPermissionManager` | Dead wrapper in `src/security/permissions` | No unused module; the inventory row becomes COMPLETE |

## Applied changes

Applied 2026-12-19 by session `session_01ViUghijP34vPorJ1F632FF` at the owner's request, through the GitHub REST API:

- **Labels:** the 12 labels in [Proposed labels](#proposed-labels) were created and applied to 68 issues. Numbers in a range that are pull requests were skipped.
- **Milestones:** all nine were created and assigned as listed in [Proposed milestones](#proposed-milestones). M4, M5, M8, M9 and M10 were then closed, because all their issues are closed.
- **New issues:**
  - P1 → #133
  - P2 → #134
  - P3 → #135
  - P4 → #136
  - P5 → #137
- **D3:** comments on #23 and #24 link PR #65. Both issues stay closed.
- **Not applied:** repository settings and branch protection (#46, owner only). No issue was opened or closed.

## Open work at this snapshot

- **Draft PRs:** #128 (#28 regression tests and #31 owner-initiated rollover); #130 (#37 Drive folder paging).
- **Owner-run live tests:** #5 (providers and Google OAuth), #42 (M7 live certification), #70 and #76 (Google Sheets).
- **Owner settings:** #46 (branch protection and the security settings in REPOSITORY-SECURITY-SETTINGS.md).
- **Governance:** #2 (this document, the [component inventory](COMPONENT-INVENTORY.md) and the [secret-hygiene evidence](SECURITY.md#secret-hygiene-evidence-2)).

To refresh this report, re-read the same endpoints, then update the snapshot, the table and the discrepancies. Do not edit GitHub state without the owner.

## M7 research orchestration reconciliation (2026-12-19)

Issues #28–#38, #42 and #66, checked against `main` @ `723d0721c5c9563c9d2136baa03c0e52eebfaa95` plus the certification suite added at `b693a75` (`tests/integration/research-certification.test.ts`), by Session 02 (`session_01ViUghjGrPF1gc5zT75SBuh`). Each issue body's acceptance criteria and its comments were read through the REST API. Results: `npm test` 186 files, 2,863 tests passed at `b693a75`; `xvfb-run -a npm run test:e2e` 80 passed, 1 skipped, 0 failed; `npm run check:gates` exit 0; `npm run scan:private` no findings.

Status values:

- **met by fixtures**: implemented on main and covered by the cited synthetic tests (fake pages, mock pages, fake Drive and Sheets);
- **needs live**: the code exists, but the criterion depends on a real provider page or Google API that no fixture can prove; it waits for the owner pilot in [the owner guide](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot);
- **not met**: not on main (in-flight PRs are named).

The owner closed #28, #30 and #35 after this reconciliation (2026-12-19); the other issues stay open. At this snapshot #167 (automatic coordinator replacement after one approval, #31) had merged; #169 (project setup wizard, #29 and #66) merged after it.

### #28 Project registry: dynamic pools and coordinator generations

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Versioned schema, stable project and researcher IDs (never positional) | `registry.ts` (`REGISTRY_SCHEMA_VERSION`, `newAgentId`); `tests/unit/orchestration-registry.test.ts` (“IDs are not derived from positions…”) | met by fixtures |
| One active coordinator generation plus archived generations | `registry.ts`; same test file (“keeps exactly one active coordinator generation”); rollover tests | met by fixtures |
| Any number of Perplexity/Gemini researchers, 4 + 4 default, expandable | `configDraft.ts` `DEFAULT_NEW_ROSTER`; limit 50 per provider; `research-loop-pool-scale.test.ts` (1, 4, 10 per provider), `tests/integration/research-certification.test.ts` (1 + 4 + 4, 1 + 8 + 8, 10 + 10) | met by fixtures |
| Account/profile binding, Drive folder and register IDs, required/optional | `ResearcherAgent.account`, `RegistryDriveMapping`; registry tests (“bad account bindings”, “required-but-disabled”) | met by fixtures |
| Migrate legacy configs without data loss | `migrateLegacyLoopProject`, route `orchMigrateLegacy`; registry tests (“keeps legacy agent keys…”, “carries the legacy delivery gate’s master register…”) | met by fixtures |
| Reject duplicate IDs and cross-project access | registry tests (“rejects duplicate IDs…”, “isolates projects…”); `multi-project-scheduling.test.ts` | met by fixtures |
| Consumed by the engine (not a parallel engine) | linked loops (`orchestrationLink.ts`), unlinked loops as a derived pool (`legacyPool.ts`) | met by fixtures |

Assessment: Every criterion is met by fixtures, and none depends on a provider page. From the code and test evidence, this issue looks fully satisfied. Closing it is the owner's decision.

### #29 Project configuration UI

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Editor: add/remove/disable rows; provider, stable ID, URL, role, priority, required | `ProjectRegistryEditor.tsx`, `configDraft.ts`; `tests/unit/orchestration-config-draft.test.tsx`; `tests/e2e/project-config.spec.ts` (6 tests) | met by fixtures |
| Master prompt and Drive/register mappings | Drive folder and register fields in the editor; master prompt per project through the “Master prompts” view (project override scope). Choosing a version inside project setup: setup wizard (#169) | met by fixtures |
| Bulk JSON import/export with warning; local-only storage | `exportDraftJson`/`importDraftJson`, `EXPORT_WARNING`; e2e “JSON export and import round-trip” | met by fixtures |
| Validation, roster-diff preview, destructive confirmation; invalid/duplicate/cancel keep prior config | `previewDraft`, `assertConfirmed`; e2e tests “invalid conversation URL…”, “removing an agent is destructive…”, “cancel and back…” | met by fixtures |
| No fixed four-agent limit | e2e “a new project starts with … four Perplexity and four Gemini rows … and stays expandable” | met by fixtures |
| Setup wizard (owner request 2026-12-19) | `src/research/orchestration/setupWizard.ts`, `wizardRoutes.ts`, `SetupWizard.tsx`; `tests/integration/setup-wizard.test.ts`, `tests/unit/setup-wizard-*.test.ts*`, `tests/e2e/setup-wizard.spec.ts` | met by fixtures |

Assessment: The issue's own criteria are met by fixtures. The owner-requested setup wizard (#169) is covered by unit, component and e2e tests on mock pages; live use is not certified.

### #30 Versioned master prompt library

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Global prompt and per-project overrides, editable | `promptLibrary.ts`, `PromptLibraryEditor.tsx`, routes `orchPrompt*`; `tests/unit/orchestration-prompt-library.test.ts`, `orchestration-prompt-routes.test.tsx`; `tests/e2e/prompt-library.spec.ts` | met by fixtures |
| Immutable versions with SHA-256 digest, history, activation, rollback keeps references | same tests | met by fixtures |
| Template validation; renders project, governance links, roster, current wave, pending assignments, register mapping | `PLACEHOLDERS`, `validateTemplate`, `renderMasterPrompt`; prompt-library tests | met by fixtures |
| Generation pinned to a version and digest; fails closed on a missing or altered version | `orchestrationLink.ts` (`pinGeneration`, `briefingPromptVersion`); `tests/integration/research-loop-prompt-pinning.test.ts` | met by fixtures |
| No private URLs or secrets committed | `npm run scan:private` and `check:privacy` pass | met by fixtures |

Assessment: Every criterion is met by fixtures, and none depends on a provider page. From the code and test evidence, this issue looks fully satisfied. Closing it is the owner's decision.

### #31 Coordinator rollover and atomic replacement

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Detect explicit context exhaustion or owner request | `detectContextExhaustion` (`adapters/chatgpt.ts`, `notices.ts`); `tests/unit/orchestration-context-exhaustion.test.ts`; `research-loop-rollover.test.ts` (“context exhaustion only proposes…”). Live ChatGPT wording not observed | needs live |
| Freeze dispatch; preserve pending work, old URL, wave IDs and researcher URLs | `rollover.ts`, `coordinatorRollover.ts`; `research-loop-rollover.test.ts` (“mid-wave…”); `tests/integration/research-certification.test.ts` (“manual rollover: researcher sessions, tabs and outstanding assignments are kept…”) | met by fixtures |
| Create the new private conversation and submit master prompt + recovery handoff | Manual path: the owner creates it and sends the handoff. Automatic after one approval (#167, merged): `autoRollover.ts`, `BrowserChatDriver.openNewChat`; `tests/integration/research-loop-rollover-auto.test.ts` (one approval per intent, recorded steps, no retype after an unclear send, at most one resend after a definite "not sent"). Live ChatGPT new-chat page not observed | met by fixtures; needs live |
| Capture the actual URL; verify project identity; compare-and-set activation; roll back on failure | `captureConversationUrl`, `checkReady`, `activate`; `research-loop-pool.test.ts` (“captures the address the page shows…”), rollover tests (wrong project, wrong nonce, lost compare-and-set, cancel) | met by fixtures |
| Crash at every transition leaves exactly one active coordinator | `research-loop-rollover.test.ts` (“restart after "%s"…”, every transition) | met by fixtures |
| Unlinked loops | `localRollover.ts`; `research-loop-rollover-unlinked.test.ts` | met by fixtures |
| Live rollover on a real ChatGPT account | owner pilot step B5 (`RESEARCH-OWNER-GUIDE.md`); NOT EXECUTED | needs live |

Assessment: Implementation complete on main and fixture-certified, including automatic replacement after one approval (#167). Not closed: live ChatGPT behaviour (new-chat page, `/c/` address timing, reply timing) is not executed; it is pilot step B5 under #42.

### #32 ChatGPT browser adapter

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Navigation, composer submission, completion detection | `ChatPage.ts`, `profiles.ts`, `adapters/chatgpt.ts`; `loop-chat-page.test.ts`, `orchestration-adapter-chatgpt.test.ts`, `orchestration-adapter-hardening.test.ts` | met by fixtures |
| Extraction of N assignments; strict bounded parser; reject ambiguous/missing/stale; verify conversation and nonce | `coordinatorReply.ts`, `assignmentProtocol.ts`; `research-loop-coordinator-reply.test.ts`, `orchestration-assignment-protocol.test.ts` | met by fixtures |
| Reconcile uncertain submit; capture URL once; manual fallback | `dispatch.ts`; `research-loop-dispatch.test.ts`; adapter capture tests | met by fixtures |
| Real ChatGPT markup, notices and sign-in markers | selectors checked only against synthetic fixtures and mock pages; owner pilot NOT EXECUTED | needs live |

Assessment: Implemented and fixture-hardened. Open until an owner-authorized live check of the real ChatGPT page (pilot in docs/RESEARCH-OWNER-GUIDE.md).

### #33 Perplexity browser adapter

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Conversation identity, composer submission, completion and deep-research status | `adapters/perplexity.ts`, `profiles.ts`; `orchestration-adapter-perplexity.test.ts`, `orchestration-adapter-hardening.test.ts`, `loop-chat-page.test.ts` | met by fixtures |
| Quota/login/CAPTCHA detection; pause, never bypass or switch accounts | same tests; `research-loop-pool.test.ts` (usage-limit cooldowns) | met by fixtures |
| Structured Drive receipt extraction; any number of sessions | `assignmentProtocol.ts` receipts; pool-scale and `tests/integration/research-certification.test.ts` (8 per provider) | met by fixtures |
| Real Perplexity markup (deep-research and signed-out states are synthetic guesses) | owner pilot NOT EXECUTED | needs live |

Assessment: Implemented and fixture-hardened. Open until an owner-authorized live check of the real Perplexity page (deep research, signed-out state, limit wording).

### #34 Gemini browser adapter

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Account and conversation identity (`/u/N`), composer, completion | `adapters/gemini.ts`, `profiles.ts`; `orchestration-adapter-gemini.test.ts`, hardening tests | met by fixtures |
| Deep-research plan held for the owner (never clicked), progress, completion | same tests | met by fixtures |
| Quota/login/CAPTCHA, uncertain send, account mismatch; manual fallback | same tests; `multi-project-scheduling.test.ts` (account cooldowns) | met by fixtures |
| Real Gemini markup and `/u/N` redirect behaviour | owner pilot NOT EXECUTED | needs live |

Assessment: Implemented and fixture-hardened. Open until an owner-authorized live check of the real Gemini page (plan, progress, `/u/N`).

### #35 Assignment protocol for variable rosters

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Versioned envelope with project, wave, assignment and researcher IDs, provider, prompt, deliverables, destinations | `assignmentProtocol.ts` (`bia.assignments/v2`); `orchestration-assignment-protocol.test.ts` | met by fixtures |
| Several assignments per provider and per researcher | same (“allows several assignments…”) | met by fixtures |
| Reject unknown researchers, duplicates, stale/foreign envelopes, unauthorized destinations | same tests | met by fixtures |
| Frozen roster; every required researcher gets work; optional ones may be skipped; `required` from the roster, not the model | same (“requires every required researcher…”); `research-loop-pool.test.ts` (optional failure) | met by fixtures |
| Used by every loop (linked pools and unlinked v2 waves; v1 waves still readable) | `research-loop-protocol-v2.test.ts`, `legacy-protocol-v2.test.ts` | met by fixtures |

Assessment: Every criterion is met by fixtures. The protocol is text-level, and a coordinator that deviates gets a correction request. From the code and test evidence, this issue looks fully satisfied. Closing it is the owner's decision.

### #36 Pool scheduler and conversation leases

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Fair multi-project scheduling; a blocked project/researcher/provider stalls only its own work | `scheduler.ts`; `multi-project-scheduling.test.ts`; `tests/integration/research-certification.test.ts` (two projects interleaved) | met by fixtures |
| Per-provider and per-account caps and per-project parallelism enforced across projects | `planDispatch`; `multi-project-scheduling.test.ts` (“per-provider and per-account caps hold at every tick…”) | met by fixtures |
| Budgets and parallelism configurable by the owner | `SchedulerConfig` is code-only (`DEFAULT_SCHEDULER_CONFIG`); no UI; the defaults set no per-account cap | not met |
| Exclusive per-conversation leases with fencing token and expiry; stale worker refused | `leases.ts`; `multi-project-scheduling.test.ts`, `orchestration-leases.test.ts`; `tests/integration/research-certification.test.ts` (one lease per conversation at every step) | met by fixtures |
| Persist queue and cooldowns; recover after restart | IndexedDB stores; `orchestration-certification.test.ts` (restart), `tests/integration/research-certification.test.ts` (restart mid-wave) | met by fixtures |
| Add researchers between waves; roster snapshot per wave | pool-scale (“roster frozen”), `orchestration-certification.test.ts` (expansion) | met by fixtures |

Assessment: Engine-level guarantees are met by fixtures. Not met: scheduler limits (per-provider and per-account budgets, parallelism) are configurable only in code, not from the UI, and the defaults set no per-account cap.

### #37 Delivery receipts and independent Drive checks

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Per-assignment receipt binding project, wave, assignment, file, parent, revision, fingerprint | `deliveryReceipt.ts`; `orchestration-delivery-receipt.test.ts` | met by fixtures |
| Baseline revisions, content marker, expected sections, evidence IDs, folder ancestry | same tests | met by fixtures |
| Reject stale, empty, wrong-folder, duplicate, moved, trashed, inaccessible; AI claims never count | same tests; `research-loop-unified-gate.test.ts` (pool oracles); folder paging `drive-folder-paging.test.ts` | met by fixtures |
| Gate counts only extension-verified receipts | `research-loop-pool.test.ts`, `tests/integration/research-certification.test.ts` (content-checked receipts) | met by fixtures |
| Real Drive API responses and OAuth scopes | fake Drive only; owner pilot NOT EXECUTED (catalog DRV-006 proposed) | needs live |

Assessment: Every criterion is met against a fake Drive. The real Drive API and OAuth scopes are not exercised (live pilot). The owner can close this now and track the live part under #42, or keep it open until the pilot.

### #38 Master register reconciliation gate

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Read the register via Sheets; validate schema, evidence IDs, assignment linkage, duplicates | `registerGate.ts`; `orchestration-register-gate.test.ts` | met by fixtures |
| Missing, conflicting, stale rows, removed history or access denial block Next | same; `research-loop-unified-gate.test.ts` (master register tests); `orchestration-certification.test.ts` | met by fixtures |
| Send verified receipts before reconciliation; gate Next on it | `research-loop-pool.test.ts` (“keeps "Next" blocked until the master register records the wave”); `tests/integration/research-certification.test.ts` | met by fixtures |
| Projects kept apart in a shared register | `project_id` column; `tests/integration/research-certification.test.ts` (two projects), pool-scale cross-project tests | met by fixtures |
| Real Sheets read of a real register | fake Sheets only; owner pilot NOT EXECUTED | needs live |

Assessment: Every criterion is met against a fake Sheets port. A real register read is not exercised (live pilot). The owner can close this now and track the live part under #42, or keep it open until the pilot.

### #42 End-to-end certification

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Deterministic 4 + 4 fixtures, three waves, independent oracle | `orchestration-certification.test.ts`; `tests/integration/research-certification.test.ts` (1 + 4 + 4 save → tabs → click → wave → Next once) | met by fixtures |
| Expansion beyond four | `tests/integration/research-certification.test.ts` (1 + 8 + 8, 10 + 10); pool-scale | met by fixtures |
| Coordinator rollover mid-cycle | `tests/integration/research-certification.test.ts` (manual); automatic (#167) `research-loop-rollover-auto.test.ts` | met by fixtures |
| Restart | `tests/integration/research-certification.test.ts` (browser and worker restart mid-wave); e2e relaunch in `session-tabs-prefs.spec.ts` | met by fixtures |
| Concurrent projects | `tests/integration/research-certification.test.ts` (interleaved waves, exclusive leases) | met by fixtures |
| Separate authorized real-service certification with exact results | runbook and pilot in `RESEARCH-OWNER-GUIDE.md`; NOT EXECUTED | needs live |

Assessment: Fixture certification is complete: matrix in docs/M7-CERTIFICATION.md, all FIXTURE-CERTIFIED. The issue requires separate authorized live certification, which is NOT EXECUTED, so it stays open.

### #66 Session tabs from configured links

| Criterion | Evidence (file / test) | Status |
|---|---|---|
| Open one session, a project, or all projects; explicit confirmation for large batches (12, owner decision) | `SessionTabPlan.ts`, `sessionTabs.ts`; `session-tabs.test.ts`, `session-tabs-prefs.test.ts`, `tests/integration/research-certification.test.ts` (1 + 8 + 8 waits) | met by fixtures |
| Reuse/focus existing tabs; force-new-tab for owner requests; never touch leases | `session-tabs.test.ts`; `session-tabs-pool.test.ts` (“never acquire a lease…”) | met by fixtures |
| Group by project (named groups); roles in the dashboard | `session-tabs.test.ts` (“names each project group…”); e2e `session-tabs-prefs.spec.ts` | met by fixtures |
| Validate HTTPS provider URLs, account and conversation identity; refuse ambiguous/duplicate/unauthorized; skip archived/disabled | `session-tabs.test.ts`, `session-tab-plan.test.ts` | met by fixtures |
| Persist associations locally; recover after restart or closed tabs; follow rollover; pause on login/CAPTCHA/navigation | `session-tabs.test.ts`, `session-tabs-pool.test.ts`, `tests/integration/research-certification.test.ts` (restore 7 adopted + 2 reopened); e2e relaunch test | met by fixtures |
| Background opening, bounded creation, owner close/reopen; never close unrelated tabs | `session-tabs.test.ts` | met by fixtures |
| All six owner preferences verified end to end | e2e `session-tabs-prefs.spec.ts` (3 tests + relaunch), `session-tabs-prefs.test.ts`, `tests/integration/research-certification.test.ts` | met by fixtures |
| No prompt submitted by opening tabs | `session-tabs.test.ts`, `session-tabs-pool.test.ts`, `tests/integration/research-certification.test.ts` (no chat call before the click) | met by fixtures |
| Real Chrome restart of an installed extension | Playwright relaunch only; owner pilot step B4 NOT EXECUTED | needs live |

Assessment: Every acceptance criterion is met by fixtures and Playwright e2e, including all six owner preferences. Only a real Chrome restart of an installed extension has not been observed (pilot step B4). The owner can close this now or after the pilot.
