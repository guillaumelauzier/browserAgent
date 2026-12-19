# Example: filled pull request (synthetic)

Rendered from the [PR template](../../.github/pull_request_template.md) for the [example issue](ISSUE-EXAMPLE.md). Issue numbers, SHAs, counts and branch names are fictional.

---

## Related issue
Closes #9999 (fictional)

Claim: issue comment by `session-example-a`, branch `fix/locator-ambiguity-example`
Base SHA: `3333333` (fictional)
Head SHA: `4444444` (fictional)

## Objective and implementation
Restore ambiguity refusal when two candidates share role and name.

### Changed paths
`src/browser/dom/ElementLocator.ts`, `tests/unit/element-locator.test.ts`

## Architecture changes
None.

## Security and privacy implications

### Threat impact
Reduces risk of acting on the wrong element. No permission, credential or storage change.

### Privacy checklist
- [x] No credentials, cookies, API keys or tokens
- [x] No private conversation URLs, Drive/Sheets IDs, prompts, research content or local configuration
- [x] Fixtures are synthetic
- [x] No new telemetry, remote sync or public sharing links

## Tests executed and exact results
- [x] Typecheck: `npm run typecheck`, exit 0
- [x] Unit/integration: `npm test`, N passed, 0 failed (illustrative)
- [x] Build: `npm run build`, exit 0
- [ ] Relevant E2E: not run, see below

### Test oracle
`element-locator.test.ts` "refuses two buttons with the same name" fails on base and passes on head.

### Unexecuted checks
`npm run test:e2e`: not run because no browser path beyond the pure locator changed; CI will run it.

## Documentation and handoff
Handoff comment posted on the issue with branch, head SHA and results.

## Known limitations
Elements with identical role, name and position remain indistinguishable.
