# Repository security settings inventory

Issue #46. A **read-only** inventory of the GitHub repository's security settings for `guillaumelauzier/browserAgent`, plus an [owner runbook](#owner-runbook-applying-the-hardening-46) for applying the proposals. No setting was changed by an agent: every observation below comes from a `GET` request. Administrative changes require the owner's approval and are listed as proposals, not applied. Protection is never disabled.

## How it was gathered

```bash
npm run audit:repo-security            # Markdown table
npm run audit:repo-security -- --json  # machine-readable
```

[`scripts/audit-repo-security.mjs`](../scripts/audit-repo-security.mjs) calls the authenticated GitHub CLI with `gh api -X GET -i <path>` (argument array, no shell) and classifies each response with the pure functions in [`scripts/repo-security-audit.mjs`](../scripts/repo-security-audit.mjs) (unit-tested in `tests/unit/repo-security-audit.test.ts`). The guard refuses any argument list that is not an explicit `GET` or that carries a body (`-f`, `-F`, `--field`, `--raw-field`, `--input`, `--method`), before `gh` is started.

States: **enabled** (the API shows the protection on), **disabled** (off or absent), **unavailable** (the endpoint could not be read with the audit's token or network path; the true state is not known), **unknown** (response not interpretable), **info** (descriptive, not a protection).

Results depend on the caller's token. Run by the owner (admin token), the `unavailable` rows will resolve to a real state.

## Read-only re-audit on 2027-01-01

Base `842737a51c1e9272d13f0739391209b6e6dde6df`. The current integration
credential can read the public settings below. Values in the earlier audits
refer to those audits' dates and credentials.

| Setting | State | Evidence |
|---|---|---|
| Rulesets and effective rules on `main` | Absent | `/rulesets` and `/rules/branches/main` both returned empty lists (200) |
| Protected flag and required status checks | Off | `/branches/main`: `protected=false`, enforcement off, empty contexts (200). The classic protection detail endpoint returned 403. |
| CI results on base | Passed | Check-runs API lists successful `checks`, `e2e` and all four `e2e-shard` jobs. |
| Dependabot version updates | Configured | `.github/dependabot.yml` is tracked. |
| Dependabot alerts | Disabled | Alert-list endpoint explicitly says alerts are disabled (403). The separate vulnerability-alerts and automatic security fixes endpoints were unavailable (403). |
| Secret scanning, push protection, non-provider patterns and validity checks | Unavailable | The repository response omitted all relevant `security_and_analysis` fields. Alert-list endpoint returned 403. |
| CodeQL and code scanning | Unavailable | Default setup and analyses endpoints returned 403. There is no advanced CodeQL workflow in this checkout. |
| Private vulnerability reporting | Disabled | `/private-vulnerability-reporting` returned `enabled=false` (200). |
| Actions permissions and workflow-token default | Unavailable | Both permission endpoints returned 403. Both tracked workflows declare `contents: read`, use full action SHAs, and disable credential persistence on checkout. |
| Dependency review and OpenSSF Scorecard | Absent | The workflow inventory returned only the standard CI and synthetic certification workflows (200). |
| Release immutability | Unavailable | The endpoint returned 403. The releases endpoint returned an empty list (200). |

`npm audit --omit=dev --json` and `npm audit --json` both reported zero
known vulnerabilities on this lockfile. This measures npm advisories at the
time of the audit. It leaves administrative enforcement and dependency graph
availability to the owner.

### Extension and workflow boundaries checked

- The production MV3 manifest declares no native messaging or external
  extension connection and requests site access at runtime. The background
  checks the same-extension page sender before routing UI commands or
  attaching a UI event stream. Research DOM wakeups have their own narrow
  handler. Session/local access restrictions have explicit failure
  reporting.
- Workflows run through the background policy and approval path. The durable
  ledger commits intent before a step, uses a transaction for its record and
  checkpoint, and distinguishes uncertain work after a restart. Sensitive
  actions keep their independent approval requirement.
- Page observations are treated as data. Domain and project checks happen
  outside the model. The current QA MCP process runs a fixed fixture command
  with an environment allowlist and sanitizes reported evidence. Its
  loopback transport assumes the local OS user and the owner's private tunnel.

The missing `main` enforcement and disabled private reporting remain
owner decisions under this issue. Restricted endpoints need an owner
credential for confirmation. No settings, credentials, or branch rules
were changed in this audit.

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
| Require status checks to pass | `checks` and `e2e` from GitHub Actions; require branches to be up to date | Jobs of `.github/workflows/ci.yml` (`e2e` sums up the `e2e-shard` runners, #414); `checks` runs typecheck, tests, build, privacy, docs, component inventory, SBOM, manifest and release dry run |
| Block force pushes | on | Preserves history; secret-hygiene evidence below assumes no rewrite |
| Restrict deletions | on | |
| Require linear history | optional | Squash merges are already allowed |
| Bypass list | repository admin only, for emergencies, recorded in the issue | Keeps an owner escape hatch auditable |
| Add `Dependency review` to required checks | only after the dependency graph is enabled and the workflow above is merged | It fails today with `Forbidden` |

### CI versus independent execution

CI evidence is not live certification. The `checks` and `e2e` jobs run against mocks, fakes and local fixture servers only (no job reads a secret, `tests/unit/ci-workflow.test.ts`). Real-provider, Google OAuth, Drive and Sheets behaviour is verified only by an owner-run, opt-in session (`npm run test:smoke:live`, #5; live Sheets for #76), recorded separately in [REAL-SERVICE-CERTIFICATION.md](REAL-SERVICE-CERTIFICATION.md). The [component inventory](COMPONENT-INVENTORY.md) marks those components NEEDS VERIFICATION until such a run is recorded.

## Re-audit 2026-12-19 (main 6b69b6d)

Session 03 re-ran the audit read-only (`npm run audit:repo-security`, then `scripts/admin/repo-security.sh` in its default dry-run mode) against `main` at `6b69b6dbf11e8be800d545cdf84ad9675ef506c5`. Every request was a `GET`, and no setting was changed. The results are the same as in the earlier re-audit:

| Endpoint (`repos/{repo}/…`, GET) | HTTP | Observed |
|---|---|---|
| *(repository)* | 200 | public, default branch `main`; secret scanning and push protection **enabled**; non-provider patterns, validity checks and Dependabot security updates disabled; `delete_branch_on_merge = false` |
| `rulesets`, `rulesets?includes_parents=true` | 200 | empty list |
| `rules/branches/main` | 200 | empty list |
| `branches/main/protection`, `branches/main/protection/required_status_checks` | 404 | "Branch not protected" |
| `branches/main` | 200 | `protected = false`, required checks `enforcement_level = off` |
| `vulnerability-alerts` | 403 | refused by this session's network proxy (true state unknown) |
| `automated-security-fixes` | 403 | refused by the proxy |
| `dependabot/alerts?per_page=1` | 403 | "Dependabot alerts are disabled for this repository." |
| `code-scanning/default-setup` | 200 | `state = not-configured`; languages detected: actions, javascript, javascript-typescript, typescript |
| `code-scanning/alerts?per_page=1` | 403 | "Resource not accessible by integration" |
| `secret-scanning/alerts?per_page=1` | 403 | refused by the proxy |
| `private-vulnerability-reporting` | 200 | `enabled = false` |
| `actions/permissions`, `actions/permissions/workflow`, `actions/permissions/selected-actions`, `actions/permissions/access` | 403 | refused by the proxy ("Access to this GitHub Actions path is not permitted") |
| `environments` | 403 | refused by the proxy |
| `releases?per_page=5` | 200 | no releases |
| `immutable-releases` | 200 | `enabled = false`, `enforced_by_owner = false` |
| `commits/6b69b6d…/check-runs` | 200 | check runs **`checks`** and **`e2e`**, app `github-actions` (id 15368), both `success` |

The required status checks in the ruleset below use exactly these names and this app id.

## Owner runbook: applying the hardening (#46)

Only the owner can change these settings: agents do not run `--apply`. [`scripts/admin/repo-security.sh`](../scripts/admin/repo-security.sh) runs on macOS with the system bash 3.2 and BSD tools, and uses your own `gh` login. The exact requests and bodies come from [`scripts/admin/repo-security-plan.mjs`](../scripts/admin/repo-security-plan.mjs), which is unit-tested in `tests/unit/repo-security-plan.test.ts`. Those tests also run the shell script against a stub `gh` and check that a dry run, `--verify` and an unconfirmed `--apply` send only `GET`s.

```zsh
brew install gh                         # once, if needed
gh auth login                           # your own account (repository admin)
cd ~/path/to/browserAgent && git pull   # your local clone, on main

scripts/admin/repo-security.sh          # 1. dry run: current state and the exact request per change; changes nothing
scripts/admin/repo-security.sh --apply  # 2. asks "Apply <change>? [y/N]" for each change that is not already in place
scripts/admin/repo-security.sh --verify # 3. re-reads everything and prints a PASS/FAIL table; exit 1 if anything is not in place
```

- **Choosing changes.** `--only <change-id>` limits any mode to one change, for example `--apply --only ruleset-main`.
- **Idempotent.** Each change is read first and skipped when it already passes. The ruleset is found again by its name (`main-protection (bia #46)`) and updated with `PUT` instead of being created twice. If you create it in the browser instead, use exactly that name so that `--verify` finds it.
- **Applying.** `--apply` needs a terminal for the confirmation. Without one (piped, or run from another tool) it applies nothing. A request that fails is reported, and the script moves on to the next change.
- **Evidence.** Paste the `--verify` table on #46. It holds no secrets.

| Change id | Proposal | Request (`repos/{repo}/…`) | Browser click path (Settings) |
|---|---|---|---|
| `ruleset-main` | 1 | `POST rulesets` (or `PUT rulesets/{id}`): target `~DEFAULT_BRANCH`; rules `deletion`, `non_fast_forward`, `pull_request` (0 approvals, dismiss stale approvals, conversation resolution required), `required_status_checks` (`checks`, `e2e` from GitHub Actions, branch must be up to date); bypass: repository admin role only | Rules → Rulesets → New ruleset → New branch ruleset. Name `main-protection (bia #46)`, Enforcement Active. Bypass list → Repository admin. Target branches → Include default branch. Rules: Restrict deletions; Block force pushes; Require a pull request before merging (Required approvals 0, Dismiss stale approvals, Require conversation resolution); Require status checks to pass (Require branches to be up to date; add `checks` and `e2e`, source GitHub Actions). Create |
| `vulnerability-alerts` | 2 | `PUT vulnerability-alerts` | Code security (named "Advanced Security" on some accounts) → Dependabot alerts → Enable |
| `automated-security-fixes` | 2 | `PUT automated-security-fixes` (after alerts) | Code security → Dependabot security updates → Enable |
| `private-vulnerability-reporting` | 3 | `PUT private-vulnerability-reporting` | Code security → Private vulnerability reporting → Enable |
| `codeql-default-setup` | 4 | `PATCH code-scanning/default-setup` `{"state":"configured","languages":["javascript-typescript","actions"],"query_suite":"default"}` | Code security → Code scanning → CodeQL analysis → Set up → Default; keep JavaScript/TypeScript and GitHub Actions; Enable CodeQL |
| `immutable-releases` | 9 | `PUT immutable-releases` | General → Releases → Enable release immutability |
| `actions-token-permissions` | 6 | `PUT actions/permissions/workflow` `{"default_workflow_permissions":"read","can_approve_pull_request_reviews":false}` | Actions → General → Workflow permissions → "Read repository contents and packages permissions"; clear "Allow GitHub Actions to create and approve pull requests"; Save |

**Trade-offs to accept before applying**
- **0 required approvals.** This is a single-owner repository. GitHub never counts the author's own approval, so with 1 required approval the owner could not merge without bypassing. The ruleset therefore requires a pull request, green `checks` and `e2e`, and resolved conversations, but no approving review. That stops direct pushes and force pushes and keeps CI as the gate, but nobody independently reviews the code before merging. Raise the count to 1 as soon as a second reviewer exists (in the ruleset, or `required_approving_review_count` in `rulesetBody()` followed by `--apply`).
- **Admin bypass ("Always").** This keeps an emergency escape hatch, for example when CI itself is broken. GitHub records each bypass in the ruleset's insights; note any bypass on the issue. To also stop admins pushing directly to `main`, change the bypass mode to "For pull requests only" in the ruleset.
- **"Require branches to be up to date".** Stacked agent PRs must be updated from `main` before each merge, which takes more CI runs but means the checks ran on exactly what gets merged.
- **CodeQL default setup** adds a CodeQL workflow run on pushes and PRs (Actions minutes; free for public repositories). Its alerts appear under Security → Code scanning.
- **Read-only `GITHUB_TOKEN`.** `.github/workflows/ci.yml` already declares `contents: read`, so CI is unaffected. Dependabot PRs use their own token.

Not covered by the script; change these in the browser if you want them:
- proposal 5, secret scanning validity checks and non-provider patterns: Code security → Secret Protection;
- proposal 10, delete head branches: General → Pull Requests → Automatically delete head branches;
- proposal 8, OpenSSF Scorecard: a workflow, not a setting;
- Dependency review: only after the dependency graph is enabled.

## Limitations

- The audit ran with a non-admin token behind a network proxy; rows marked `unavailable` are not evidence that a setting is off.
- Organization- or enterprise-level policies (if the repository is moved) are not covered.
- The audit reads the remote default branch; files added in this change appear only after they reach `main`.
