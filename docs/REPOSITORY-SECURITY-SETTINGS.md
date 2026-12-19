# Repository security settings inventory

Issue #46. A **read-only** inventory of the GitHub repository's security settings for `guillaumelauzier/browserAgent`. No setting was changed: every observation below comes from a `GET` request. Administrative changes require the owner's approval and are listed as proposals, not applied. Protection is never disabled.

## How it was gathered

```bash
npm run audit:repo-security            # Markdown table
npm run audit:repo-security -- --json  # machine-readable
```

[`scripts/audit-repo-security.mjs`](../scripts/audit-repo-security.mjs) calls the authenticated GitHub CLI with `gh api -X GET -i <path>` (argument array, no shell) and classifies each response with the pure functions in [`scripts/repo-security-audit.mjs`](../scripts/repo-security-audit.mjs) (unit-tested in `tests/unit/repo-security-audit.test.ts`). The guard refuses any argument list that is not an explicit `GET` or that carries a body (`-f`, `-F`, `--field`, `--raw-field`, `--input`, `--method`), before `gh` is started.

States: **enabled** (the API shows the protection on), **disabled** (off or absent), **unavailable** (the endpoint could not be read with the audit's token or network path; the true state is not known), **unknown** (response not interpretable), **info** (descriptive, not a protection).

Results depend on the caller's token. Run by the owner (admin token), the `unavailable` rows will resolve to a real state.

## Observed state (2026-12-19)

All requests were `GET`; status is the HTTP status returned to the audit.

| Setting | State | Evidence | Endpoint | HTTP |
|---|---|---|---|---|
| Visibility / default branch | info | `visibility = public`, `default_branch = main` | `repos/{repo}` | 200 |
| Secret scanning | enabled | `security_and_analysis.secret_scanning.status = enabled` | `repos/{repo}` | 200 |
| Secret scanning push protection | enabled | `security_and_analysis.secret_scanning_push_protection.status = enabled` | `repos/{repo}` | 200 |
| Secret scanning non-provider patterns | disabled | `…secret_scanning_non_provider_patterns.status = disabled` | `repos/{repo}` | 200 |
| Secret scanning validity checks | disabled | `…secret_scanning_validity_checks.status = disabled` | `repos/{repo}` | 200 |
| Dependabot security updates | disabled | `…dependabot_security_updates.status = disabled` | `repos/{repo}` | 200 |
| Delete head branches on merge | disabled | `delete_branch_on_merge = false` | `repos/{repo}` | 200 |
| Merge methods | info | merge commit, squash and rebase allowed; auto-merge off | `repos/{repo}` | 200 |
| Web commit sign-off required | disabled | `web_commit_signoff_required = false` | `repos/{repo}` | 200 |
| Repository rulesets | disabled | empty list | `repos/{repo}/rulesets` | 200 |
| Rules applying to `main` | disabled | empty list | `repos/{repo}/rules/branches/main` | 200 |
| Classic branch protection on `main` | disabled | "Branch not protected" | `repos/{repo}/branches/main/protection` | 404 |
| `main` protected flag | disabled | `protected = false` | `repos/{repo}/branches/main` | 200 |
| Required status checks (CI) | disabled | `enforcement_level = off`, no contexts | `repos/{repo}/branches/main` | 200 |
| Dependabot alerts | disabled | "Dependabot alerts are disabled for this repository." | `repos/{repo}/dependabot/alerts?per_page=1` | 403 |
| Vulnerability alerts flag | unavailable | not permitted through the audit's network proxy | `repos/{repo}/vulnerability-alerts` | 403 |
| Dependabot automated security fixes | unavailable | not permitted through the audit's network proxy (repository field above shows security updates disabled) | `repos/{repo}/automated-security-fixes` | 403 |
| Code scanning default setup | disabled | `state = not-configured` (languages detected: actions, javascript-typescript) | `repos/{repo}/code-scanning/default-setup` | 200 |
| Code scanning alerts | unavailable | "Resource not accessible by integration" | `repos/{repo}/code-scanning/alerts?per_page=1` | 403 |
| Secret scanning alerts | unavailable | not permitted through the audit's network proxy | `repos/{repo}/secret-scanning/alerts?per_page=1` | 403 |
| Private vulnerability reporting | disabled | `enabled = false` | `repos/{repo}/private-vulnerability-reporting` | 200 |
| Actions permissions / SHA pinning policy | unavailable | not permitted through the audit's network proxy | `repos/{repo}/actions/permissions` | 403 |
| Default `GITHUB_TOKEN` permissions | unavailable | not permitted through the audit's network proxy | `repos/{repo}/actions/permissions/workflow` | 403 |
| Deployment environments | unavailable | not permitted through the audit's network proxy | `repos/{repo}/environments` | 403 |
| Published releases | disabled | no releases | `repos/{repo}/releases?per_page=5` | 200 |
| Release immutability | disabled | `enabled = false`, `enforced_by_owner = false` | `repos/{repo}/immutable-releases` | 200 |
| Dependabot version updates config | disabled on `main` at the time; **enabled since** (see [re-audit](#re-audit-2026-12-19-main-f41a3fa)) | `.github` holds `ISSUE_TEMPLATE`, `pull_request_template.md`, `workflows` | `repos/{repo}/contents/.github` | 200 |
| Dependency review workflow | disabled on `main` | workflows: `ci.yml` | `repos/{repo}/contents/.github/workflows` | 200 |
| OpenSSF Scorecard | disabled | no Scorecard workflow; Scorecard has no repository setting API | `repos/{repo}/contents/.github/workflows` | 200 |
| CodeQL advanced setup | disabled | no CodeQL workflow | `repos/{repo}/contents/.github/workflows` | 200 |

`{repo}` = `guillaumelauzier/browserAgent`. This agrees with the owner's earlier note on the issue (rulesets empty; branch protection, scanning, Dependabot and private reporting not readable through the connector; no settings changed) and adds the states that were readable on 2026-12-19.

## Already in the repository

- `SECURITY.md` (reporting policy) and `docs/SECURITY.md`, `docs/RESEARCH-LOOP-SECURITY.md`.
- `.github/workflows/ci.yml`: `permissions: contents: read`, `persist-credentials: false`, typecheck, unit tests, build and E2E on push to `main` and on pull requests. At the time of this inventory, actions were referenced by major tag; since #12 (PR #88) every action is pinned to a full commit SHA, enforced by `tests/unit/ci-workflow.test.ts`.
- `.github/pull_request_template.md`, issue templates.

### Added with this change (in-repo, non-administrative, reviewable)

- `.github/dependabot.yml`: weekly version-update PRs for npm and GitHub Actions (at most 5 open each; dev-dependency minor/patch grouped). Nothing merges automatically.
- `scripts/audit-repo-security.mjs` and `npm run audit:repo-security` to repeat this inventory.

### Dependency review workflow: withdrawn until the dependency graph is enabled

A `dependency-review` workflow was tried in PR #97. It failed with `Forbidden` on the dependency-graph compare API (run 50420601629, 2026-12-19): the repository's dependency graph is not enabled, and only the owner can enable it (Settings → Code security). The workflow is therefore not committed. Once the owner enables the dependency graph, add it as `.github/workflows/dependency-review.yml`:

```yaml
name: Dependency review
on:
  pull_request:
permissions:
  contents: read
jobs:
  dependency-review:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/dependency-review-action@bbc44d14a204704ccc493733616cd1e93a0321ec # v5.0.1
        with:
          fail-on-severity: high
```

The pinned commit is tag `v5.0.1`, a lightweight tag. The commit was fetched and checked on 2026-12-19.

## Proposed remediations (each requires owner approval; none applied)

| # | Proposal | Why |
|---|---|---|
| 1 | Add a ruleset (or classic protection) on `main`: require a pull request, require the `CI / checks` and `CI / e2e` status checks (and `Dependency review` once merged), block force pushes and deletion | `main` is unprotected; AGENTS.md assumes branch protection and that CI gates merges |
| 2 | Enable Dependabot alerts and Dependabot security updates | Alerts are disabled; security updates disabled |
| 3 | Enable private vulnerability reporting | `SECURITY.md` asks for private reports; the GitHub channel is off |
| 4 | Enable code scanning default setup (CodeQL for JavaScript/TypeScript and Actions) | Not configured; languages already detected |
| 5 | Enable secret scanning validity checks and non-provider patterns (where available for the account) | Secret scanning and push protection are on; these refine it |
| 6 | Set the default `GITHUB_TOKEN` permission to read-only and disallow Actions from approving PRs; consider requiring SHA-pinned actions | Could not be read by this audit; workflows already declare `contents: read` |
| 7 | ~~Pin `actions/checkout` and `actions/setup-node` in `ci.yml` to full commit SHAs~~ **Done** in #12 (PR #88); Dependabot keeps them current | Tags are mutable |
| 8 | Add an OpenSSF Scorecard workflow (pinned, read-only, `security-events: write` only for SARIF upload) | Not present |
| 9 | Enable release immutability before the first release | No releases yet; prevents tag/asset replacement later |
| 10 | Enable "Automatically delete head branches" | Many short-lived agent branches |

## Re-audit 2026-12-19 (main f41a3fa)

Issue #2. `npm run audit:repo-security` was run again, read-only (GET only), against `main` at `f41a3fa55991b8324e168b8d3436f6b62ca0b5d7`. No setting was changed. Compared with the table above:

- **Changed:** Dependabot version updates config is now **enabled** (`.github/dependabot.yml` is on `main`; Dependabot opened and the owner merged PR #112).
- **Unchanged:** every other row, including: no ruleset, no classic protection and `protected = false` on `main`; required status checks off; Dependabot alerts and security updates off; code scanning not configured; private vulnerability reporting off; release immutability off; no Dependency review, Scorecard or CodeQL workflow. The rows marked `unavailable` are still unreadable through this session's token and proxy.

The CI run for that commit (Actions run 50494616631, workflow `CI`) reports two check runs, **`checks`** and **`e2e`**. These names are what a ruleset's required status checks must list.

### Recommended `main` ruleset (proposal only; owner applies it)

Proposal 1 above in concrete form. It is not applied: only the owner can change repository settings, and agents must not.

| Rule | Value | Why |
|---|---|---|
| Target | default branch (`main`) | The only long-lived branch |
| Require a pull request before merging | on; 1 approval when a second reviewer is available (0 for a single-owner repository); dismiss stale approvals on new commits; require conversation resolution | Agents open draft PRs; the owner merges (AGENTS.md: no merge authority is implied) |
| Require status checks to pass | `checks` and `e2e` from GitHub Actions; require branches to be up to date | Both jobs of `.github/workflows/ci.yml`; `checks` runs typecheck, tests, build, privacy, docs, component inventory, SBOM, manifest and release dry run |
| Block force pushes | on | Preserves history; secret-hygiene evidence below assumes no rewrite |
| Restrict deletions | on | |
| Require linear history | optional | Squash merges are already allowed |
| Bypass list | repository admin only, for emergencies, recorded in the issue | Keeps an owner escape hatch auditable |
| Add `Dependency review` to required checks | only after the dependency graph is enabled and the workflow above is merged | It fails today with `Forbidden` |

### CI versus independent execution

CI evidence is not live certification. The `checks` and `e2e` jobs run against mocks, fakes and local fixture servers only (no job reads a secret, `tests/unit/ci-workflow.test.ts`). Real-provider, Google OAuth, Drive and Sheets behaviour is verified only by an owner-run, opt-in session (`npm run test:smoke:live`, #5; live Sheets for #76), recorded separately in [REAL-SERVICE-CERTIFICATION.md](REAL-SERVICE-CERTIFICATION.md). The [component inventory](COMPONENT-INVENTORY.md) marks those components NEEDS VERIFICATION until such a run is recorded.

## Limitations

- The audit ran with a non-admin token behind a network proxy; rows marked `unavailable` are not evidence that a setting is off.
- Organization- or enterprise-level policies (if the repository is moved) are not covered.
- The audit reads the remote default branch; files added in this change appear only after they reach `main`.
