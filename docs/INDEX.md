# Documentation index

Canonical entry point for project documentation. Each topic has one authoritative document; others link to it rather than repeating it. Owner for every document is the repository owner ([governance](../GOVERNANCE.md)); contributors propose changes by PR.

Status values: **Implemented** (describes code on `main`, with automated mock/fixture evidence where noted), **Proposed** (requirements or design not yet built), **Policy** (rules that apply now), **Historical** (a point-in-time record). Live certification: **Not certified** unless stated; no document here records a live-certified provider or release.

## Privacy

| Document | Audience | Status | Owner |
|---|---|---|---|
| [PRIVACY.md](../PRIVACY.md) | All | Policy; release requirements not yet certified | Repository owner |
| [Research loop security and privacy](RESEARCH-LOOP-SECURITY.md) | Developers, reviewers | Implemented (fixtures); known gaps listed | Repository owner |
| [CRM enrichment and ICP segmentation](CRM.md) | Owner, developers, reviewers | Implemented (fake/mock Sheets fixtures); LinkedIn manual-only; not live-certified | Repository owner |
| [Job search and applications](JOB-SEARCH.md) | Owner, developers, reviewers | Import, matching, approved answers and form filling, one-time submission and status export to a Sheet on the Applications page; synthetic fixtures, not live-certified | Repository owner |
| [Candidate profile and application drafts](CANDIDATE-PROFILE.md) | Owner, developers, reviewers | Implemented (synthetic tests); local only, no model, no submission | Repository owner |
| [CRM setup guide](CRM-SETUP.md) | Owner | Procedure: Google OAuth client, wizard, worksheet and mapping, ICP segments, manual review, preview/approve/sync, statuses and fixes; labels checked against code, not live-run | Repository owner |
| [Business facts from company websites](BUSINESS-WEBSITE-FACTS.md) | Developers, reviewers | Implemented (synthetic fixtures); not connected to the browser yet; not live-certified | Repository owner |

## Governance and contribution

| Document | Audience | Status | Owner |
|---|---|---|---|
| [GOVERNANCE.md](../GOVERNANCE.md) | All | Policy | Repository owner |
| [CONTRIBUTING.md](../CONTRIBUTING.md) → [detailed rules](CONTRIBUTING.md) | Contributors | Policy | Repository owner |
| [CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) | All | Policy | Repository owner |
| [SUPPORT.md](../SUPPORT.md) | Users | Policy (no SLA) | Repository owner |
| [AGENTS.md](../AGENTS.md), [CLAUDE.md](../CLAUDE.md) | Engineering agents | Policy | Repository owner |
| [Agent handoff](AGENT-HANDOFF.md) | Engineering agents | Policy | Repository owner |
| [Ownership and coordination](OWNERSHIP.md) | Contributors, agents | Policy; CODEOWNERS is Proposed | Repository owner |
| [Issue/PR examples](examples/ISSUE-EXAMPLE.md), [PR example](examples/PR-EXAMPLE.md) | Contributors | Synthetic examples | Repository owner |
| [Governance audit](AUDIT.md) | Reviewers | Historical (2026-12-18) | Repository owner |
| [Security and release-readiness audit](SECURITY-AUDIT-2026-12.md) | Reviewers, owner | Audit of #44/#46 on main e665826 (2026-12-20); NOT CERTIFIED | Repository owner |
| [Component inventory](COMPONENT-INVENTORY.md) | Reviewers, agents | Commit-pinned status of every component, checked by `npm run check:inventory` | Repository owner |
| [Backlog reconciliation](BACKLOG-RECONCILIATION.md) | Owner, agents | Historical (2026-12-19): issues, PRs, labels, milestones; proposed changes for the owner | Repository owner |

## Product and architecture

