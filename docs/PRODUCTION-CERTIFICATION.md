# Production certification report (Session 03)

Status: NOT CERTIFIED. Verdict: **NOT CERTIFIED FOR PRODUCTION RELEASE.**

Point-in-time evidence record for the gates defined in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md), which stays the authoritative gate list and status. This report does not change that status. Publishing anything (Chrome Web Store upload, git tag, GitHub release, uploaded artifacts) needs the owner's explicit approval, recorded in a release issue. The owner has **not** approved a release, and nothing was published, tagged, uploaded or signed while producing this report. No repository setting was changed.

- **Date:** 2026-12-19; [gate register](#gate-register-on-main-84cb433-2026-12-20) updated 2026-12-20 on `main` @ `84cb433`
- **Latest candidate:** `main` @ `ec197768972563a6044dde604bb94b1f3a28b7e9` (after PRs #158–#173 merged), evidence only. See [Re-run after Session 03 round 2](#re-run-after-session-03-round-2).
- **Earlier candidate:** `main` @ `0cc131499cc9e631b4a5f61a0f98c5281f73f2ec` (after CRM PRs #146, #149, #147, #148 and PR #150 merged), plus this release-readiness PR (scripts, docs and one unit test; no `src/` or `extension/` change). See [Re-run after the CRM merges](#re-run-after-the-crm-merges). The first run, on `f58c35d` (merge of PR #146), is kept below for comparison.
- **Environment:** Linux x64, Node 22.23.5, npm 10.9.9, Playwright 1.66.0 with the preinstalled Chromium build, `xvfb-run`.
- **Scope:** mission tasks 18–20 (release gates, dependency and package validation, Chromium E2E, reproducible package, this report); the round 2 re-run also covers the status of mission items 1–20. Part of #46.

## Repeatable synthetic certificate

From a separate clean test checkout with the pinned Node version (do not replace the installed extension's build or browser profile), install the locked dependencies and browser, then execute the complete synthetic suite:

```bash
npm ci
npx playwright install chromium
npm run certify:all
```

On Linux the installed-extension tests require an available display (for example `xvfb-run -a npm run certify:all` after installing Chromium system dependencies). Use `npm run certify:all -- --list` for the fixed command list. The default local report is `qa-certification/full-report.json` (ignored by Git). It contains a candidate commit, dirty flag, stage durations and exit codes, and failed or blocked prerequisites; it deliberately contains no child output, account details, live task evidence or credentials. Independent stages continue after a failure. The command exits unsuccessfully if any stage failed or was blocked. Both synthetic site sets run independently (`certify:qa` and `certify:qa:2`); the second set's critical-blocker gate was not met in the last recorded measurement (see [QA certification](QA-CERTIFICATION.md)). A green first set is not a substitute. Neither repeat counts as new unseen-site evidence.

The suite covers unit/integration behavior, the private synthetic connector, privacy and dependency scans, the complete Node and headless-Chromium benchmark suites with separate browser prerequisites, installed-extension E2E, cold and warm synthetic browser workloads, QA runtime and tab timing, five-site QA scoring, and production build/integrity checks. Ordinary E2E omits opt-in benchmarks; separate stages execute those against mock providers. No live model or external account switch is inherited. A passing run means the synthetic commands succeeded and does not assert live provider behavior or authorize release. For the live stage, follow [real service certification](REAL-SERVICE-CERTIFICATION.md), including the eight-researcher wave, independent Drive readback, register, restart and multi-project checks.

## Gate register on main `84cb433` (2026-12-20)

A status register, not a re-run of the gate table below: it records where each production gate stands on `main` @ `84cb433b2013c6f4b23554d8301bcdd50b15e7d6` (merge of #276). Each gate is marked **fixture/mock-tested in CI**, **owner live step pending** or **owner approval required**; most are more than one. **No gate is live-certified**: no owner-executed run is documented for any of them. Synthetic benchmarks are never presented as live Apple Silicon certification.

**Production release requires every gate below to pass, including its owner live step, AND the owner's explicit approval** in a release issue. Neither exists today. Verdict unchanged: **NOT CERTIFIED FOR PRODUCTION RELEASE.**

| # | Gate | PRs on main | Fixture/mock-tested in CI | Owner live step pending | Owner approval required |
|---|---|---|---|---|---|
| R1 | Automated checks: typecheck, `npm test`, build, `check:privacy` (with the e-mail rule), `check:docs`, `check:inventory`, `check:sbom`, `check:manifest`, `release:dry-run`, Chromium e2e | #268 (e-mail rule) | yes (CI `checks` and `e2e` jobs) | — | — |
| R2 | Benchmarks as regression budgets: `bench:google`, `bench:inference`, `bench:routing` | #208, #267 | yes (CI `checks` job; synthetic, mock models, fake fetch) | live performance: [M3 Pro runbook](PERF-M3-RUNBOOK.md) A–D, B5 (routing qualification) | — |
| R3 | Google sign-in, scopes, revoke and re-consent (G1–G10) | #158, #163, #207 | yes (mock OAuth) | [G1–G10](REAL-SERVICE-CERTIFICATION.md#google-oauth-validation-through-the-extension-5) | dedicated test account |
| R4 | Google account isolation and Disconnect-until-Connect | #253 | yes (`google-account-isolation.test.ts`) | [LIVE-SHEETS-TEST S22](LIVE-SHEETS-TEST.md#s22-optional-a-second-google-account-account-isolation-5) steps 1–4 | second dedicated test account |
| R5 | Research verification: account-bound reads, wrong-account read as a sign-in hold, per-run folder memo, changes feed as a hint (full check every 5th) | #276, #278, #248, #244, #270 | yes (fixture ports, fake fetch; `bench:google`) | [V1–V3](REAL-SERVICE-CERTIFICATION.md#account-bound-verification-and-drive-checks-live-steps), [runbook E3, E4, E6](PERF-M3-RUNBOOK.md#8-section-e-google-live-checks) | — |
| R6 | Delivery receipts (#37) and register gate (#38): fault matrix | #240 (with Session 02's #201, #228) | yes (`gate-faults-*.test.ts`, 240-run property test) | owner guide [Stage C](RESEARCH-OWNER-GUIDE.md#stage-c-delivery-holds-m03-owner-supervised-not-executed-yet); [multi-project checklist](LIVE-CERTIFICATION-CHECKLIST.md) | live pilot authorization and budget (#42) |
| R7 | CRM live Google Sheets (#70, #76) | #146–#149, #164, #246, #253 | yes (fake worksheet, mock Google API) | [LIVE-SHEETS-TEST](LIVE-SHEETS-TEST.md) S1–S21 (S22 optional) | authorized 2026-12-19; owner-run only |
| R8 | Deterministic form interactions | #257 (gaps on #239) | yes (`form-interactions.test.ts`, e2e, `bench:forms`) | [FORM-INTERACTIONS owner live check](FORM-INTERACTIONS.md#owner-live-check-m3-pro) | — |
| R9 | New-site approval: supervised mode asks before the model opens a site the task has not been on; autonomous mode does not (owner decision 2026-12-20; exfiltration-shaped addresses still ask in every mode) | #251, #269, #280 | yes (`security-policy-new-site.test.ts`, `supervised-new-site.test.ts`, `security-audit-regressions.test.ts`, `orchestrator.test.ts`) | a supervised fixture-page task that opens a new host (approval card); in autonomous mode the same task is not asked | — (decided; #280 merged after `84cb433`, in `1a2f812`) |
| R10 | Local model recovery (#134) and inference performance (#174) | #225, #252, #255 and the PERF items ([reconciliation](PERFORMANCE-BACKLOG.md#reconciliation-on-main-84cb433-2026-12-20)) | yes (mock servers, modelled latency) | [LOCAL-RECOVERY-VALIDATION](LOCAL-RECOVERY-VALIDATION.md), [M3 Pro runbook](PERF-M3-RUNBOOK.md) | — |
| R11 | Provider smoke matrix (#5) | #85, #158 | yes (synthetic replies) | [smoke harness](REAL-SERVICE-CERTIFICATION.md#opt-in-smoke-matrix-harness-5) | spending and dedicated provider test accounts |
| R12 | Expanded M7 real-service certification (#42) | Session 02 | yes (fixture certification) | [RESEARCH-OWNER-GUIDE Part 2](RESEARCH-OWNER-GUIDE.md#part-2-authorized-live-pilot), [checklist](LIVE-CERTIFICATION-CHECKLIST.md) | per-stage authorization and budget |
| R13 | LinkedIn manual-only safeguard | #148, #160, #161, #166 | yes (`linkedin-manual-navigation.test.ts`, `bench:guard`, routing invariants) | none: no step may automate LinkedIn | — (policy is fixed: the extension never navigates, scrolls, opens, reads or scrapes LinkedIn automatically) |
| R14 | Repository admin protections (#46) | — | read-only audit only | — | owner admin action ([below](#remaining-blockers)) |
| R15 | Release: changelog date, independent review and rebuild, publish approval | — | `release:dry-run` (publication BLOCKED) | — | **owner approval** in a release issue |

Resolved since this register was prepared: `npm run bench:idb` failed on `84cb433` (4 of 5 tests, `TurnConflictError`, a stale bench after the loop store's turn check). #284 fixed the bench only (the check is unchanged); it passes 5 of 5 on `36f04d7`. It is not in CI and not a release gate.

## Re-run after Session 03 round 2

Re-run on 2026-12-19 on `main` @ `ec197768972563a6044dde604bb94b1f3a28b7e9` (merge of PR #173), after PRs #158–#173 merged. Clean worktree (`git status --porcelain` empty), Linux x64, Node 22.23.5, npm 10.9.9, Playwright 1.66.0 with the preinstalled Chromium, `xvfb-run`. This section is evidence only: no `src/`, `extension/` or test change, nothing published, tagged, uploaded or signed, and no repository setting changed. The earlier runs below are kept for comparison.

### Gate results (round 2)

Exit code 0 is PASS. "NOT RUN" is not a pass.

| # | Command | Exit | Key output | Result |
|---|---|---|---|---|
| 1 | `npm ci` | 0 | `added 97 packages, and audited 98 packages`; `found 0 vulnerabilities` | PASS |
| 2 | `npm audit --omit=dev` | 0 | `found 0 vulnerabilities` | PASS |
| 3 | `npm audit` | 0 | `found 0 vulnerabilities` | PASS |
| 4 | `npm audit signatures` | 1 | `npm error Failed to download`; the session proxy refused the Sigstore TUF host (HTTP 403) | NOT RUN here (environment); CI runs it |
| 5 | `npm run typecheck` | 0 | `tsc --noEmit -p tsconfig.json`, no diagnostics | PASS |
| 6 | `npm test` | 0 | `Test Files 209 passed (209)`, `Tests 3183 passed (3183)` | PASS |
| 7 | `npm run build` (from an empty `dist/`) | 0 | `✓ built`; `dist/` 20 files | PASS |
| 8 | `npm run check:privacy -- --dist dist` | 0 | `802 text files scanned, 10 binary/oversized skipped, 27 allowlist entries, 0 findings (build output: dist)` | PASS |
| 9 | `npm run check:docs` | 0 | `80 Markdown files, 676 links, 4 schema documents, 0 problems` (18 external links not checked offline) | PASS |
| 10 | `npm run check:inventory` | 0 | `102 components, 102 rows (COMPLETE 84, PARTIAL 1, PLANNED 0, BLOCKED 1, NEEDS VERIFICATION 16), 0 problems` | PASS |
| 11 | `npm run check:sbom` | 0 | `141 packages … strong-copyleft 0, unknown 0`; `check passed (0 problems)`; the same 12 `review:` lines (MPL-2.0 `lightningcss` platform binaries, dev, optional, not bundled) | PASS |
| 12 | `npm run check:manifest -- --dist dist` | 0 | `permissions 8, optional_permissions 1, host_permissions 0, optional_host_permissions 1, content_scripts 0; package dist: 20 files inspected, version 0.1.0; 0 problems` | PASS |
| 13 | `npm run scan:private` | 0 | `Private-data scan passed: 786 tracked files, no findings.` | PASS |
| 14 | `npm run scan:history` | 1 | `469 commits, 144420 added lines scanned, 5 lockfile/binary file diffs skipped, 26 findings` | Known findings, all synthetic (below); not suppressed |
| 15 | `npm run release:dry-run` | 0 | `evidence complete; publication: BLOCKED (3 blockers); nothing was published` (the same three blockers as the first run) | Evidence PASS; publication BLOCKED |
| 16 | `npm run check:gates` | 0 | runs 8–12 and 15; last line as 15 | PASS (publication BLOCKED) |
| 17 | Chromium E2E, full suite, 1 worker | 0 | `npm run build:e2e` exit 0; `91 passed (5.6m)`, `1 skipped` (92 tests) | PASS |
| 18 | Determinism: two clean builds, `npm run package` twice, plus a fresh clone | 0 | identical manifests and zip (below) | PASS (one machine); one evidence inconsistency found (below) |
| 19 | `npm run smoke:preflight` | 0 | `Preflight passed.`; `0 case(s) would send live requests` (below) | Offline check only; no live run |

Changes since the earlier runs, all explained by merged PRs: `permissions 8` (was 7) is `tabGroups`, added by PR #162 for named project tab groups. Its justification is in the manifest audit, which passed. The test, link and component counts grew with PRs #158–#173.

**Gate 14 (history).** 26 findings, by class: `chatgpt-conversation` 6, `gemini-conversation` 4, `google-doc` 3, `google-drive` 3, `perplexity-thread` 3, `chrome-extension-id` 2, `private:chatgpt-conversation` 3, `private:chrome-extension-id` 2. This is the same set as the "26 findings in 8 commits" row in [SECURITY.md](SECURITY.md#secret-hygiene-evidence-2). The commit count grew from 393 to 469, and no new finding appeared. With `--details` (output kept in the session's private scratch space, not committed or posted), all 26 findings are in 8 commits that are ancestors of `83062f1`, all in `tests/` paths. No commit after `83062f1` added a finding. No credential class has a finding.

**Gate 17 (E2E).** Command: `npm run build:e2e && PLAYWRIGHT_BROWSERS_PATH=<preinstalled Chromium> flock <lock> xvfb-run -a npx playwright test --trace off`, with no spec filter. The skipped test is the opt-in benchmark `tests/e2e/perf-session-tabs.spec.ts`. New specs since the earlier runs: `build-info-update.spec.ts`, `google-setup.spec.ts`, `registry-backup.spec.ts`, `page-read.spec.ts`, `snapshot-lifecycle.spec.ts` and `session-tabs-prefs.spec.ts`. Every spec uses local mock servers. None is live evidence. The only network refusal logged was Chromium's own component updater host, which no test uses.

**Gate 18 (determinism).**

- Two clean `npm run build` runs in the worktree, and one in a fresh `git clone` of the same commit in another directory, gave the same sorted `sha256sum` manifest of `dist/` (20 files; SHA-256 of the manifest `b5ed2877ebf7b0f93fd67ff605e6647ebe800e194abd32f3595777de95e6be3a`). For that `dist/`, `release:dry-run` reports package digest `sha256:9562e42612e56fe9817494676896d228f2164622d4a4a4a253fcdc3d157a99c7` (8,671,988 bytes).
- `npm run package` ran twice in the worktree and twice in the clone. All four runs gave package digest `sha256:a11be5fe27f4a450fea8528a3fab5af6df86f410802deae6d3cb7790063e3ddc` (20 files, 8,672,010 bytes) and zip `browser-intelligence-agent-0.1.0.zip` `sha256:6d60da9de2bf51be32138503ad12bd360d10ac3e3c0708acafae54b70770e3b2` (8,674,442 bytes). Unzipping it and running `sha256sum -c SHA256SUMS` gave 20 of 20 OK.
- **Inconsistency (engineering gap, not fixed here).** A plain `npm run build` and `npm run package` give different digests for the same commit (22 bytes). The embedded build date is the same in both (`2026-12-19T20:25:00Z`, the commit time). The difference is the embedded `dateSource` field. `npm run package` sets `SOURCE_DATE_EPOCH` (`scripts/package-extension.mjs`), so the build records `source-date-epoch`. A plain build falls back to the commit time and records `commit`. The string appears in two bundles (11 bytes each). Each path is deterministic on its own. However, `release:dry-run` on a plain build reports a digest that differs from the digest of the package that `npm run package` produces. The earlier statement that "a build without `SOURCE_DATE_EPOCH` gave the same package digest" therefore no longer holds after PR #159. The comment in `package-extension.mjs` ("The build embeds no timestamp today") is also stale. Release evidence should quote the `npm run package` digest, or run `release:dry-run` with `SOURCE_DATE_EPOCH="$(git log -1 --format=%ct)"`.

**Gate 19 (`npm run smoke:preflight`), verbatim summary.** `OK Node version 22.23.5 matches .nvmrc (22)`; `OK Working tree clean at HEAD ec1977689725`; `WARN Candidate SHA BIA_SMOKE_CANDIDATE_SHA is not set`; `WARN Evidence folder BIA_SMOKE_EVIDENCE_DIR is not set`; `OK Gate closed: Real-service smoke is off`; `OK Case selection 17 of 17 case(s) selected`. All 20 `BIA_SMOKE_*`/`BIA_REAL_SERVICE_*` variables are `not set`, and all 17 cases are `NOT_RUN`. `Summary: 0 case(s) would send live requests; 0 of them can spend money.` `Preflight passed.` This is as expected: the live prerequisites (dedicated test keys, the gate variable, an evidence folder) exist only on the owner's Mac.

### Build identity

- Packaged `dist/manifest.json`: `"version": "0.1.0"`, `"version_name": "0.1.0 (ec1977689725)"`.
- `computeBuildInfo` (`scripts/build-info.mjs`) on the clean tree: `{"version":"0.1.0","commit":"ec197768972563a6044dde604bb94b1f3a28b7e9","dirty":false,"buildDate":"2026-12-19T20:25:00Z","dateSource":"commit"}`. The build date is the commit time (`git log -1 --format=%ct` = `1797711900`).
- **Settings → About this build**, with the packaged `dist/` loaded in Chromium (a throwaway Playwright probe, not committed): version `0.1.0`, commit `ec19776`, tooltip `Full commit: ec197768972563a6044dde604bb94b1f3a28b7e9`, date `2026-12-19T20:25:00Z`. No `-dirty` suffix. This matches the candidate commit. `build-info-update.spec.ts` checks the format of these values in CI. This probe checked the exact values once.

### Session 03 mission: feature status

Columns: **Implemented** (code on `main`, with PRs). **Tested** (automated, mock, fake or jsdom unless stated, with the test files). **Live-certified**: "Yes" only if an owner-posted live evidence comment exists on the issue. On 2026-12-19 none exists on #5, #44, #46, #70, #76, #134 or #42. **Production-ready**: "Yes" only if live-certified and unblocked.

| # | Item | Implemented | Tested | Live-certified | Production-ready |
|---|---|---|---|---|---|
| 1 | #5 provider and Google OAuth validation | Smoke harness (#85), macOS preflight and OAuth runbook (#158), evidence template (#173) | `real-service-smoke.test.ts`, `smoke-preflight.test.ts`, `google.test.ts`; preflight run above (offline) | No — pending owner live run (G1–G10, provider matrix) | No |
| 2 | #70 CRM enrichment and ICP | #99, #146–#149, #160, #164 | `crm-*.test.ts` (unit and integration), `crm.spec.ts` | No — pending owner live run | No |
| 3 | #76 Google Sheets sync | #99, #104, #146–#149, #160, #164 | `crm-sheets.test.ts`, `crm-append.test.ts`, `crm-sheets-client.test.ts`, `crm-routes.test.ts`, `crm.spec.ts`, `data.spec.ts` | No — pending owner live run (`LIVE-SHEETS-TEST.md`, authorized, not yet run) | No |
| 4 | #44 local-only privacy | #165, #171, #172 (gaps G1–G14) | `privacy-gaps.test.ts`, `export-warning.test.tsx`, `crm-export-warning.test.tsx`, `port-sender.test.ts`, `privacy-rollover-canary.test.ts`, `privacy-provider-canary.test.ts`, `orchestration-privacy.test.ts`, `registry-backup-card.test.tsx`, `registry-backup.spec.ts`; gates 8, 13, 14 | Not a live service; G11 (CI artifact scan) runs only on a failing CI e2e job and was not exercised | No (owner review; release gates) |
| 5 | #46 admin security | Owner-run `scripts/admin/repo-security.sh` (#158); nothing applied | `repo-security-plan.test.ts`, `repo-security-audit.test.ts`; read-only state below | No — owner admin action pending | No |
| 6 | Verify hyperlink extraction | #146, #149, #164 (HYPERLINK formula fallback) | `crm-profile-links.test.ts`, `crm-grid-read.test.ts`, `crm-sheets-client.test.ts` | No — pending owner live run | No |
| 7 | Stable contact and row identities | #146, #164 (re-key migration) | `crm-plan.test.ts`, `crm-lifecycle.test.ts`, `crm-sheets.test.ts`, `crm-live-test-fixture.test.ts` (S14) | No — pending owner live run | No |
| 8 | User-assisted LinkedIn review (manual only) | #148, #160, #161, #166 | `crm-review-queue.test.ts`, `linkedin-manual-navigation.test.ts`, `table-jobs.test.ts`, `crm.spec.ts`, `data.spec.ts` | No — pending owner live run | No |
| 9 | Contact capture and validation | #148, #160 | `crm-capture.test.ts`, `crm-panel.test.tsx` | No — pending owner live run | No |
| 10 | Configurable ICP | #99, #164, #173 (rationale wording) | `crm-icp.test.ts`, `crm-live-test-fixture.test.ts` (S7) | No — pending owner live run | No |
| 11 | Grey formatting (`#E0E0E0`) | #146 | `crm-formatting.test.ts`, `crm-sheets.test.ts`, `crm.spec.ts` | No — pending owner live run (S12) | No |
| 12 | Red formatting (`#F4CCCC`) | #146 | `crm-formatting.test.ts`, `crm-sheets.test.ts`, `crm.spec.ts` | No — pending owner live run (S12) | No |
| 13 | Spreadsheet update accuracy (RAW, read-back, conflicts, drift) | #146, #147, #164 | `crm-sheets.test.ts`, `crm-plan.test.ts`, `crm-mapping.test.ts`, `crm-live-test-fixture.test.ts` | No — pending owner live run (S11–S16) | No |
| 14 | Background sync and recovery | #148, #160, #164 | `crm-routes.test.ts`, `crm-lifecycle.test.ts`, `crm-panel.test.tsx`, `crm.spec.ts` (slowed mock write for pause) | No — pending owner live run (S17); pause mid-sync cannot be run live with 8 rows | No |
| 15 | Google setup wizard | #163 | `google-setup-wizard.test.ts`, `google-setup.spec.ts` | No — pending owner live run (S4, G1–G4) | No |
| 16 | CRM docs | #173 (`CRM-SETUP.md`, `LIVE-SHEETS-TEST.md`) | `crm-live-test-fixture.test.ts` (runbook rehearsal), `check:docs` | Not applicable (docs); used by the owner's live run | No (until the run) |
| 17 | Diagnostics page | #163, #173 (fix strings) | `diagnostics.test.ts`, `diagnostics-model.test.ts`, `diagnostics-build-facts.test.ts` | No — pending owner live run (S5, S20) | No |
| 18 | Install, update and rollback | #159 (`UPDATING.md`, `scripts/update-local.sh`), #172 (back up before update) | `build-info-update.spec.ts` (same-folder rebuild keeps ID and data), `build-info.test.tsx` | No — the macOS Chrome steps are owner-run and not verified | No |
| 19 | Reproducible packaging and version identification | #152, #159 | `package-extension.test.ts`, `build-info.test.tsx`, gates 12, 15, 18 | One machine plus a fresh clone only; no independent rebuild | No (the `dateSource` inconsistency above; independent rebuild) |
| 20 | Certification evidence | #152 and this re-run | All gates above | Not applicable | No: verdict NOT CERTIFIED |

### Repository admin state (read-only, 2026-12-19)

Only REST `GET` requests were made, and nothing was changed. The token reports `admin: true` on the repository, but the session proxy blocks some paths.

| Setting | Request | Readable? | Observed |
|---|---|---|---|
| Visibility | `GET /repos/{repo}` | Yes | public; default branch `main` |
| Branch protection on `main` | `GET …/branches/main/protection` | Yes | 404 `Branch not protected` |
| Rulesets | `GET …/rulesets`, `GET …/rules/branches/main` | Yes | `[]`, `[]`: none |
| Secret scanning, push protection | repository object `security_and_analysis` | Yes | both `enabled`; non-provider patterns and validity checks `disabled` |
| Dependabot security updates | repository object `security_and_analysis` | Yes | `disabled` |
| Dependabot alerts | `GET …/vulnerability-alerts` | No: proxy 403 | `GET …/dependabot/alerts` answers `Dependabot alerts are disabled for this repository` (403), so alerts are off |
| Private vulnerability reporting | `GET …/private-vulnerability-reporting` | Yes | `{"enabled":false}` |
| CodeQL default setup | `GET …/code-scanning/default-setup` | Yes | `state: not-configured` |
| Release immutability | `GET …/immutable-releases` | Yes | `{"enabled":false,"enforced_by_owner":false}`; no releases |
| Automated security fixes | `GET …/automated-security-fixes` | No: proxy 403 | — |
| Actions permissions, default token | `GET …/actions/permissions`, `…/actions/permissions/workflow` | No: proxy 403 | — |
| Environments | `GET …/environments` | No: proxy 403 | — |
| Secret-scanning alerts | `GET …/secret-scanning/alerts` | No: proxy 403 | — |

This is unchanged from the earlier observation below. Every recommended protection is still missing except secret scanning and push protection.

### Remaining blockers

**Owner live run**
- #5: provider smoke matrix (13 cases, which can spend money) and Google OAuth rows G1–G10 on the Mac (`npm run smoke:preflight`, then `npm run test:smoke:live`; [REAL-SERVICE-CERTIFICATION.md](REAL-SERVICE-CERTIFICATION.md)).
- #76: the authorized live Sheets runbook S1–S21 on a new synthetic spreadsheet ([LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md)). Post the S rows and two redacted Diagnostics reports on #76, and the G rows on #5. #70 depends on this run.
- #134: live local-model recovery ([LOCAL-RECOVERY-VALIDATION.md](LOCAL-RECOVERY-VALIDATION.md)).
- #42: expanded M7 real-service pilot ([RESEARCH-OWNER-GUIDE.md](RESEARCH-OWNER-GUIDE.md)).
- macOS Chrome install, update and rollback steps from [UPDATING.md](UPDATING.md).

**Owner admin action (#46).** Run `scripts/admin/repo-security.sh` (dry run), then `--apply` (y/N per change), then `--verify`. Its seven changes, as defined in `scripts/admin/repo-security-plan.mjs`:
1. `ruleset-main`: `POST /rulesets` creates "main-protection (bia #46)", active on the default branch. It restricts deletion, blocks force pushes (`non_fast_forward`), and requires a pull request (0 approvals, stale approvals dismissed, conversations resolved). It also requires the status checks `checks` and `e2e` (GitHub Actions), with branches kept up to date. Bypass: repository admin.
2. `vulnerability-alerts`: `PUT` enables Dependabot alerts.
3. `automated-security-fixes`: `PUT` enables Dependabot security updates.
4. `private-vulnerability-reporting`: `PUT` enables it.
5. `codeql-default-setup`: `PATCH` configures CodeQL default setup (javascript-typescript, actions).
6. `immutable-releases`: `PUT` enables release immutability.
7. `actions-token-permissions`: `PUT` sets the default `GITHUB_TOKEN` to read-only and stops Actions from creating or approving PRs.

The script does not change secret scanning (already on), validity checks, non-provider patterns, deployment environments or SHA-pinning policy. Those stay manual owner decisions ([REPOSITORY-SECURITY-SETTINGS.md](REPOSITORY-SECURITY-SETTINGS.md)).

**Owner release action**
- Date the `0.1.0` entry in CHANGELOG.md.
- [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) stays NOT CERTIFIED until the live gates pass and an independent reviewer signs off.
- Explicit publish approval in a release issue (`release:dry-run` blockers 1–3).

**Independent review**
- An independent reviewer of this evidence and of the live results.
- An independent rebuild on another machine or toolchain (RELEASE.md).

**Engineering gaps** (found or confirmed in this re-run; none fixed here)
- `npm run build` and `npm run package` give different digests for one commit (`dateSource` field; see gate 18). The `package-extension.mjs` comment about timestamps is stale.
- The registry backup (#172) covers researcher pools only. Master prompts, loop history and the other stores are not in it.
- Pause mid-sync cannot be exercised live with the 8-row synthetic sheet (single batch). It is covered only by fakes and the slowed e2e mock.
- LinkedIn link shorteners other than `lnkd.in` are not on the manual-only list (`MANUAL_ONLY_DOMAINS`). They are caught only after the page load lands on LinkedIn (`manualOnlyLandingRefusal`), not before navigation.
- G11 (privacy scan of `test-results/` before the CI artifact upload) runs only when a CI e2e job fails, and has not been exercised.

Verdict unchanged: **NOT CERTIFIED FOR PRODUCTION RELEASE.**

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


## Re-run after the CRM merges

Re-run on 2026-12-19 on `main` @ `0cc1314` merged into this PR's branch (all four CRM hardening PRs merged; PR #150 also merged). Same machine, Node and npm as above.

| Command | Exit | Key output | Result |
|---|---|---|---|
| `npm ci` | 0 | | PASS |
| `npm audit --omit=dev` | 0 | `found 0 vulnerabilities` | PASS |
| `npm run typecheck` | 0 | | PASS |
| `npm test` | 0 | `Test Files 171 passed (171)`, `Tests 2541 passed (2541)` | PASS |
| `npm run build` | 0 | | PASS |
| `npm run check:privacy -- --dist dist` | 0 | `703 text files scanned, 10 binary/oversized skipped, 27 allowlist entries, 0 findings` | PASS |
| `npm run check:docs` | 0 | `73 Markdown files, 533 links, 4 schema documents, 0 problems` | PASS |
| `npm run check:inventory` | 0 | `97 components, 97 rows (COMPLETE 80, PARTIAL 1, PLANNED 0, BLOCKED 1, NEEDS VERIFICATION 15), 0 problems` | PASS |
| `npm run check:sbom` | 0 | `check passed (0 problems)` | PASS |
| `npm run check:manifest -- --dist dist` | 0 | `20 files inspected; 0 problems` | PASS |
| `npm run scan:private` | 0 | `687 tracked files, no findings` | PASS |
| `npm run release:dry-run` | 0 | `evidence complete; publication: BLOCKED (3 blockers); nothing was published` (same three blockers as above) | Evidence PASS; publication BLOCKED |
| `npm run check:gates` | 0 | as above | PASS |
| Chromium E2E (full suite) | 0 | `71 passed (4.3m)`, `1 skipped` (opt-in benchmark) | PASS |
| `npm run package` (twice, the second from a clean `dist/`) | 0 | both: package digest `sha256:2d7d9e52403dbc396014bf7ba4bc2fb15c351a1c1707854b2dff4432977b5948` (20 files, 8,490,086 bytes); zip `browser-intelligence-agent-0.1.0.zip` `sha256:db3f306ee0298cb1bc865bd10a09c2712f571829ab0683f2af19fc0c7dc2f0ac` (8,492,524 bytes) | PASS (deterministic on one machine) |

Not run here: `npm audit signatures` (the session's network blocks the Sigstore host; CI runs it) and `scan:history` (unchanged since the first run: synthetic fixture URLs only). The verdict is unchanged: **NOT CERTIFIED FOR PRODUCTION RELEASE**.

## Addendum: version identification and local updates (items 18–19)

Added on 2026-12-19 by the version-identification PR (part of #46, #76). The verdict is unchanged.

- **What changed.** The build now embeds the version, the commit SHA (with `-dirty` when tracked files had uncommitted changes) and a build date (`SOURCE_DATE_EPOCH`, else the commit time). **Settings → About this build** shows them. As a result, the package digest is reproducible **per commit**: two builds of the same clean commit are byte-identical, but any new commit, even one that only changes docs, changes the embedded SHA and therefore the digest. Earlier digests in this report were measured before this change and cannot be compared with later ones.
- **Version consistency.** `package.json` (0.1.0) is the single source. `extension/manifest.json` keeps the `0.0.0` placeholder, the build writes 0.1.0 into `dist/manifest.json`, and the zip is named `browser-intelligence-agent-0.1.0.zip`. `check:manifest` (CI) now fails when the built manifest's version differs from package.json. Before, only `release:dry-run` and `npm run package` checked this.
- **`npm run package` twice** on branch commit `57b372a` (clean tree, `SOURCE_DATE_EPOCH` 1797698440): both runs gave package digest `sha256:11643700968cba5d6ba4bd254dc8b9dbe3c1ecdff60f7c2418853a1128796833` (20 files, 8,529,069 bytes) and zip `sha256:e0d89c96ead50ab93f52d934ee456170e32db3c14e9e0125c46ac6beddaf1e00` (8,531,507 bytes), with manifest version 0.1.0. A fresh clone of the same commit, in another directory, gave the same two digests. `sha256sum -c SHA256SUMS` passed on the unzipped archive.
- **Install and update (Linux container, Chromium).** `npm ci && npm run build` in a fresh clone passed the manifest audit, and the built `dist/` loaded in Chromium with Settings showing `0.1.0 57b372a 2026-12-19T16:40:40Z`. The [UPDATING.md](UPDATING.md) commands updated a clone from `8e91120` to the branch head. A rollback with `git switch --detach` was also exercised. The e2e spec `build-info-update.spec.ts` checks that a new build in the same folder keeps the extension ID, `chrome.storage.local` and IndexedDB data. The macOS Chrome UI steps are owner-run and not verified.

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
| CRM (enrichment, ICP, review queue) | Yes; hardening PRs #146, #149, #147 and #148 merged | Yes: fake Sheets in `tests/integration/crm-*.test.ts` and `crm.spec.ts` | No: owner-run live Sheets test authorized 2026-12-19, not yet run (#76 stays open) | No | `src/crm/**`; [CRM.md](CRM.md); PRs #146, #149, #147, #148 (merged) |
| Security / privacy | Yes: approvals, policy, credential isolation, redaction, host permissions (#137, PR #141) | Yes: unit/integration, prompt-injection corpus, privacy canaries; `check:privacy`, `scan:private` | Partly: repository settings audited read-only (#46); admin protections missing (below) | No | [SECURITY.md](SECURITY.md), [THREAT-MODEL.md](THREAT-MODEL.md), [REPOSITORY-SECURITY-SETTINGS.md](REPOSITORY-SECURITY-SETTINGS.md) |
| Release / supply chain | Yes: SBOM and license gate, manifest audit, dry run, deterministic package (`npm run package`) | Yes: gates 1–18 above; `tests/unit/release-dry-run.test.ts`, `package-extension.test.ts`, `sbom.test.ts` | Independent rebuild not done; no provenance attestation or signed tag (owner decision, #46) | No | [RELEASE.md](RELEASE.md), [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md) |

## Open live gates

None of these has a recorded live pass. Each needs the owner, dedicated test accounts and authorization. No agent may mark them passed.

| Issue | Gate | State |
|---|---|---|
| #5 | Real-service smoke matrix: providers (success, revoked key, exhausted quota, unavailable capability) and Google OAuth scopes | Harness implemented; owner runs it locally; NOT EXECUTED |
| #134 | Live local-model recovery (Ollama, llama.cpp): server down, killed mid-generation, restart, model unloaded | Synthetic coverage only; owner-run step outstanding |
| #76 | Live Google Sheets CRM run on a dedicated test spreadsheet with synthetic contacts | First owner decision 2026-12-19: not now. Later the same day the owner authorized an owner-run test; runbook [LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md) (PR #173). Not yet run; CRM stays mock-tested |
| #42 | Expanded M7 real-service certification (waves, rollover, recovery) | NOT EXECUTED |
| #5 | Google account isolation and Disconnect-until-Connect (S22 steps 1–4), account-bound verification and Drive checks (V1–V3) | Fixture-tested (#253, #276, #278, #248, #244, #270); NOT EXECUTED |
| #37, #38 | Delivery receipts and register gate against a real test folder and register | Fault matrix fixture-tested (#240); NOT EXECUTED |
| #174 | Live performance (M3 Pro runbook, `BENCH_LIVE`, routing qualification B5) | Synthetic benches only; NOT EXECUTED |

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
- CRM hardening PRs #146, #149, #147 and #148 are merged. They were tested with mocks only (fake Sheets, the e2e mock Google API); none of their behaviour against the live Google Sheets API is certified (#76).
- `npm audit signatures` could not run in this environment (network policy); CI runs it.
- Reproducibility was shown on one machine and toolchain only.
- No provenance attestation, signed tag or release immutability is configured.
- The component inventory lists 15 components as NEEDS VERIFICATION, 1 PARTIAL and 1 BLOCKED ([COMPONENT-INVENTORY.md](COMPONENT-INVENTORY.md)).
- Store listing, privacy disclosures and screenshots ([CHROME-WEB-STORE.md](CHROME-WEB-STORE.md)) were not reviewed for submission.

## Verdict

**NOT CERTIFIED FOR PRODUCTION RELEASE.** The automated, mock-based gates pass and the package is reproducible on this machine. The release is still blocked by: live gates #5, #134, #76 and #42 (no live pass recorded); missing admin protections (unprotected `main`, Dependabot alerts and private reporting off); no independent reviewer or independent rebuild; an undated changelog entry; and no owner approval. Publishing needs the owner's explicit approval after these are resolved. Automation in this repository never publishes.
