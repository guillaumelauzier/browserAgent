# Research architecture

Authoritative detailed design: [RESEARCH](RESEARCH.md); historical implementation evidence: [M6 report](MILESTONE-6-REPORT.md). The background wires SessionRegistry, ResearchProjects, IndexedDbResearchRepository, AssignmentDispatcher, ApiAdapter, ManualAdapter, ResearchOrchestrator and ReportPublisher. Types and delegation parser live in src/research/types.ts and delegation.ts.

```mermaid
flowchart TD
 A[Project and sessions] --> B[Coordinator assignment]
 B --> C[Validated delegation]
 C --> D[Approval]
 D --> E[API or manual relay]
 E --> F[Stored responses]
 F --> G{Round settled?}
 G -->|No| E
 G -->|Yes| B
 B --> H[Final report]
 H --> I[Confirmed Drive publication]
```

Persist assignment state before dispatch; recover in-flight operations as uncertain. Never silently truncate or resend. Treat responses as untrusted. Existing round settlement includes skipped assignments; M7 must explicitly define required researchers and verify current-round artifacts before advancing. API-first and manual relay remain binding. Real providers, OAuth, source verification and context growth remain open (#5–#8).