| Document | Audience | Status | Owner |
|---|---|---|---|
| [About](ABOUT.md) | All | Implemented/Proposed matrix with source and test paths | Repository owner |
| [Architecture](ARCHITECTURE.md) | Developers | Implemented (source of truth for module boundaries) | Repository owner |
| [Architecture decisions](ARCHITECTURE-DECISIONS.md) | Developers | Accepted ADRs and Proposed entries | Repository owner |
| [AI architecture](AI-ARCHITECTURE.md) | Developers | Implemented; routing/learning Proposed | Repository owner |
| [Business records](BUSINESS-RECORDS.md) | Developers, reviewers | Implemented as pure types and functions (#343, synthetic fixtures); not used by the extension yet | Repository owner |
| [Registry checks and review queue](BUSINESS-REGISTRY-CHECKS.md) | Developers, reviewers | Implemented as functions (#368, synthetic fixtures); not used by the extension yet | Repository owner |
| [Partner and competitor worksheets](BUSINESS-SHEETS.md) | Developers, reviewers | Implemented as functions (#369, synthetic fixtures); not used by the extension yet | Repository owner |
| [Data architecture](DATA-ARCHITECTURE.md) | Developers | Implemented (IndexedDB v1–v4) | Repository owner |
| [Vision (M4)](VISION.md), [vision contracts](VISION-CONTRACTS.md), [OCR calibration](OCR-CALIBRATION.md) | Developers | Implemented (#3 closed): screenshots, point clicks, frames, visual checks, bundled local OCR; OCR calibrated on a synthetic corpus (#136); not live-certified | Repository owner |
| [Project profiles and run plans (#344)](PROJECTS.md) | Owner, developers | Implemented: profiles, page scope, reviewed run plans, background guard, Settings card; synthetic evidence only | Repository owner |
| [Site coverage (#348)](SITE-COVERAGE.md) | Owner, developers | Implemented: bounded page discovery and coverage map by route and role, from the run panel; synthetic evidence only | Repository owner |
| [Run panel (#370)](RUN-PANEL.md) | Owner, developers | Implemented: goal, plan, progress and comparison for the quick smoke check and the full UX audit; other kinds listed as unavailable; synthetic evidence only | Repository owner |
| [Workflows (M5)](WORKFLOWS.md) | Developers | Implemented (#4 closed): engine, budgets, profiles, Workflows page, authoring and form editor | Repository owner |
| [Deterministic form interactions (#239)](FORM-INTERACTIONS.md) | Developers, owner | Implemented for supported controls (synthetic fixture, jsdom and headless Chromium evidence, `npm run bench:forms`); engine gaps with patches awaiting Session 01; owner live check not run; not live-certified | Repository owner |
| [Roadmap](ROADMAP.md) | All | Plan | Repository owner |

## Operations and development

| Document | Audience | Status | Owner |
|---|---|---|---|
| [Operations](OPERATIONS.md) | Operators | Implemented controls; no full backup/restore; rollover manual | Repository owner |
| [Development](DEVELOPMENT.md) | Developers | Implemented | Repository owner |
| [Updating a local install](UPDATING.md) | Owner | Procedure; Chromium e2e and Linux transcript verified, macOS Chrome UI steps owner-run | Repository owner |
| [Visual checks](QA-VISUAL.md) | Developers, testers | Implemented (#350); tested on synthetic pages only, not certified on real sites; used by the full UX audit (#370) | Repository owner |
| [Testing](TESTING.md) | Developers, reviewers | Policy; synthetic performance suite implemented | Repository owner |
| [Accessibility checks (#351)](QA-ACCESSIBILITY.md) | Testers, developers | Implemented on synthetic pages: rules with criteria and exceptions, keyboard checks with real keys in Playwright, manual checklist; not wired to the side panel; not run on real sites | Repository owner |
| [QA runtime checks (#352)](QA-RUNTIME-CHECKS.md) | Developers, reviewers | Implemented as modules: page observer, lab values, budgets, observations for the findings model (synthetic pages in Chromium, `npm run bench:qa-runtime`); no UI or journey uses it yet; not live-certified | Repository owner |
| [QA findings (#354)](QA-FINDINGS.md) | Developers, reviewers | Implemented as pure modules: redaction, fingerprints, states, priority, export check (synthetic fixtures, `npm run bench:qa-findings`); no checker or UI uses it yet; not live-certified | Repository owner |
| [Content review (#353)](QA-CONTENT-REVIEW.md) | Developers, reviewers | Implemented as pure modules and an unmounted panel: content map, rules for one audience, comparison, reviewer decisions, scoring rubric (synthetic pages; most unseen wording is missed; human scoring round open); not live-certified | Repository owner |
| [QA reports (#355)](QA-REPORTS.md) | Owner, developers | Implemented: Markdown, HTML, CSV and JSON reports, filters, owner notes, local storage (synthetic fixtures, `npm run bench:qa-reports`); fed by the full UX audit (#370); no Drive publication; not live-certified | Repository owner |
| [GitHub issues for QA findings (#356)](QA-GITHUB-ISSUES.md) | Owner, developers | Implemented: search for duplicates, preview, approval, post, reconciliation (mock GitHub API only, `npm run bench:qa-issues`); no real post made; not live-certified | Repository owner |
| [Benchmark scenario catalog](BENCHMARKS.md) | Developers, reviewers | Implemented catalog (executed vs proposed scenarios); no live scenarios executed | Repository owner |
| [Browser agent benchmark (#540)](AGENT-BENCHMARK.md) | Developers, reviewers | Implemented: 59 synthetic page states in Chromium, the page's own record against the extension's claim; known gaps named | Repository owner |
| [Speed and correctness checks (#372)](SPEED-CHECKS.md) | Owner, developers | Implemented: comparison of two builds, long-run scenarios, fixed limits in CI, time calibration (synthetic, Linux container); laptop and live runs NOT EXECUTED | Repository owner |
| [Frontend benchmark sites and answer key (#340)](QA-BENCHMARK-SITES.md) | Developers, reviewers | Implemented: five synthetic sites with controls, nine planted problem types, checked in Chromium; first score in [QA certification](QA-CERTIFICATION.md) | Repository owner |
| [QA certification on synthetic sites (#371)](QA-CERTIFICATION.md) | Owner, developers, reviewers | Harness implemented and run; the proposed gate is **not met** on five sites with unseen problems (3 of 5 critical, 15 of 22 objective problems, precision 20 of 42); met only on the first five, known sites; no leaks; not certified, owner's trial open | Repository owner |
| [Owner checklist: first QA run on five own projects (#371)](QA-OWNER-PILOT.md) | Owner | Procedure: read-only runs, reports as drafts, nothing published; not run yet | Repository owner |
| [Questions and checks about the page without the model (#238)](DOM-QUERIES.md) | Owner, developers | Implemented: supported phrasings, fallbacks, safety, synthetic benchmark (`npm run bench:domquery`); not live-certified | Repository owner |
| [QA user journeys (#349)](QA-JOURNEYS.md) | Developers, owner | Implemented engine: definitions, verified goals, read-back, teardown, reproduction; synthetic pages only, not wired to the panel; not live-certified | Repository owner |
| [Listing open tabs with a filter, without the model](TAB-INVENTORY.md) | Owner, developers | Implemented: origin, port, project and window filters over the task's own tabs, Chrome tab/window/group IDs; not live-certified | Repository owner |
| [QA retests (#357)](QA-RETESTS.md) | Owner, developers | Partly implemented: comparison of saved runs, owner results, history, project overview, retest comment, triggers, stop switch and the replay of four runtime checks (synthetic fixtures, `npm run bench:qa-retests`); journeys and other findings cannot be replayed yet; not live-certified | Repository owner |
| [Routine page actions without the model (#174, #238, #239)](ROUTINE-ACTIONS.md) | Owner, developers | Implemented: replace, clear, append, positions, dropdowns, combined routines; before/after benchmark against the owner's baseline (`npm run bench:routine`); not live-certified | Repository owner |
| [Performance and scalability](PERFORMANCE.md) | Developers | Implemented synthetic benchmark with measured results; budgets partly Proposed | Repository owner |
| [Performance architecture (#174)](PERFORMANCE-ARCHITECTURE.md) | Developers, owner | Specification (proposed): classifier, routing, reasoning, prompts, DOM delta, caching, warm-up, compilation, profiles, diagnostics metrics, live protocol | Repository owner |
| [Inference baseline (#174)](PERFORMANCE-BASELINE.md) | Developers, reviewers | Implemented `bench:inference`; synthetic, Linux container, modelled latency; not live | Repository owner |
| [Performance backlog (#174)](PERFORMANCE-BACKLOG.md) | Developers | Plan (PERF-01…PERF-25, owners and waves) | Repository owner |
| [Performance research (#174)](PERFORMANCE-RESEARCH.md) | Developers, owner | Research note: Ollama, llama.cpp, MLX, Drive changes feed and Sheets API facts from official docs (retrieved 2026-12-19), with implications and live open questions; nothing measured, not live-certified | Repository owner |
| [M3 Pro live performance runbook (#174 PERF-21)](PERF-M3-RUNBOOK.md) | Owner | NOT EXECUTED: owner-run procedure for Ollama on the M3 Pro (server checks, `bench:inference` live mode, profiles, synthetic-page tasks) and the Google live checks of #5 on test data; result template; nothing live-certified until the owner fills it in | Repository owner |
| [Performance before-and-after report (#174)](PERFORMANCE-REPORT.md) | Owner, developers, reviewers | Historical (2026-12-19): `bench:inference` on `24232be` vs `6f04c30`, per-item attribution, targets met and missed, security evidence; synthetic, Linux container, modelled latency; not live | Repository owner |
| [Read scheduling (#347)](READ-SCHEDULING.md) | Developers | Checks in background tabs and the batched table read are in use; synthetic tests | Repository owner |

## Research

| Document | Audience | Status | Owner |
|---|---|---|---|
| [Research (M6)](RESEARCH.md) | Developers, researchers | Implemented (mock-tested) | Repository owner |
| [Research architecture](RESEARCH-ARCHITECTURE.md) | Developers | Implemented | Repository owner |
| [Multi-project live certification checklist](LIVE-CERTIFICATION-CHECKLIST.md) | Owner | NOT EXECUTED: incremental owner checklist (tabs only, then 1, 3 and 5 target projects, fault drills) with a requirement trace | Repository owner |
| [Live certification results template](LIVE-CERTIFICATION-RESULTS-TEMPLATE.md) | Owner | Empty form: one result per step of the owner guide's pilot and the multi-project checklist | Repository owner |
| [Research owner guide](RESEARCH-OWNER-GUIDE.md) | Owner | Configuration, tab preferences, rollover, troubleshooting and the step-by-step authorized live pilot; live NOT EXECUTED | Repository owner |
| [Research tab control centre](RESEARCH-TAB-CONTROL-CENTRE.md) | Owner | Implemented (fixtures and mock pages): every browser tab, selection, open/import, assignment, per-session pause, restart re-binding; live NOT executed | Repository owner |
| [Research loop (M7)](RESEARCH-LOOP.md) | Researchers, developers | Implemented: two-agent loops and linked researcher pools of any size (fixtures and mock pages); not live-validated | Repository owner |
| [Research loop performance](RESEARCH-LOOP-PERFORMANCE.md) | Developers | Implemented: synthetic benchmark (`npm run bench:research`), page-quiet completion, settle notification and concurrent projects with before-and-after numbers (#174); multi-project simulation (1–16 projects, 9–144 tabs), engine-level runs, MV3 termination tests, design note, defects D1–D3 (fixed: step leases, orphan-lease reclaim, scheduler backoff), and separate SYNTHETIC and LIVE evidence tables (LIVE empty); not live-measured | Repository owner |
| [Research orchestration spec](RESEARCH-ORCHESTRATION.md) | Developers | Specification; marked parts implemented and fixture-certified | Repository owner |
| [Project-scoped research verification](RESEARCH-VERIFICATION.md) | Developers, Session 02 | Implemented (fake ports); per-project Drive/register boundaries, profiles, receipts and isolation check; not wired into the engine; not live-certified | Repository owner |
| [M7 integration contract](M7-INTEGRATION-CONTRACT.md) | Developers | Integration sequence and implementation status (engine wired for linked pools) | Repository owner |
| [Provider compatibility](PROVIDER-COMPATIBILITY.md) | All | Not certified; machine-checked fixture matrix | Repository owner |
| [Local models (Ollama, Qwen3)](LOCAL-MODELS.md) | Owner, users, developers | Implemented (synthetic servers); install and troubleshooting; not live-certified | Repository owner |
| [Local recovery validation](LOCAL-RECOVERY-VALIDATION.md) | Owner | Owner checklist and results template (#134); owner run NOT EXECUTED, scripted container run recorded | Repository owner |
| [Live retest of #144](LIVE-TESTING-144.md) | Owner | Instructions; live results pending the owner's retest | Repository owner |
| [Research protocol schemas](schemas/README.md) | Developers | Implemented contract and validator (v1); not yet used by the engine | Repository owner |
| [Research quality and provenance](RESEARCH-QUALITY.md) | Developers, researchers | Implemented pure functions; not yet wired into reports | Repository owner |
| [M6 report](MILESTONE-6-REPORT.md), [M7 report](MILESTONE-7-REPORT.md) | Reviewers | Historical | Repository owner |

## Security

| Document | Audience | Status | Owner |
|---|---|---|---|
| [SECURITY.md](../SECURITY.md) | All | Policy (private reporting) | Repository owner |
| [Security architecture and threat model](SECURITY.md) | Developers, reviewers | Implemented controls; acceptance gates Proposed | Repository owner |
| [Incident response](INCIDENT-RESPONSE.md) | Owner, contributors | Procedure; tabletop only, not exercised live | Repository owner |
| [Human verification (CAPTCHA) handling](HUMAN-VERIFICATION.md) | Owner, users, developers | Implemented (synthetic challenge pages); not live-certified | Repository owner |

## Certification

| Document | Audience | Status | Owner |
|---|---|---|---|
| [Real-service certification](REAL-SERVICE-CERTIFICATION.md) | Owner, reviewers | NOT EXECUTED | Repository owner |
| [M7 research orchestration certification](M7-CERTIFICATION.md) | Owner, reviewers | NOT CERTIFIED: fixture matrix FIXTURE-CERTIFIED; live NOT EXECUTED | Repository owner |
| [Perplexity live certification checklist (#33)](PERPLEXITY-LIVE-CERTIFICATION.md) | Owner, reviewers | NOT CERTIFIED: FIXTURE-CERTIFIED; live NOT EXECUTED (owner-supervised checklist) | Repository owner |
| [Gemini live certification checklist](GEMINI-LIVE-CERTIFICATION.md) | Owner, reviewers | NOT CERTIFIED: FIXTURE-CERTIFIED; live NOT EXECUTED (owner-supervised checklist) | Repository owner |
| [Live evidence template (Google OAuth, CRM Sheets test)](templates/live-evidence-template.md) | Owner | Fill-in template; no evidence recorded | Repository owner |
| [Live Google Sheets test runbook (CRM, #76)](LIVE-SHEETS-TEST.md), [synthetic test sheet](templates/crm-live-test-sheet.tsv) | Owner | NOT EXECUTED: owner-authorized, owner-run on a dedicated synthetic spreadsheet; rehearsed against the fake worksheet only | Repository owner |
| [RUN-02 workflow verification and owner pilot](RUN-02-PILOT.md) | Owner, developers | CRM restart checks implemented (fake sheet); marketing, application and business checks blocked on their tickets; live NOT EXECUTED | Repository owner |
| [Release certification](RELEASE-CERTIFICATION.md) | Owner, reviewers | NOT CERTIFIED | Repository owner |
| [Independent QA release-blocker register](QA-RELEASE-BLOCKERS.md) | Owner, reviewers | NOT CERTIFIED: fixture and E2E verification at main `e665826`; open blockers QA-RB-01 to 03 | Repository owner |
| [Production certification report](PRODUCTION-CERTIFICATION.md) | Owner, reviewers | Historical (2026-12-19, main `f58c35d`): gate results, capability matrix, open live gates, owner-only settings; NOT CERTIFIED FOR PRODUCTION RELEASE | Repository owner |
