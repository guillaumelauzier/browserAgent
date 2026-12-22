# Independent security and release-readiness audit — 2026-12-20

**Scope:** issues #44 (local-only privacy) and #46 (repository security settings), reconciled against main
[`e665826`](https://github.com/guillaumelauzier/browserAgent/commit/e665826) and the 118 merge commits since the last
certification re-run at `ec19776` (`docs/PRODUCTION-CERTIFICATION.md`).

**Method:** static review of the source, tests, CI and scripts, plus GET-only reads of the repository settings through
the GitHub REST API. All code changes use synthetic fixtures. No setting was changed, nothing was published, tagged or
released, and no live provider, Google or network service was called.

**Verdict:** **NOT CERTIFIED FOR RELEASE.** This audit found no critical issue. Six medium or low gaps, and the medium–high navigation gap PI-1 (after the owner's decision), are fixed in this
change. Open items are listed with an owner or engineering action. Release stays blocked by the owner-only repository
settings (R1, R2) and the three existing release-dry-run blockers.

Severity scale: **Critical** (exploitable remotely with no user action), **High** (a likely leak or a bypass of an
approval gate), **Medium** (a realistic leak or gate gap that needs a specific page, file or configuration),
**Low** (defence in depth), **Info** (hardening or documentation).

## 1. Findings fixed in this change

Each finding has a regression test in `tests/unit/security-audit-regressions.test.ts`, unless the table names another
file. That test file fails on unpatched `e665826`: 29 of 71 tests fail, counted together with `privacy-gaps.test.ts`.

| ID | Area | Severity | Finding and evidence | Remediation |
|---|---|---|---|---|
| F1 | Private conversation URLs | Medium | Grok (`grok.com`, `x.com/i/grok`) and DeepSeek (`chat.deepseek.com`) are research platforms (`src/research/platforms.ts`), but their conversation URLs were not in the redactor's host list (`src/shared/privacy/redaction.ts`). They reached logs, the audit log (`redactAuditEntry`), panel errors and diagnostics unredacted, and neither repository scanner flagged them. `scan:private` also missed ChatGPT, Gemini and Perplexity share links and Claude chats, which `check:privacy` already flagged. | The redactor classifies Grok, DeepSeek and Claude conversation URLs. Both scanners have rules for them, and `scan-history` maps the new kinds. A structural test derives one synthetic conversation URL from **every** fixed-host entry in `PLATFORMS`. It asserts redaction, an audit log without the ID, and detection by both scanners, so a new platform without coverage fails CI. |
| F2 | Message authorization | Low | The `onMessage` sender gate (`extension/background/index.ts`) was correct, but its only test matched regexes anywhere in the file. The same `getURL('')` text appears in the `onConnect` handler, so the test still passed with the URL half of the gate deleted. | The listener calls the unit-tested `isExtensionPageSender` (`src/background/portSender.ts`), the same check as the event port. `privacy-gaps.test.ts` now slices the listener's body and asserts that the gate runs before `routeRequest`, and that only the dataless settle-wake runs before the gate. |
| F3 | Credential isolation | Medium | `scrubSecrets` (`src/security/credentials.ts`) is applied to logs, panel errors, the audit log and memory records. It left these intact: JWTs (`id_token`), Google refresh tokens, `client_secret`/`refresh_token`/`id_token`/`code` query parameters, `x-api-key:` headers, JSON `api_key`/`apiKey` fields, and Groq, Hugging Face and Slack token prefixes. | Patterns were added for each shape. A false-positive guard keeps ordinary diagnostics intact (`gpt-4o`, "token budget", "password field"). |
| F4 | Prompt injection / approval gate | Medium | `classifyAction` (`src/security/policy/SecurityPolicy.ts`) checked consequential labels only for `click`. Page-injected or workflow `check`/`select` actions on "Delete my account", "Enable auto-pay" or "Delete all data" options therefore ran without approval in supervised and autonomous modes. | `check` and `select` (including the chosen option's text) use the same English, multilingual and emoji label rules as clicks. Unlabeled boxes and routine options stay low risk. **Behaviour change:** a box labelled with a word from the consequential list (for example "Subscribe to newsletter") now waits for approval, as a click on the same label already did. `tests/e2e/browser-control.spec.ts` approves it. |
| F5 | Cross-project isolation | Medium | `pinnedPromptVersion` (`src/research/loop/orchestrationLink.ts`) loaded any pinned master-prompt version by ID without checking its scope. A crafted or edited registry backup, or a guessed `project:<other>#N` ID, could brief project A's coordinator with project B's private master prompt. | A pin must name this project's own scope or the global prompt. Otherwise the briefing fails closed, as it already does for a missing version. |
| F6 | Prompt injection | Medium | The combined interpret-and-plan call (PERF-10, `src/agent/planner/TaskPlanner.ts`) and `TaskInterpreter` put the active page's title in the user message unfenced and unsanitised. A hostile `<title>` could pose as part of the owner's instruction and shape the task spec and plan, which autonomous mode does not show for approval. | `describeActivePage` sanitises the URL and title, clips them, and puts them inside `<untrusted_page_content>`. Both system prompts say the fenced page data is never an instruction. |
| PI-1 | Prompt injection / exfiltration | Medium–High | Under the default domain policy (`open`), an agent `navigate`/`openTab` to a new origin was low risk in supervised and autonomous modes. Page text could therefore carry page or memory content to another host inside a URL without approval. Allowlist mode was the only defence. | **Owner decision 2026-12-20: implemented.** An agent navigation is now `sensitive`, so it is always shown for approval, in two cases. The first is a host outside the task's navigation scope (`src/security/policy/navigationScope.ts`); the second is a URL with more than 200 characters of query and fragment, or one parameter longer than 100. The scope covers sites the task has been on, hosts written in the owner's instruction, hosts in a plan the owner approved, and a workflow's `allowedDomains`. A delegated helper's instruction adds no hosts, and a bare site name in the instruction does not count. User actions and workflow action steps are unchanged. Threat model T2.8. |

## 2. Open findings: engineering

| ID | Area | Severity | Finding and evidence | Recommended remediation |
|---|---|---|---|---|
| ISO-2 | Cross-project isolation | Medium (release readiness) | The project-scoped verification from PR #201 (`createVerificationHub`, `createProjectVerifier` in `src/research/verification/projectScope.ts`) has no production caller. `docs/RESEARCH-VERIFICATION.md` says so. | Do not count it as a delivered control for #44 until it is wired in and covered by an e2e test. **Closed 2026-12-22:** #228 wired the hub into linked loops, and `tests/e2e/research-pool-wave.spec.ts` runs a pool wave through it (mock Drive and Sheets). |
| M2 | Message authorization | Low | Every extension page passes the sender gate equally, including the offscreen OCR document, which parses untrusted screenshots with WASM. | Accept `UiRequest`s only from `sidepanel/index.html` and named extension tabs. The offscreen document only answers the worker. |
| M3 | Message authorization | Info | The router casts payloads (`msg as UiRequest`). Only a few routes validate them at runtime. | Add per-route schema checks for routes that write settings, the registry or credentials. |
| G2 | Google OAuth | Low | `include_granted_scopes` means that once `drive.readonly` is granted, every later token carries it (`GoogleAuth.ts`). | Show the accumulated scopes in Settings. Offer a "reduce access" action (revoke, then reconnect with fewer scopes). |
| G3 | Google OAuth | Info | The web flow uses `response_type=token` (implicit). The `state` check and the `chromiumapp.org` redirect limit the risk. | Move to authorization code with PKCE when the client type allows it. |
| G4 | Local configuration | Low (unverified) | `storage.local` access-level restriction is best effort (`storageAccess.ts`). The provider API key is stored there in plaintext. If Chrome refuses the restriction, only a compromised renderer could read it, because the content script never touches storage. | Owner check (already requested in #44): look in the service-worker console for "could not restrict local storage to trusted contexts". The plaintext-at-rest limit is documented in Settings → Memory. |
| P1 | Permission minimization | Low | `manifest-audit` evidence is a plain substring match. The `identity` (`launchWebAuthFlow`) and `storage` (`chrome.storage.session`) evidence in `GoogleAuth.ts` matches only comments. | Strip comments before matching, or point the evidence at the call sites in `extension/background/index.ts`. |
| P3 | Permission minimization | Info (unverified) | `activeTab` may grant nothing when the action click opens the side panel. | Check manually in Chrome. Drop the permission if it is inert. |
| ISO-3 | Cross-project isolation | Low | A task's memory project is fixed to its first page (`taskMemory.ts`). Site A's verified memory stays in the prompt on site B. | Return no memory when the current site differs from the task's memory project, unless the owner picked the project. **Fixed 2026-12-22 (#44)** as recommended: `TaskMemory.contextFor`; tests in `task-memory.test.ts`. |
| ISO-4 | Cross-project isolation | Info | The conversation reference is an unsalted 32-bit FNV hash (`src/research/loop/isolation.ts`), so it is the same on every install and can collide. | HMAC-SHA-256 with a per-install salt. |
| PI-4 | Prompt injection | Low | Model-written PLAN and CURRENT STEP text is not sanitised (`ContextManager.ts`), unlike history lines. | Run it through `sanitizeUntrusted`. |
| WF-1 | Compiled workflows | Low (after F4) | Publishing a workflow does not show which steps will run without approval. | A per-step risk summary in the publish dialog, from `validateWorkflowDefinition` plus `classifyAction`. |
| WF-2 | Compiled workflows | Low | An author's `idempotent: true` makes `no_observable_change` count as success for non-read steps (`WorkflowRunner.ts`). Approval still applies. | Report the result as unverified instead. |
| WF-3 | Compiled workflows | Low | `back`/`forward` skip the domain check. On landing, only manual-only sites are checked, not the blocklist. The next step's tab check mitigates this. | Check the landing URL against the domain policy. |
| C1 | Private URLs | Info | The `custom` platform accepts any https host, so pattern redaction cannot recognise its URLs. Key-based redaction (`url`, `conversation…` keys become `[private]`) covers structured fields only. | Optional: also redact the configured URLs by exact value (canary-style) in the logger. **Fixed 2026-12-22 (#44):** configured `custom` addresses are masked by value (`rememberConfiguredUrl`); tests in `custom-url-redaction.test.ts`. |

**In place (verified):**
- **Messages and storage:** one sender-gated `onMessage` router. No `onMessageExternal`, `externally_connectable`, `web_accessible_resources`, declared content scripts or `host_permissions`. The event-port sender check is in place. Nothing uses `storage.sync`.
- **Google tokens:** held only in `chrome.storage.session`. Never returned by a route. Sheets and Drive never follow redirects with the bearer token. API keys are bound to their origin with `redirect: 'manual'`.
- **Every action is gated:** all actions go through `BrowserController.executeAction` → `classifyAction` → approval. This includes the interaction engine, click-verify, native route and fast paths, and PERF-09 verified steps only mark steps complete.
- **Workflows:** policy and approval apply on every replayed step. Templates fill text only. Published versions are immutable. `allowedDomains` is enforced in code.
- **Registry:** conversation uniqueness and compare-and-set saves. Backups strip and refuse secret-like keys.
- **Owner alerts:** the new `notifications` permission is justified, and alert text is generic. A project name appears only when the owner opts in, and links and ID-like words are removed from it (`ownerAlerts.ts`, `loop-owner-alerts.test.ts`).

## 3. Repository, CI and supply chain (#46)

### Settings observed on 2026-12-20 (GET only)

| Setting | Observed | Status |
|---|---|---|
| Branch protection on `main` | 404 "Branch not protected" | **Disabled (R1)** |
| Rulesets / rules on `main` | `[]` / `[]` | **Disabled (R1)** |
| Secret scanning, push protection | enabled, enabled | Enabled. Keep both. |
| Secret scanning non-provider patterns, validity checks | disabled, disabled | Disabled (R2) |
| Dependabot security updates | disabled | **Disabled (R2)** |
| Dependabot alerts | 403 "disabled for this repository" | **Disabled (R2)** |
| CodeQL default setup | `not-configured` | **Disabled (R2)** |
| Private vulnerability reporting | `enabled: false` | **Disabled (R2)** |
| Immutable releases | `enabled: false` | Disabled (R2) |
| Delete head branches on merge | `false` | Info |
| Actions permissions, default token permissions, environments, vulnerability-alerts, automated-security-fixes, secret-scanning alerts | 403 from the session proxy | **Unknown.** Owner must verify. |

| ID | Severity | Finding | Remediation (owner only; not applied) |
|---|---|---|---|
| R1 | High (release-blocking) | `main` has no protection or ruleset, so the green-CI-before-merge rule is a convention only. Mitigating evidence: the 59 most recently merged PRs (#77–#236) all had `checks=success` and `e2e=success` on their head commit. Since `ec19776`, every first-parent commit on `main` is a merge. | Run `scripts/admin/repo-security.sh` (dry run), then `--apply`, then `--verify` (runbook in `docs/REPOSITORY-SECURITY-SETTINGS.md`). It adds a `main` ruleset requiring a PR and the `checks` and `e2e` checks, and blocks force pushes and deletion. |
| R2 | Medium | Dependabot alerts and security updates, CodeQL, private vulnerability reporting and release immutability are all off. | The same script covers them. Secret-scanning validity checks and non-provider patterns, and delete-head-branches, are browser-only settings (Settings → Code security / General). Re-add the withdrawn dependency-review workflow once the dependency graph is on. |
| R3 | Low | No `CODEOWNERS` file (Proposed in `docs/OWNERSHIP.md`). | Add one for `extension/`, `src/security/`, `scripts/`, `.github/` when a reviewer besides the owner exists. |

**Supply chain (verified):**
- **Lockfile:** all 141 resolved packages come from `registry.npmjs.org` with an integrity hash, and none has an install script.
- **Audit:** `npm audit` (all dependencies and `--omit=dev`) reports 0 vulnerabilities. CI runs `npm audit signatures`; it was not run here, because the Sigstore host is blocked in this session.
- **Workflow security:**
  - Every action is pinned to a full commit SHA.
  - `permissions: contents: read`.
  - `persist-credentials: false`.
  - No secrets are read.
  - Failure artifacts are privacy-scanned before upload.
- **Version updates:** Dependabot version updates run weekly for npm and Actions. Residual risk: `npx playwright install --with-deps` downloads browsers in CI without a checksum pin (Info).

## 4. Release reproducibility

**Reproducible on one machine, across directories.**
- **Package digest:** `sha256:87252bae96c0b1e1584d65e11a333671c6f874dc4c385206c9ecbd8731fed684`
- **Zip digest:** `sha256:2740698d369a578ea350706b51b4712227d6b9bf8f2f94696f913ae9d9f8167c` (9014176 bytes, 20 files)
- **How it was measured:** main `e665826` was built in the working checkout and in a fresh worktree in another directory. Each worktree `npm run package` run, and a plain `npm run build` followed by `release:dry-run`, gave the same digests. An independent-machine rebuild is still outstanding.

The earlier finding that `npm run build` and `npm run package`
embedded a different `dateSource` is fixed on main: `package-extension.mjs` `buildEnv` no longer injects
`SOURCE_DATE_EPOCH`. `release:dry-run` still reports **publication BLOCKED** with three blockers: the CHANGELOG has no
release date, the certification status is NOT CERTIFIED, and owner approval is required.

## 5. Verification

Base `e665826` (clean tree, Linux container, Node 22):

| Command | Result |
|---|---|
| `npm ci` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npm test` | 290 files, 4214 passed |
| `npm run build` | exit 0 |
| `npm run scan:private` | no findings |
| `npm run check:gates` | exit 0; privacy 0 findings, docs/inventory/SBOM/manifest 0 problems; release dry run BLOCKED (3) |
| `npm audit --audit-level=low`, `npm audit --omit=dev` | 0 vulnerabilities |

Results on the head of this change are recorded in the pull request.

## 6. Owner actions

1. Apply R1 and R2 with `scripts/admin/repo-security.sh` and post the `--verify` table on #46.
2. In Chrome: check G4 (the storage access-level log line) and P3 (`activeTab`).
3. Closing #44 and #46 is the owner's decision. This audit does not close them.
