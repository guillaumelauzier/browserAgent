# Real-service certification runbook

Status: NOT EXECUTED. Requires owner authorization, supported provider interactions, dedicated test conversations and isolated Drive/register fixtures. Never put actual URLs, account IDs, prompts or credentials in GitHub.

## Procedure
- Confirm provider terms and capabilities, browser profile, authorized Google OAuth scopes, per-provider quotas and explicit budget. Use manual fallback where automation is unsupported.
- Configure one test project locally, four Perplexity and four Gemini agents (or staged smaller pilot), master prompt and test register. Verify account and conversation identities.
- Capture baseline Drive inventory and register identifiers. Submit one bounded assignment per agent, verify actual delivery independently using file identity, content, ancestry and current assignment IDs.
- Verify coordinator integration of exact evidence/resource IDs before Next. Complete three consecutive waves; test successor coordinator with preserved researcher identities and wave history.
- Test restart after ambiguous send, quota/login stop, missing/wrong-folder/empty artifact, false integration claim and emergency stop. No blind retry or account switching to evade limits.
- Repeat with two isolated projects and expanded roster after single-project gates pass.

## Evidence
Record redacted test IDs, candidate SHA, provider interface/date, expected and observed outcome, PASS/FAIL/BLOCKED/NOT RUN, limitations and reviewer. Keep private artifacts locally. No production research or paid usage without explicit approval. Coordinate #42, #55 and release certification.

## Opt-in smoke matrix harness (#5)

Status: harness implemented and tested with synthetic replies only. **No live run has been executed**: live evidence for success, revoked OAuth/key, exhausted quota and unavailable capability remains to be produced by the owner with dedicated, authorized test accounts.

### Modules
- `src/research/adapters/smokeMatrix.ts`: typed `SmokeCase` (provider, account alias, capability, Google features/scopes, expected outcome, `spends`), `DEFAULT_SMOKE_MATRIX`, `validateMatrix`, the gate (`smokeGate`, `caseAllowed`) and credential/model env-variable names.
- `src/research/adapters/providerErrors.ts`: `classifyProviderHttp` maps an OpenAI-compatible HTTP reply to `ProviderErrorKind` (`auth_revoked`, `quota`, `rate_limit`, `capability_unavailable`, `not_found`, `redirect`, `uncertain`, `unavailable`, ...) in the same order as `ApiAdapter`; `EXPECTED_DISPATCH`/`outcomeMatchesKind` state the adapter outcome each kind requires (revoked key and quota stop as `needs_user`; rate limit fails retryably; 502/504 stay `uncertain`).
- `src/integrations/google-sheets/oauthVerification.ts`: `verifyScopes` (missing scopes per feature, and excess scopes beyond what the extension requests: least privilege), `parseTokenInfo` (keeps only scopes and lifetime), `classifyGoogleError` (Google machine reasons only: revoked/expired token, insufficient scope, quota, rate limit, API disabled, consent declined).
- `src/research/adapters/smokeEvidence.ts`: the dated `bia.real-service-smoke/v1` record, `buildEvidence` and `redactionFindings`.
- `src/research/adapters/smokeRunner.ts`: `runSmokeCase`/`runSmokeMatrix`. Provider cases use the production `ApiAdapter` with `rateLimitRetries: 0` (a smoke run never re-sends). Google cases read only tokeninfo (token in the POST body, never in a URL) and `drive/v3/about?fields=kind`; redirects are not followed.
- Tests: `tests/unit/real-service-smoke.test.ts` (synthetic fixtures, part of `npm test`); live entry `tests/live/real-service-smoke.live.test.ts` with `vitest.live.config.ts` (not included by `npm test` or CI).

### Gate
Nothing is sent unless all hold: `BIA_REAL_SERVICE_SMOKE=1` exactly; no CI marker (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, ...) is set; and for billable cases (every provider completion) `BIA_REAL_SERVICE_ALLOW_SPEND=1`, set only with the owner's authorization and budget. A closed gate records `NOT_RUN`; a missing credential records `BLOCKED` without a request.

