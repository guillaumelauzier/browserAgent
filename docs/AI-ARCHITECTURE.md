# AI architecture

Existing modules: src/agent/interpreter/TaskInterpreter.ts, planner/TaskPlanner.ts, selector/ActionSelector.ts, context/ContextManager.ts, verification/ResultVerifier.ts, recovery/ErrorRecoveryManager.ts, orchestrator/ExecutionOrchestrator.ts and providers/OpenAICompatibleProvider.ts. The background composes the provider and routes actions through BrowserController. See [architecture](ARCHITECTURE.md).

```mermaid
flowchart TD
 A[User goal] --> B[Interpreter and planner]
 B --> C[Execution orchestrator]
 C --> D[Action selector and provider]
 D --> E[BrowserController policy and approval]
 E --> F[Verification]
 F --> C
 F --> G[Recovery or user escalation]
 G --> C
```

Provider independence is the goal; current implementation is OpenAI-compatible. Page content is untrusted. Consent, validated tools, action budgets and deterministic gates remain authoritative. Local Ollama/llama.cpp evaluation, capability routing, cost accounting and persistent learning are proposed, not verified features. Track #9–#11.
