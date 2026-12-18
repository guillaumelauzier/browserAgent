# Contributing

Use strict TypeScript and existing module boundaries. Keep Chrome entry points thin; shared contracts must not depend on UI. Route actions through BrowserController and existing security gates. Extend existing orchestration rather than duplicating it. Prefer small dependency-free changes, validated inputs and explicit errors.

## Workflow
Read [agent handoff](AGENT-HANDOFF.md), claim an issue, create a scoped branch, add regression tests, update docs and open a PR. Use descriptive commits. Review privacy, permissions, credentials, recovery and idempotency. Never commit secrets or real account fixtures.

## Definition of done
Acceptance criteria satisfied; npm run typecheck, npm test and npm run build recorded; npm run test:e2e for affected browser paths; security implications documented; review completed; handoff and issue updated. Unexecuted checks remain outstanding. Branch protection changes require owner authorization.

## Review checklist

Check interface compatibility, migration safety, error handling, cancellation, origin validation, consent, sensitive-action classification and log redaction. New dependencies require rationale, license and security review. Prefer typed contracts and pure functions for policy. Keep tests deterministic; do not weaken assertions to obtain green CI. Document ADRs for changes to boundaries or persistent state. Use the repository PR template and link the issue. No release or merge authority is implied by a claim.