### Running (owner only, locally)
Credentials live only in the local shell, one per provider and account alias: `BIA_SMOKE_KEY_<PROVIDER>_<ACCOUNT>` (accounts `PRIMARY`, `REVOKED`, `QUOTA_EXHAUSTED`, `LIMITED`; for Google, a short-lived access token of a dedicated test account). Optional: `BIA_SMOKE_MODEL_<PROVIDER>` (check the provider's current model list), `BIA_SMOKE_CANDIDATE_SHA`, `BIA_SMOKE_CASES` (comma-separated ids for a staged pilot) and `BIA_SMOKE_EVIDENCE_DIR` (a local directory outside the repository).

```
BIA_REAL_SERVICE_SMOKE=1 BIA_SMOKE_CASES=google-scopes-publish BIA_SMOKE_EVIDENCE_DIR=<local dir> npm run test:smoke:live
```

Run `npm run smoke:preflight` first (below). Start with the non-billable Google cases, then one billable case per provider. Never switch accounts to get around a quota, and never re-run a case automatically.

### Preflight (offline, run first)

```
npm run smoke:preflight
```

[`scripts/live/smoke-preflight.mjs`](../scripts/live/smoke-preflight.mjs) sends no request and prints no variable value, only `set` / `not set`. It checks that Node matches `.nvmrc`, that the working tree is clean and at `BIA_SMOKE_CANDIDATE_SHA`, and that the evidence folder is outside the repository or git-ignored (`live-evidence/` is ignored). It then lists every selected case as `WILL RUN`, `NOT_RUN` (gate closed, or billable without the spend switch) or `BLOCKED` (no credential), and states how many of the cases that would run can spend money. Exit code 1 means a check failed: fix it before `npm run test:smoke:live`. Unit tests: `tests/unit/smoke-preflight.test.ts` (synthetic placeholder values; asserts that no value reaches the output).

### macOS (Apple silicon, zsh)

The harness uses only Node and Vitest (built-in `fetch`, `node:path`, `node:fs`). It needs no Linux-only tool. Checked for macOS on 2026-12-19, without a live run:

- **`~` inside quotes.** zsh does not expand `~` inside quotes, so `export BIA_SMOKE_EVIDENCE_DIR='~/bia-smoke-evidence'` used to create a folder literally named `~` inside the checkout. Fixed: the live entry and the preflight now expand a leading `~`, `$HOME` or `${HOME}`, and resolve a relative path against the repository root.
- **Evidence in the checkout.** A folder inside the repository is refused unless git ignores it. The live run prints the records to the terminal instead, and its "writes evidence only outside the repository" check fails.
- **CI markers.** If your shell sets `CI` (some tools do), the gate stays closed. The preflight lists any CI marker that is set.

One-time setup in Terminal:

```zsh
cd ~/path/to/browserAgent           # your local clone
nvm install && nvm use              # Node version from .nvmrc
npm ci
mkdir -p ~/bia-smoke-evidence && chmod 700 ~/bia-smoke-evidence
setopt interactivecomments          # lets you paste lines that end in "# comment"
```

Keep the evidence folder out of iCloud-synced folders (Desktop, Documents).

**Keys go in the macOS Keychain, not in shell history.** If you store a key with `-w` as the last option, `security` prompts for the value, so it is never typed on the command line:

```zsh
security add-generic-password -a "$USER" -s bia-smoke-perplexity-primary -w
security add-generic-password -a "$USER" -s bia-smoke-google-primary -w      # short-lived test token
```

In the Terminal window used for the run, load the keys from the Keychain (macOS may ask you to allow access):

```zsh
export BIA_SMOKE_CANDIDATE_SHA="$(git rev-parse HEAD)"
export BIA_SMOKE_EVIDENCE_DIR="$HOME/bia-smoke-evidence"
export BIA_SMOKE_KEY_PERPLEXITY_PRIMARY="$(security find-generic-password -a "$USER" -s bia-smoke-perplexity-primary -w)"
export BIA_SMOKE_KEY_GOOGLE_PRIMARY="$(security find-generic-password -a "$USER" -s bia-smoke-google-primary -w)"
npm run smoke:preflight
```

zsh syntax notes:
- `export NAME="value"` has no spaces around `=`.
- Use double quotes, so that `$HOME` and `$(...)` expand.
- Put a one-off switch in front of the command (`BIA_REAL_SERVICE_SMOKE=1 npm run test:smoke:live`) rather than exporting it, so that it does not stay on in that window.

After the run, clear the keys from the shell with `unset -m 'BIA_SMOKE_KEY_*'` (zsh) or close the window. Once the evidence is recorded, delete the test items with `security delete-generic-password -a "$USER" -s <name>`. If a key was ever typed on the command line, remove it from `~/.zsh_history`, and revoke it at the provider.

Google access tokens for the smoke cases expire after about an hour. Mint them right before the run, from the dedicated test account and a test OAuth client, with exactly the scopes the case needs:
- *primary*: `drive.file`;
- *limited*: `drive.file` without `drive.readonly`;
- *revoked*: any token you then revoke.

Never mint them from a personal account.

### Evidence record
One JSON file per case, `<YYYY-MM-DD>_<caseId>.json`: schema, case id, provider, account alias, capability, interface, UTC date, candidate SHA, expected, observed (`kind`, HTTP status, provider machine code, dispatch status, citation count, granted/missing/excess OAuth scope names, latency), result `PASS`/`FAIL`/`BLOCKED`/`NOT_RUN` and short notes. It never contains credentials, prompts, answers, citation URLs, e-mail addresses, account IDs, Drive or conversation identifiers. Every record passes `redactionFindings` (credentials verbatim, token shapes, URLs other than OAuth scope names, e-mail addresses, opaque IDs) before it is written; a record that fails is replaced by a `BLOCKED` stub. Review each record before attaching it to an issue; keep raw provider replies private.

### Not yet covered
Live execution and its dated evidence; browser-session (consumer UI) adapters (#32–#34); Drive write/publication and register verification against real accounts (#42); Sheets cases; provider-specific citation formats beyond `citations`/`search_results`.

## Google OAuth validation through the extension (#5)

Status: NOT EXECUTED. The owner runs this with a dedicated Google test account and records the outcome in the fill-in template [docs/templates/live-evidence-template.md](templates/live-evidence-template.md), which holds no secrets. The unit and E2E tests cover only mocks and the `test` auth method; they are not evidence for this section.

**Prerequisites**
- A build of the candidate SHA, loaded unpacked in Chrome: `npm ci && npm run build`, then load `dist/` (see [DEVELOPMENT.md](DEVELOPMENT.md)). Record the version, build commit and build date shown in Settings.
- An OAuth client configured as in DEVELOPMENT.md ("Using tables" → Google setup): a Chrome-extension client built in with `BIA_GOOGLE_CLIENT_ID`, or a Web application client entered in **Settings → Google account**. The client ID is public, but do not paste it into issues.
- A **dedicated Google test account** (`test-account-A` in the record), never a personal account.
- An **isolated test spreadsheet** (`synthetic-sheet-1`) created in that account, with synthetic rows only. For example, a header row `Name, Company, Profile URL` and rows such as `Example Person 1, Example Co, https://example.com/profile-1`.
- Connect through **Settings → Google account → Connect Google (step by step)** (the setup wizard; [CRM-SETUP.md](CRM-SETUP.md#3-connect-google-setup-wizard)) or **Data → Connect Google**.

**Steps** (numbered as in the template)
1. **G1–G3: sign-in and scopes.**
   - Connect Google from the extension and read the consent screen. By default it must list only the Sheets scope (`spreadsheets`). Drive scopes appear only for the features that need them: `drive.metadata.readonly` for Browse, `drive.file` for Publish, and `drive.readonly` for research verification. Any broader scope, such as full `drive`, is a `FAIL`.
   - After you consent, compare with Google Account → Security → *Your connections to third-party apps & services*.
2. **G4: read-only open.**
   - Paste the link of `synthetic-sheet-1` in **Data**, pick the worksheet and press **Preview** only.
   - Do not start a job, run a CRM sync or edit cells here. Live CRM writes belong to the separate [CRM live Google Sheets test](#crm-live-google-sheets-test-76), on its own synthetic spreadsheet.
   - Afterwards, the sheet's version history must show no new edit.
3. **G5–G7: token revoke.**
   - Press **Disconnect**. The extension forgets the token and asks Google to revoke it.
   - Preview again: the extension must ask you to connect again ("Disconnected: press Connect to use Google again."). Nothing signs in again until you press **Connect**, also after restarting Chrome (owner decision 2026-12-20).
   - In the Google Account page, confirm that the extension's access is gone. The wizard's **Disconnect** also shows whether Google confirmed the revoke; the Data tab's **Disconnect** does not.
4. **G8–G9: re-consent and decline.**
   - Connect again: the consent screen must appear again with the same scopes, and Preview must work.
   - Then disconnect, connect once more and press **Cancel** on the consent screen. The panel must show a clear "not connected" state.
5. **G10 (optional): token-level checks.** Run the Google stage of the smoke harness (above) to record scope and revoke classification as `bia.real-service-smoke/v1` records.

**Never record:**
- tokens, client IDs or the extension ID;
- e-mail addresses or account names;
- spreadsheet or Drive IDs, links or cell contents;
- screenshots that show the account.

Do not open the service worker's DevTools to copy a token. Paste the filled template on #5 together with the candidate SHA.

## CRM live Google Sheets test (#76)

Status: NOT EXECUTED. The owner authorized it on 2026-12-19, to be run by the owner, with their own Google account, on a new spreadsheet holding only the synthetic contacts of [`docs/templates/crm-live-test-sheet.tsv`](templates/crm-live-test-sheet.tsv). No agent runs it.

The step-by-step procedure, the expected value of every cell and colour, cleanup, and what a pass does and does not certify are in [LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md). Results go in the S rows of [the evidence template](templates/live-evidence-template.md#crm-live-google-sheets-test-76), with two Diagnostics redacted reports, posted on #76. [`tests/integration/crm-live-test-fixture.test.ts`](../tests/integration/crm-live-test-fixture.test.ts) rehearses the same steps against the fake worksheet so that the expected values stay in step with the code; that rehearsal is not live evidence.

| Date (UTC) | Candidate SHA | Result summary | Evidence |
| --- | --- | --- | --- |
| (none yet) | | | |

## Local model recovery (#134)

Status: **NOT EXECUTED.** The owner runs the procedure in
[local recovery validation](LOCAL-RECOVERY-VALIDATION.md): the M8 failure
taxonomy, the recovery supervisor and the #144 read-only inspection, checked
against a local Ollama server (llama.cpp optional), on synthetic fixture pages.
The results are posted on #134 with the template in that document.

| Date (UTC) | Candidate SHA | Server / model | Result summary | Evidence |
| --- | --- | --- | --- | --- |
| (none yet) | | | | |
