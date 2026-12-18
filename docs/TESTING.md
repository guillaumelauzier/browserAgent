# Testing

Commands verified against package.json: `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`. Use npm ci for reproducible installation. See [development](DEVELOPMENT.md).

| Layer | Existing evidence | Gaps |
|---|---|---|
| Unit | tests/unit: DOM, policy, providers, research, tables | adversarial multilingual controls, vision/workflows |
| Integration | tests/integration: controller, orchestration, persistence, publishing | crash boundaries, concurrent writes |
| E2E | tests/e2e: real Chromium extension, mock APIs | real OAuth/providers, long-running recovery |
| Performance | no dedicated suite identified | budgets, memory, latency |

Historical M6 report records 320 Vitest and 23 Playwright passes; not independently rerun during governance audit. Real-service tests require explicit consent and credentials outside source/CI. Mock tests must not be described as real-service validation. Record commit, environment, command, exit status and failures.
