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

Last three include planned coverage; do not report as existing tests. Add fixtures under the relevant unit/integration/E2E directory. For performance record bounded action count, latency and memory with workload and environment; no invented thresholds. See #12–#27.

## Release and documentation gates
Dependency-free Node scripts under `scripts/` run in the CI `checks` job after the build; their pure functions are unit-tested in `tests/unit`. Run them all locally with `npm run check:gates` after `npm run build`.

| Command | Script | Fails on |
|---|---|---|
| `npm run check:privacy -- --dist dist` | `scripts/privacy-scan.mjs` | Secrets or private conversation/Drive URLs in tracked files or build output (#47) |
| `npm run check:docs` | `scripts/check-docs.mjs` | Broken relative links or anchors (case-sensitive, GitHub slug rules), malformed Mermaid blocks, invalid `docs/schemas/*.json`, certification documents without an explicit `Status:` (#63) |

`check:docs` never fetches external links; it lists their hosts as information. Its Mermaid check is structural (diagram type, balanced quotes and brackets), not a full parser.
| `npm run check:sbom` | `scripts/sbom.mjs` | Installed tree differs from `package-lock.json`, unknown or strong-copyleft licenses, packages without registry source or `sha512` integrity (#52) |
| `npm run check:manifest -- --dist dist` | `scripts/manifest-audit.mjs` | A manifest permission, host permission or content script without a justification and live source evidence in `scripts/manifest-permissions.json` or a mention in `docs/CHROME-WEB-STORE.md`; disallowed package files (source maps, `.env`, tests, sources, keys); E2E or drifted packaged manifest (#60) |
| `npm run release:dry-run` | `scripts/release-dry-run.mjs` | Version drift between `package.json`, `extension/manifest.json` and the built manifest; missing `[Unreleased]` or version entry in `CHANGELOG.md`; missing LICENSE; package audit problems. Prints the checksum manifest digest and deterministic zip hash; reports publication blockers without failing (#51) |
