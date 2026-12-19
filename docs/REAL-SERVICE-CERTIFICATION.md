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

Start with the non-billable Google cases, then one billable case per provider. Never switch accounts to get around a quota, and never re-run a case automatically.

### Evidence record
One JSON file per case, `<YYYY-MM-DD>_<caseId>.json`: schema, case id, provider, account alias, capability, interface, UTC date, candidate SHA, expected, observed (`kind`, HTTP status, provider machine code, dispatch status, citation count, granted/missing/excess OAuth scope names, latency), result `PASS`/`FAIL`/`BLOCKED`/`NOT_RUN` and short notes. It never contains credentials, prompts, answers, citation URLs, e-mail addresses, account IDs, Drive or conversation identifiers. Every record passes `redactionFindings` (credentials verbatim, token shapes, URLs other than OAuth scope names, e-mail addresses, opaque IDs) before it is written; a record that fails is replaced by a `BLOCKED` stub. Review each record before attaching it to an issue; keep raw provider replies private.

### Not yet covered
Live execution and its dated evidence; browser-session (consumer UI) adapters (#32–#34); Drive write/publication and register verification against real accounts (#42); Sheets cases; provider-specific citation formats beyond `citations`/`search_results`.

## Local model recovery (#134)

Status: **NOT EXECUTED.** The owner runs the procedure in
[local recovery validation](LOCAL-RECOVERY-VALIDATION.md): the M8 failure
taxonomy, the recovery supervisor and the #144 read-only inspection, checked
against a local Ollama server (llama.cpp optional), on synthetic fixture pages.
The results are posted on #134 with the template in that document.

| Date (UTC) | Candidate SHA | Server / model | Result summary | Evidence |
| --- | --- | --- | --- | --- |
| (none yet) | | | | |
