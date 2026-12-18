# Architecture decisions

Accepted entries below summarize existing architecture and M6 report; proposals are not historical decisions.

| ADR | Context and options | Decision / rationale | Consequences | Status |
|---|---|---|---|---|
| 001 | Extension runtime | MV3 service worker and side panel | Worker can terminate | Accepted |
| 002 | Build plugin vs plain Vite | Separate ES module and IIFE builds; fewer dependencies | Two build targets | Accepted |
| 003 | DOM vs vision | DOM first; semantic targets and ambiguity refusal | Visual fallback pending | Accepted |
| 004 | Synthetic vs CDP input | Synthetic default; avoids debugger permission | No trusted activation | Accepted |
| 005 | Always-on vs injected scripts | On-demand injection; least privilege | Host grants needed | Accepted |
| 006 | Direct calls vs facades | BrowserController and ModelProvider abstractions | Centralized contracts | Accepted |
| 007 | Implicit vs explicit consent | Explicit consent and human approval | User intervention | Accepted |
| 008 | Consumer UI vs API | Official APIs and manual relay | No assumed consumer automation | Accepted |
| 009 | Volatile vs durable state | IndexedDB and local settings | Migration and recovery needed | Accepted |
| 010 | Full Drive vs limited scope | drive.file and optional identity | Restricted destinations | Accepted |
| 011 | Blind retry vs reconciliation | Write-ahead sending and uncertain state | User resolves ambiguity | Accepted |
| 012 | Separate vs existing recovery | Extend existing orchestrator | Requires interface review | Proposed |

Evidence: [architecture](ARCHITECTURE.md), [security](SECURITY.md), [M6 report](MILESTONE-6-REPORT.md). New ADRs must record context, alternatives, decision, rationale, consequences, status and evidence commit.

## Individual decision records

### ADR-001 — Extension runtime

- Status: Accepted
- Context and alternatives: Extension runtime; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: MV3 service worker and side panel.
- Consequences: Worker can terminate.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-002 — Build plugin vs plain Vite

- Status: Accepted
- Context and alternatives: Build plugin vs plain Vite; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Separate ES module and IIFE builds; fewer dependencies.
- Consequences: Two build targets.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-003 — DOM vs vision

- Status: Accepted
- Context and alternatives: DOM vs vision; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: DOM first; semantic targets and ambiguity refusal.
- Consequences: Visual fallback pending.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-004 — Synthetic vs CDP input

- Status: Accepted
- Context and alternatives: Synthetic vs CDP input; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Synthetic default; avoids debugger permission.
- Consequences: No trusted activation.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-005 — Always-on vs injected scripts

- Status: Accepted
- Context and alternatives: Always-on vs injected scripts; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: On-demand injection; least privilege.
- Consequences: Host grants needed.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-006 — Direct calls vs facades

- Status: Accepted
- Context and alternatives: Direct calls vs facades; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: BrowserController and ModelProvider abstractions.
- Consequences: Centralized contracts.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-007 — Implicit vs explicit consent

- Status: Accepted
- Context and alternatives: Implicit vs explicit consent; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Explicit consent and human approval.
- Consequences: User intervention.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-008 — Consumer UI vs API

- Status: Accepted
- Context and alternatives: Consumer UI vs API; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Official APIs and manual relay.
- Consequences: No assumed consumer automation.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-009 — Volatile vs durable state

- Status: Accepted
- Context and alternatives: Volatile vs durable state; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: IndexedDB and local settings.
- Consequences: Migration and recovery needed.
- Evidence: [architecture](ARCHITECTURE.md) and [security](SECURITY.md).

### ADR-010 — Full Drive vs limited scope

- Status: Accepted
- Context and alternatives: Full Drive vs limited scope; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: drive.file and optional identity.
- Consequences: Restricted destinations.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-011 — Blind retry vs reconciliation

- Status: Accepted
- Context and alternatives: Blind retry vs reconciliation; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Write-ahead sending and uncertain state.
- Consequences: User resolves ambiguity.
- Evidence: [M6 report](MILESTONE-6-REPORT.md).

### ADR-012 — Separate vs existing recovery

- Status: Proposed
- Context and alternatives: Separate vs existing recovery; compare the selected approach with the alternative in the summary table above and the linked historical design.
- Decision and rationale: Extend existing orchestrator.
- Consequences: Requires interface review.
- Evidence: [AI architecture](AI-ARCHITECTURE.md) (proposal).
