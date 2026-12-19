# Production certification report (Session 03)

Status: NOT CERTIFIED. Verdict: **NOT CERTIFIED FOR PRODUCTION RELEASE.**

Point-in-time evidence record for the gates defined in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md), which stays the authoritative gate list and status. This report does not change that status. Publishing anything (Chrome Web Store upload, git tag, GitHub release, uploaded artifacts) needs the owner's explicit approval, recorded in a release issue. The owner has **not** approved a release, and nothing was published, tagged, uploaded or signed while producing this report. No repository setting was changed.

- **Date:** 2026-12-19
- **Candidate:** `main` @ `f58c35d5119d2ca111cefbe3910abe47b132d91e` (merge of PR #146). Gates ran on that commit plus the release-readiness PR that adds this report and `npm run package` (scripts, docs and one unit test; no `src/` or `extension/` change, so the built package is the same).
- **Environment:** Linux x64, Node 22.23.5, npm 10.9.9, Playwright 1.66.0 with the preinstalled Chromium build, `xvfb-run`.
- **Scope:** mission tasks 18–20 (release gates, dependency and package validation, Chromium E2E, reproducible package, this report). Part of #46.

## Gate results

Exit code 0 is PASS. "NOT RUN" means the check was not executed here; it is not a pass.

| # | Command | Exit | Key output | Result |
|---|---|---|---|---|
| 1 | `npm ci` | 0 | `added 97 packages, and audited 98 packages`; `found 0 vulnerabilities` | PASS |
| 2 | `npm audit --omit=dev` | 0 | `found 0 vulnerabilities` | PASS |
| 3 | `npm audit` | 0 | `found 0 vulnerabilities` | PASS |
| 4 | `npm audit signatures` (CI step) | 1 | `npm error Failed to download`: this session's network proxy refuses the Sigstore TUF host | NOT RUN here (environment); CI runs it |
| 5 | `npm run typecheck` | 0 | `tsc --noEmit -p tsconfig.json`, no diagnostics | PASS |
| 6 | `npm test` | 0 | main: `Test Files 163 passed (163)`, `Tests 2448 passed (2448)`; with this PR: 164 files, 2453 tests passed | PASS |
| 7 | `npm run build` | 0 | `✓ built`; `dist/` 20 files | PASS |
| 8 | `npm run check:privacy -- --dist dist` | 0 | `693 text files scanned, 10 binary/oversized skipped, 27 allowlist entries, 0 findings (build output: dist)` | PASS |
| 9 | `npm run check:docs` | 0 | `0 problems` (15 external links not checked offline) | PASS |
| 10 | `npm run check:inventory` | 0 | `0 problems` | PASS |
| 11 | `npm run check:sbom` | 0 | `141 packages … strong-copyleft 0, unknown 0`; `check passed (0 problems)`; 12 `review:` lines for MPL-2.0 `lightningcss` platform binaries (dev, optional, not bundled) | PASS |
| 12 | `npm run check:manifest -- --dist dist` | 0 | `permissions 7, optional_permissions 1, host_permissions 0, optional_host_permissions 1 … 20 files inspected; 0 problems` | PASS |
| 13 | `npm run scan:private` | 0 | `Private-data scan passed: 677 tracked files, no findings.` | PASS |
| 14 | `npm run scan:history` | 1 | `348 commits, 117708 added lines scanned … 22 findings` | Known findings, all synthetic (below); not suppressed |
| 15 | `npm run release:dry-run` | 0 | `evidence complete; publication: BLOCKED (3 blockers); nothing was published` | PASS (evidence); publication BLOCKED |
| 16 | `npm run check:gates` | 0 | runs 8–12 and 15 in sequence; last line as 15 | PASS (publication BLOCKED) |
| 17 | Chromium E2E (below) | 0 | `69 passed (4.6m)`, `1 skipped` (70 tests, 1 worker) | PASS |
| 18 | Determinism: two clean builds, `npm run package` twice | 0 | identical SHA-256 manifests and zip (below) | PASS (one machine) |

### History scan findings (gate 14)

`scan:history` scans every line ever added. Its 22 findings fall into six rule classes. With `--details` (output kept private, as the script asks), every finding is in a test file, and each matched value is a synthetic fixture or canary built from `fixture-…`/`fixtureCanary…` names:

| Class | Findings | Where | Explanation |
|---|---|---|---|
| `chatgpt-conversation` | 6 in 3 commits | `tests/unit/orchestration-privacy.test.ts`, `tests/unit/coordinator-reply.test.ts`, `tests/perf/loop-scale.perf.test.ts` | Synthetic canary conversation URLs that privacy tests assert are never exported or logged |
| `gemini-conversation` | 4 in 3 commits | `tests/unit/orchestration-privacy.test.ts`, `tests/unit/unified-delivery-gate.test.ts`, `tests/perf/loop-scale.perf.test.ts` | Same, for Gemini-shaped URLs |
| `perplexity-thread` | 3 in 2 commits | `tests/unit/orchestration-privacy.test.ts`, `tests/perf/loop-scale.perf.test.ts` | Same, for Perplexity-shaped URLs |
| `google-doc` | 3 in 2 commits | `tests/integration/research-loop-delivery-gate.test.ts`, `tests/unit/orchestration-privacy.test.ts` | Synthetic document/spreadsheet URLs used as canaries |
| `google-drive` | 3 in 2 commits | `tests/fixtures/injection/corpus.ts`, `tests/unit/orchestration-privacy.test.ts` | Synthetic attacker/canary folder URLs in the prompt-injection corpus |
| `private:chatgpt-conversation` | 3 in 2 commits | `tests/unit/coordinator-reply.test.ts`, `tests/unit/unified-delivery-gate.test.ts`, `tests/integration/research-loop-unified-gate.test.ts` | The `scan:private` pattern for the same synthetic URLs |

The current tree is clean (`scan:private` and `check:privacy` report 0 findings, because the current values match reviewed allowlist entries). The history findings are older revisions of the same synthetic values. They need no history rewrite. To silence them, the owner can review and add their fingerprints to `scripts/privacy-allowlist.json`. This PR does not do that.

### Release dry-run blockers (gate 15)

The dry run reports no problems (exit 0) and three publication blockers, quoted verbatim:

| Blocker | Class |
|---|---|
| `CHANGELOG.md entry for 0.1.0 has no release date` | Owner action: dating the entry is part of an approved release |
| `release certification status is "NOT CERTIFIED", not CERTIFIED` | Live gate and owner action: needs the live gates below and an independent reviewer |
| `owner approval to publish is required and is never inferred by automation` | Owner action |

None is a code defect.

### Chromium E2E (gate 17)

Command: `npm run build:e2e && PLAYWRIGHT_BROWSERS_PATH=<preinstalled Chromium> xvfb-run -a npx playwright test --trace off` (whole suite, real extension in Chromium, local mock servers for models, Google APIs and chat sites).

Result: **70 tests, 69 passed, 0 failed, 1 skipped**, 4.6 minutes, exit 0. `npm run build:e2e` exited 0. The skipped test is the opt-in benchmark `tests/e2e/perf-session-tabs.spec.ts` (`test.skip(!process.env.BENCH_E2E, …)`; run with `npm run bench:tabs`), skipped by design. No failures, so no root-cause analysis or fix was needed. Specs covered: agent, browser control, coordinator rollover, CRM, data/Sheets, delegation, frames, local model, local OCR, memory, project config, prompt library, research (page, sources, source check, loop), session tabs, vision and workflows. All use local mock servers. None is live evidence.

### Reproducible package (gate 18)

- Two clean builds (`rm -rf dist; npm run build`, `SOURCE_DATE_EPOCH` = commit time `1797695623`) gave byte-identical `dist/` trees: 20 files, the same sorted `sha256sum` manifest (SHA-256 of the manifest `4109d489c9f334f3ef86ee3254f9d11d9888cdaa3d8beb860009d7d48fb8e279`).
- A build without `SOURCE_DATE_EPOCH` gave the same package digest. The build embeds no timestamp.
- `npm run package` run twice: both runs produced package digest `sha256:bc23571b1ebd64af1450ff9db1c774373eba58e4daad0553d7c9479a6f95257f` (20 files, 8,468,890 bytes) and zip `browser-intelligence-agent-0.1.0.zip` `sha256:1f04d72b6f46ed3f408255de1b2eaba4490203cab5db218781dc9cbaec5ebf23` (8,471,328 bytes). These match the digests `release:dry-run` reports for the same `dist/`. Unzipping the archive and running `sha256sum -c SHA256SUMS` passed for all 20 files.
- Not yet done: a rebuild on an independent machine, platform or toolchain. [RELEASE.md](RELEASE.md#reproducible-package) requires one before reproducibility is certified.

Recipe and install steps: [RELEASE.md](RELEASE.md#one-command-installation-package).

## Capability matrix

Four separate questions per area. **Implemented**: code on `main`. **Tested (mock/CI)**: automated tests with mocks, fakes or local fixture servers, run in CI. **Live-certified**: a recorded, owner-authorized run against the real service ([REAL-SERVICE-CERTIFICATION.md](REAL-SERVICE-CERTIFICATION.md)). None exists for any area. **Production-ready**: may be "yes" only if live-certified wherever live behaviour matters, and only together with the release gates.

| Area | Implemented | Tested (mock/CI) | Live-certified | Production-ready | Evidence |
|---|---|---|---|---|---|
| Agent core (orchestrator, planner, providers, recovery, delegation) | Yes | Yes: unit/integration with mock providers; `agent.spec.ts`, `delegation.spec.ts`, `local-model.spec.ts` | No: real model APIs (#5) and live local-model recovery (#134) not run | No | `src/agent/**`; `tests/integration/orchestrator.test.ts`, `recovery-orchestrator.test.ts`, `local-model-preflight.test.ts`; PR #145; [LOCAL-MODELS.md](LOCAL-MODELS.md) |
| Browser control (tabs, DOM, frames, interaction, verification) | Yes | Yes: jsdom unit tests; `browser-control.spec.ts`, `frames.spec.ts`, `session-tabs.spec.ts` | Not applicable as a service; behaviour on real third-party sites not certified | No (blocked by release gates and the live gates of the areas that drive it) | `src/browser/**`; `tests/integration/browser-controller.test.ts`, `navigation-and-bridge.test.ts` |
| Vision / OCR | Yes (#3, #15–#17 closed) | Yes: `vision.spec.ts`, `local-ocr.spec.ts`, `tests/integration/tesseract-real.test.ts` (bundled engine, synthetic images) | No: OCR thresholds not calibrated on real pages | No | `src/vision/**`; [VISION.md](VISION.md) |
| Workflows | Yes (#4, #18, #19 closed) | Yes: `workflows.spec.ts`; `tests/integration/workflow-*.test.ts` | Agent steps depend on a real model (#5): not run | No | `src/workflows/**`; [WORKFLOWS.md](WORKFLOWS.md) |
| Memory | Yes (#10 closed; #135 follow-up, PR #142) | Yes: `memory.spec.ts`; `tests/integration/memory-store.test.ts`, `memory-wiring.test.ts` | Not applicable (local IndexedDB only) | No (blocked by release gates only) | `src/storage/memory`; [MEMORY.md](MEMORY.md) |
| Research orchestration (M6, M7 loop, expanded M7) | M6 and the loop yes; expanded M7 partial (#28–#38, #42 open) | Yes: fixture certification `tests/integration/orchestration-certification.test.ts`; `research*.spec.ts`, `research-loop.spec.ts`, `coordinator-rollover.spec.ts` | No: [M7-CERTIFICATION.md](M7-CERTIFICATION.md) NOT CERTIFIED; real-service runbook NOT EXECUTED (#42, #5) | No | `src/research/**`; [RESEARCH-LOOP.md](RESEARCH-LOOP.md) |
| Google OAuth / Drive / Sheets | Yes | Yes: mock OAuth, Drive and Sheets in unit, integration and `data.spec.ts`/`research.spec.ts` | No: smoke matrix NOT EXECUTED (#5); no live Sheets run (#76) | No | `src/integrations/google-*`; `tests/unit/real-service-smoke.test.ts` |
| CRM (enrichment, ICP, review queue) | Yes; hardening PR #146 merged, #149, #147 and #148 pending | Yes: fake Sheets in `tests/integration/crm-*.test.ts` and `crm.spec.ts` | No: the owner declined a live Sheets test for now (#76 stays open) | No | `src/crm/**`; [CRM.md](CRM.md); PR #146 (merged), #149, #147, #148 |
| Security / privacy | Yes: approvals, policy, credential isolation, redaction, host permissions (#137, PR #141) | Yes: unit/integration, prompt-injection corpus, privacy canaries; `check:privacy`, `scan:private` | Partly: repository settings audited read-only (#46); admin protections missing (below) | No | [SECURITY.md](SECURITY.md), [THREAT-MODEL.md](THREAT-MODEL.md), [REPOSITORY-SECURITY-SETTINGS.md](REPOSITORY-SECURITY-SETTINGS.md) |
| Release / supply chain | Yes: SBOM and license gate, manifest audit, dry run, deterministic package (`npm run package`) | Yes: gates 1–18 above; `tests/unit/release-dry-run.test.ts`, `package-extension.test.ts`, `sbom.test.ts` | Independent rebuild not done; no provenance attestation or signed tag (owner decision, #46) | No | [RELEASE.md](RELEASE.md), [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md) |

## Open live gates

None of these has a recorded live pass. Each needs the owner, dedicated test accounts and authorization. No agent may mark them passed.

| Issue | Gate | State |
|---|---|---|
| #5 | Real-service smoke matrix: providers (success, revoked key, exhausted quota, unavailable capability) and Google OAuth scopes | Harness implemented; owner runs it locally; NOT EXECUTED |
| #134 | Live local-model recovery (Ollama, llama.cpp): server down, killed mid-generation, restart, model unloaded | Synthetic coverage only; owner-run step outstanding |
| #76 | Live Google Sheets CRM run on a dedicated test spreadsheet with synthetic contacts | Owner decision 2026-12-19: not now. CRM stays mock-tested |
| #42 | Expanded M7 real-service certification (waves, rollover, recovery) | NOT EXECUTED |

## Owner-only repository settings

Observed read-only (REST `GET`) on 2026-12-19; nothing was changed. These need the owner's admin access. Paths are from the GitHub web UI; on some accounts "Code security" is labelled "Advanced Security".

| Setting | Observed | Recommended | Where |
|---|---|---|---|
| Protection of `main` | No branch protection, no rulesets (`protected = false`) | Ruleset: require a PR, require status checks `checks` and `e2e`, block force pushes and deletion ([details](REPOSITORY-SECURITY-SETTINGS.md#recommended-main-ruleset-proposal-only-owner-applies-it)) | Settings → Rules → Rulesets → New ruleset → New branch ruleset |
| Dependency graph and Dependabot alerts | Alerts disabled | Enable both (also unblocks the dependency-review workflow) | Settings → Code security → Dependency graph; Dependabot alerts |
| Dependabot security updates | Disabled | Enable | Settings → Code security → Dependabot security updates |
| Private vulnerability reporting | Disabled | Enable (SECURITY.md asks for private reports) | Settings → Code security → Private vulnerability reporting |
| Code scanning | Default setup `not-configured` | Enable CodeQL default setup | Settings → Code security → Code scanning → CodeQL analysis → Set up → Default |
| Secret scanning, push protection | Enabled | Keep; consider validity checks and non-provider patterns | Settings → Code security → Secret Protection |
| Actions permissions, default `GITHUB_TOKEN` permissions | Not readable with this session's token | Read-only token; do not allow Actions to create or approve PRs; require SHA-pinned actions | Settings → Actions → General |
| Deployment environments | Not readable with this session's token | Add a protected environment with required reviewers before any release automation | Settings → Environments |
| Release immutability | Disabled (no releases) | Enable before the first release | Settings → General → Releases |
| Repository visibility | Public | Owner decision; recorded for context | Settings → General → Danger Zone |

## Known limitations

- Every Tested result uses mocks, fakes or local fixture servers. Mock results are not live compatibility.
- CRM hardening PRs #149, #147 and #148 are pending (open, stacked, merge in that order). They were tested with mocks only. The gates in this report ran on `main` without them, so they need the gates re-run after they merge.
- `npm audit signatures` could not run in this environment (network policy); CI runs it.
- Reproducibility was shown on one machine and toolchain only.
- No provenance attestation, signed tag or release immutability is configured.
- The component inventory lists 15 components as NEEDS VERIFICATION, 1 PARTIAL and 1 BLOCKED ([COMPONENT-INVENTORY.md](COMPONENT-INVENTORY.md)).
- Store listing, privacy disclosures and screenshots ([CHROME-WEB-STORE.md](CHROME-WEB-STORE.md)) were not reviewed for submission.

## Verdict

**NOT CERTIFIED FOR PRODUCTION RELEASE.** The automated, mock-based gates pass and the package is reproducible on this machine. The release is still blocked by: live gates #5, #134, #76 and #42 (no live pass recorded); missing admin protections (unprotected `main`, Dependabot alerts and private reporting off); no independent reviewer or independent rebuild; an undated changelog entry; and no owner approval. Publishing needs the owner's explicit approval after these are resolved. Automation in this repository never publishes.
