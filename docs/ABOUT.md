# About BrowserAgent

BrowserAgent is a local-first Chrome MV3 browser intelligence and research orchestration extension for researchers, developers and operators. Unlike fixed-selector automation, it interprets goals, locates semantic DOM targets, plans actions and records verification under human supervision.

## Current versus intended
Browser control, agent planning, table jobs and API-first research exist; real-service validation remains outstanding. Vision, reusable workflows, durable learning and specialized agent coordination are future work. See [roadmap](ROADMAP.md) and [M6 report](MILESTONE-6-REPORT.md).

## Principles
DOM first; vision fallback only with consent; provider independence; explicit approval; least privilege; verified outcomes; no blind retry of uncertain writes. Official APIs or user-assisted manual relay, not assumed consumer-site automation.

## Use cases
Structured web research, supervised browser tasks, spreadsheet enrichment and multi-model research rounds. Future long-running workflows must preserve checkpoints, budgets and user control.

## Product boundaries and audiences

Researchers need repeatable evidence collection and verified reports; operators need supervised browser and table workflows; developers need extensible provider and browser contracts. BrowserAgent is not a credential manager, unrestricted autonomous browser, or substitute for user authorization. Its differentiator is combining semantic targeting, planning, verification and recoverable research state with deterministic controls.

Long-term success means reliable completion of bounded objectives, transparent costs and failures, safe human escalation, and durable project knowledge. Evaluate these with reproducible task suites and independent outcome checks rather than model self-reports. See [roadmap](ROADMAP.md) for milestone gates.

## Audiences and use-case flows

| Audience | Flow | Human checkpoints |
|---|---|---|
| Operator | Describe a goal in the side panel → the agent drafts a task spec and plan → actions run through `BrowserController` → each action reports `verified`, `no_observable_change` or `failed`. | Site access grant, model-text consent, approval of sensitive actions, answers to agent questions. |
| Operator (tables) | Pick a Google Sheet or local CSV → map input/output columns → approve one plan → rows run, write back and read back; LinkedIn rows stay manual. | Plan approval, overwrite permission, manual LinkedIn entry, resume after column drift. |
| Researcher | Configure an existing coordinator conversation and researcher conversations → the loop dispatches assignments → Drive publication is verified read-only → `Next` only after the round barrier passes. | Consent for each provider site, confirmation of coordinator-proposed URLs, resolution of uncertain sends, manual document confirmation. |
| Developer | Extend providers, adapters or policies behind typed contracts and add deterministic tests. | Issue claim, review, owner merge decision ([governance](../GOVERNANCE.md)). |

## Capability matrix

Status reflects source and tests on `main`; "tested" means automated tests with mocks or fixtures, not live certification. Paths were checked to exist when this table was written.

| Capability | Status | Source | Test evidence |
|---|---|---|---|
| Browser control (navigate, tabs, waits) | Implemented, tested | `src/browser/BrowserController.ts` | `tests/integration/browser-controller.test.ts` |
| Semantic DOM targeting with ambiguity refusal | Implemented, tested | `src/browser/dom/ElementLocator.ts` | `tests/unit/element-locator.test.ts` |
| Interaction (click, type, scroll, select) | Implemented, tested | `src/browser/interaction/` | `tests/unit/interaction.test.ts` |
| Security policy and sensitive-action approval | Implemented, tested | `src/security/policy/SecurityPolicy.ts`, `src/security/approval/ApprovalManager.ts` | `tests/unit/security-policy.test.ts`, `tests/unit/approval-revalidation.test.ts` |
| Credential origin isolation | Implemented, tested | `src/security/credentials.ts` | `tests/unit/credential-isolation.test.ts` |
| Audit log | Implemented, tested | `src/security/audit/AuditLog.ts` | `tests/integration/audit-log.test.ts` |
| Agent planning and execution | Implemented, tested with mock model | `src/agent/orchestrator/ExecutionOrchestrator.ts` | `tests/integration/orchestrator.test.ts`, `tests/unit/agent-reasoning.test.ts` |
| Tab ownership and execution budgets | Implemented, tested | `src/agent/orchestrator/taskGuards.ts` | `tests/unit/task-guards.test.ts` |
| Table jobs (Sheets/CSV) | Implemented, tested with mock APIs | `src/jobs/TableJobRunner.ts` | `tests/integration/table-jobs.test.ts` |
| API/manual research (M6) | Implemented, tested with mock APIs | `src/research/ResearchOrchestrator.ts` | `tests/integration/research-orchestrator.test.ts` |
| Two-researcher browser loop (M7 initial) | Implemented, tested against local mock pages | `src/research/loop/ResearchLoopEngine.ts` | `tests/integration/research-loop.test.ts`, `tests/e2e/research-loop.spec.ts` |
| Dispatch ledger, no blind resend | Implemented, tested | `src/research/loop/dispatch.ts` | `tests/unit/loop-dispatch.test.ts` |
| Read-only Drive publication check | Implemented, tested with mock Drive | `src/research/loop/DriveVerifier.ts` | `tests/integration/research-loop.test.ts` |
| Versioned workflows (M5) | Implemented, tested with fixtures | `src/workflows/WorkflowRunner.ts` | `tests/integration/workflow-engine.test.ts` |
| OCR/visual target contracts (M4) | Contracts only; no OCR engine bundled | `src/vision/ocr.ts` | `tests/unit/vision-ocr.test.ts` |
| Expandable researcher rosters, coordinator rollover, master register verification | Planned (#28–#44) | — | — |
| Live provider compatibility | Not certified ([provider compatibility](PROVIDER-COMPATIBILITY.md)) | — | — |
| Local model routing, durable learning, specialized agents | Planned (#9–#11) | — | — |

## Non-goals

Not a credential or password manager; does not read cookies or type passwords, one-time codes or payment data. Does not bypass CAPTCHAs, logins, paywalls, rate limits or bot detection. Does not extract LinkedIn data. Does not create public sharing links, synchronize private configuration remotely or send telemetry. Does not run unattended without the browser open, and does not treat model output as authorization.

## Provider restrictions and manual approval

Consumer chat sites may restrict automation in their terms; the loop types only into conversations you configured, at one message at a time, and pauses on login, CAPTCHA or quota pages ([research loop](RESEARCH-LOOP.md)). Where automation is unsupported, use an official API or the manual relay. Sensitive actions, coordinator-proposed configuration, uncertain sends and retries of received prompts always require a person's decision ([security](SECURITY.md)).

## Measurable outcomes (targets, not current claims)

| Outcome | Target measure | Current evidence |
|---|---|---|
| Verified completion | Share of bounded tasks in a reproducible suite whose result is confirmed by an independent oracle | No benchmark suite yet |
| No duplicate external writes | Zero blind resends across crash/restart fault-injection runs | Unit/integration fixtures only |
| Safe escalation | Every ambiguous target, stale approval or uncertain send stops for a person | Unit/integration fixtures only |
| Research progression | Three consecutive waves with independently verified deliverables | Mock E2E only; live run NOT EXECUTED ([certification](REAL-SERVICE-CERTIFICATION.md)) |
| Privacy | Zero private identifiers in repository, CI logs or exports during release review | Release review not performed ([release certification](RELEASE-CERTIFICATION.md)) |
