# Claude Code instructions

Follow [AGENTS.md](AGENTS.md) as the shared repository contract and [engineering handoff](docs/AGENT-HANDOFF.md). Read the claimed issue and dependencies before modifying code.

Use a separate issue-specific branch/worktree when available. Comment with session identity and intended files; coordinate shared schema changes before implementation. Prefer small independently reviewable PRs. Do not create duplicate issues or change unrelated files. Never expose private conversation links, prompts, Drive IDs, credentials or local configuration. Use synthetic fixtures only.

For research orchestration follow [specification](docs/RESEARCH-ORCHESTRATION.md) and [provider compatibility](docs/PROVIDER-COMPATIBILITY.md). Preserve approval gates; unsupported provider actions must use authorized API or manual fallback. Run relevant checks in AGENTS.md, record actual results and link the PR in the issue. Do not bypass branch protection or merge without authorization.
