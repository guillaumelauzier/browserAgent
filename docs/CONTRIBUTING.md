# Contributing

Use strict TypeScript and existing module boundaries. Keep Chrome entry points thin; shared contracts must not depend on UI. Route actions through BrowserController and existing security gates. Extend existing orchestration rather than duplicating it. Prefer small dependency-free changes, validated inputs and explicit errors.

## Workflow
Read [agent handoff](AGENT-HANDOFF.md), claim an issue, create a scoped branch, add regression tests, update docs and open a PR. Use descriptive commits. Review privacy, permissions, credentials, recovery and idempotency. Never commit secrets or real account fixtures.

## Definition of done
Acceptance criteria satisfied; npm run typecheck, npm test and npm run build recorded; npm run test:e2e for affected browser paths; security implications documented; review completed; handoff and issue updated. Unexecuted checks remain outstanding. Branch protection changes require owner authorization.
