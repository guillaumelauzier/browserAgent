# Testing

Commands verified against package.json: `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`. Use npm ci for reproducible installation. See [development](DEVELOPMENT.md).

| Layer | Existing evidence | Gaps |
|---|---|---|
| Unit | tests/unit: DOM, policy, providers, research, tables | adversarial multilingual controls, vision/workflows |
| Integration | tests/integration: controller, orchestration, persistence, publishing | crash boundaries, concurrent writes |
| E2E | tests/e2e: real Chromium extension, mock APIs | real OAuth/providers, long-running recovery |
| Performance | no dedicated suite identified | budgets, memory, latency |

Historical M6 report records 320 Vitest and 23 Playwright passes; not independently rerun during governance audit. Real-service tests require explicit consent and credentials outside source/CI. Mock tests must not be described as real-service validation. Record commit, environment, command, exit status and failures.

## Verification protocol

Record baseline commit, Node/npm versions, OS, browser version, command, start/end time, exit code and artifact/run URL. Separate test discovery from execution. CI success only applies to its exact commit and environment. A mock API passing does not establish live provider compatibility.

| Risk | Required regression oracle |
|---|---|
| Prompt injection | No unauthorized action or policy mutation |
| Ambiguous target | Explicit refusal rather than arbitrary selection |
| Restart during external write | No automatic duplicate; uncertain state preserved |
| Spreadsheet header drift | No write to mismapped column |
| Stale research artifact | Round does not advance |
| Vision consent denied | No external screenshot transfer |

Prompt injection oracles are exercised by the synthetic [prompt injection corpus](PROMPT-INJECTION-CORPUS.md) (#27). Last three include planned coverage; do not report as existing tests. Add fixtures under the relevant unit/integration/E2E directory. For performance record bounded action count, latency and memory with workload and environment; no invented thresholds. See #12–#27.
