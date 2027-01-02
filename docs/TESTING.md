# Testing

Commands verified against package.json: `npm run typecheck`, `npm test`, `npm run build`, `npm run test:e2e`. Use npm ci for reproducible installation. See [development](DEVELOPMENT.md).

| Layer | Existing evidence | Gaps |
|---|---|---|
| Unit | tests/unit: DOM, policy, providers, research, tables, CI workflow invariants | adversarial multilingual controls, vision/workflows |
| Integration | tests/integration: controller, orchestration, persistence, publishing | crash boundaries, concurrent writes |
| E2E | tests/e2e: real Chromium extension, mock APIs | real OAuth/providers, long-running recovery |
| Agent evaluation | tests/eval/agent (`npm run eval:agent`): 68 scripted scenarios, with and without the completion checks; see [agent evaluation](AGENT-EVALUATION.md) | real models |
| Performance | tests/perf (`npm run bench:loop`, `bench:recovery`, `bench:idb`, synthetic, fake-indexeddb) and the opt-in `BENCH_E2E=1 npm run bench:tabs`; see [performance](PERFORMANCE.md) | real MV3 worker suspension, Chrome IndexedDB, loop at scale in real tabs, live providers |

Scenario catalog, independent oracles and the risk-to-test mapping: [BENCHMARKS](BENCHMARKS.md) (#58). It lists which risk-table oracles below now have executed tests and which remain proposed.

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

## Continuous integration (#12)

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`:

| Job | Steps (each with its own `timeout-minutes`) | Job limit |
|---|---|---|
| `checks` | `npm ci` → `npm run scan:private` → `npm audit --audit-level=high` → `npm audit signatures` → `npm run typecheck` → `npm test` → `npm run build` | 20 min |
| `e2e-shard` (4 runners) | `npm ci` → `npx playwright install --with-deps chromium` (version from the lockfile) → `xvfb-run -a npm run test:e2e -- <files of this shard>`; on failure, `test-results/` passes the privacy scan and is uploaded for 7 days, one artifact per shard | 25 min |
| `e2e` | Fails unless every shard succeeded, also when one was cancelled or timed out. The name to require in a branch rule | 5 min |

**E2E shards (#414).** [`scripts/e2e-shard.mjs`](../scripts/e2e-shard.mjs) deals the spec files out by measured duration, and a unit test proves that the shards together run every file once. New spec files are included automatically. If one shard becomes much slower than the others, update the durations at the top of the script. To add a shard, extend the `matrix` list in the workflow. To repeat one shard locally: `npm run test:e2e -- $(node scripts/e2e-shard.mjs 2/4)`.

Invariants, enforced by `tests/unit/ci-workflow.test.ts` (part of `npm test`, so a change that breaks them fails CI):

- **Least privilege:** `permissions: contents: read`; no `write` scope, no `pull_request_target`, no `secrets.*`. `actions/checkout` runs with `persist-credentials: false`.
- **Supply chain:** every action is pinned to a full commit SHA, with the tag as a comment. Dependencies install only with `npm ci` from `package-lock.json`. High and critical advisories fail the build, and registry signatures are verified.
- **Reproducibility:** the Node major comes from `.nvmrc` (22), and `package.json` `engines.node` matches. Playwright is pinned exactly, so CI installs the browser that version expects.
- **Failure propagation:** no `continue-on-error`, no `|| true`, no retries. `forbidOnly` is on in CI, so a committed `test.only` fails; Vitest also refuses `.only` when `CI` is set.
- **No live services:** CI uses only local mock servers (`tests/e2e/server.mjs`). Real-provider and OAuth smoke tests (#5) are opt-in, run outside CI, and need credentials that are never stored in the repository.

Tighten the audit threshold to `moderate` once the dependency tree allows it. Changing a pinned action means updating both the SHA and the tag comment. The test checks only the SHA format, so check upstream that the SHA belongs to the tag.

Last known `main` result before this change: run 50415889147 (`e4aa2bf`). `checks` passed. `e2e` failed in `vision.spec.ts:10`, because #25 now asks for approval before clicking an unlabelled icon button and the test did not expect it. The test now waits for that approval and asserts that nothing on the page changes before approval.

## Release and documentation gates
Dependency-free Node scripts under `scripts/` run in the CI `checks` job after the build; their pure functions are unit-tested in `tests/unit`. Run them all locally with `npm run check:gates` after `npm run build`.

| Command | Script | Fails on |
|---|---|---|
| `npm run check:privacy -- --dist dist` | `scripts/privacy-scan.mjs` | Secrets, private conversation/Drive URLs or email addresses outside reserved example domains (`example.com`, `.test`, `.example`, `.invalid`, `.localhost`) in tracked files or build output (#47, #44; rules in [PRIVACY.md](../PRIVACY.md#automated-release-gate)) |
| `npm run check:docs` | `scripts/check-docs.mjs` | Broken relative links or anchors (case-sensitive, GitHub slug rules), malformed Mermaid blocks, invalid `docs/schemas/*.json`, certification documents without an explicit `Status:` (#63) |
| `npm run check:inventory` | `scripts/component-inventory.mjs --check` | A path in [docs/COMPONENT-INVENTORY.md](COMPONENT-INVENTORY.md) that no longer exists, a new component missing from it, an invalid status, empty evidence, or a gap without an issue (#2) |
| `npm run check:sbom` | `scripts/sbom.mjs` | Installed tree differs from `package-lock.json`, unknown or strong-copyleft licenses, packages without registry source or `sha512` integrity (#52) |
| `npm run check:manifest -- --dist dist` | `scripts/manifest-audit.mjs` | A manifest permission, host permission or content script without a justification and live source evidence in `scripts/manifest-permissions.json` or a mention in `docs/CHROME-WEB-STORE.md`; disallowed package files (source maps, `.env`, tests, sources, keys); E2E or drifted packaged manifest (#60) |
| `npm run release:dry-run` | `scripts/release-dry-run.mjs` | Version drift between `package.json`, `extension/manifest.json` and the built manifest; missing `[Unreleased]` or version entry in `CHANGELOG.md`; missing LICENSE; package audit problems. Prints the checksum manifest digest and deterministic zip hash; reports publication blockers without failing (#51) |

`check:docs` never fetches external links; it lists their hosts as information. Its Mermaid check is structural, not a full parser: it checks the diagram type, balanced quotes and brackets, flowchart and state edges with a node on both sides, sequence messages with a sender, a receiver and text, and balanced `subgraph`/`loop`/`alt`/... `end` blocks (#2).

`npm run scan:history [-- <ref>]` (manual, not a CI gate) scans every line added in the history of a ref with the same rules as `check:privacy` and `scan:private`, and prints counts by class only. The latest sanitized result is in [SECURITY.md](SECURITY.md#secret-hygiene-evidence-2).
