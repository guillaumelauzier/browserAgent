# Contributing

Thank you for helping. This file is the entry point; the detailed rules live in the linked documents.

1. Read [AGENTS.md](AGENTS.md), [PRIVACY.md](PRIVACY.md), [SECURITY.md](SECURITY.md) and the [agent handoff](docs/AGENT-HANDOFF.md).
2. Follow the engineering rules and definition of done in [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).
3. Claim an issue as described in [ownership and coordination](docs/OWNERSHIP.md), work on an issue-specific branch, and open a focused pull request using the [PR template](.github/pull_request_template.md).
4. Run `npm ci`, `npm run typecheck`, `npm test`, `npm run build` and, for browser paths, `npm run test:e2e`. Record exact results and any unexecuted checks.

Use synthetic fixtures only. Never commit credentials, private conversation URLs, Drive identifiers, prompts or local configuration. Report vulnerabilities privately ([SECURITY.md](SECURITY.md)), not in public issues.

By participating you agree to the [code of conduct](CODE_OF_CONDUCT.md). Decision-making is described in [GOVERNANCE.md](GOVERNANCE.md); help options are in [SUPPORT.md](SUPPORT.md).
