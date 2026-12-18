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
