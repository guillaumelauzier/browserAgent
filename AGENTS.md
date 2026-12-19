# Repository instructions for engineering agents

Read README.md, PRIVACY.md, SECURITY.md, docs/AGENT-HANDOFF.md, docs/CONTRIBUTING.md, docs/ARCHITECTURE.md and relevant research specifications before edits.

Claim lifecycle, module boundaries and conflict escalation: [docs/OWNERSHIP.md](docs/OWNERSHIP.md).

## Claim and scope
Inspect current main SHA, issues, comments, branches and PRs. Claim a leaf issue with session ID, scope, intended files, branch and dependencies; check overlapping claims and coordinate. Claims are advisory, not atomic locks. Use an issue-specific branch and focused PR; do not overwrite another session's changes. Preserve existing architecture and security gates.

## Implementation
Use strict TypeScript, typed contracts, deterministic policy outside models and validated inputs. Keep extension entry points thin. Persist intent before side effects; reconcile uncertain submissions before retries. Respect provider restrictions, approvals, account boundaries and owner budgets. Never use real private configuration in code, fixtures, logs or GitHub. No unauthorized live research, spending, deployment or access changes.

## Verification and handoff
Run npm ci, npm run typecheck, npm test, npm run build and affected npm run test:e2e (with Playwright Chromium installed). Record exact commands, results, base/head SHA, changed files, risks, unexecuted checks and PR link. Do not weaken tests or claim mock results as live certification. Follow docs/AGENT-HANDOFF.md; release blocked claims explicitly. No merge or release authority is implied.
