# Engineering agent handoff

Before coding read [README](../README.md), [ABOUT](ABOUT.md), [architecture](ARCHITECTURE.md), [roadmap](ROADMAP.md), [security](SECURITY.md), [contributing](CONTRIBUTING.md) and relevant technical docs. Inspect current issues, comments, branches and commits. Claim one issue by commenting with session identity, scope, branch and dependencies; check for competing claims and coordinate before edits. Do not treat a comment as an atomic lock. Use an issue-specific branch and PR. Never bypass approvals or expose secrets.

## Required handoff
- Issue:
- Objective:
- Status:
- Branch and commit:
- Files inspected:
- Files modified:
- Architecture decisions:
- Implementation summary:
- Tests executed and exact results:
- Known limitations:
- Outstanding problems:
- Dependencies:
- Next recommended action:

Update the issue and relevant docs; link the PR. Mark unexecuted tests explicitly. Do not close work merely because a patch exists.

## Coordination protocol

Use issue comments for claim and release, with session identifier, timestamp, intended files and dependency checks. If another active claim overlaps, stop and coordinate. Parent milestone issues coordinate scope; claim a leaf issue when available. A claim is advisory, not an atomic lease. Never close a parent until child acceptance evidence is reviewed.

Before handing off, record base and head commit, PR link, exact commands, failures, unexecuted checks, outstanding risks and next action. Preserve evidence in GitHub, not solely in chat. If blocked, state missing permission or prerequisite and release the claim explicitly. Do not alter access, billing, production or branch protection without owner authorization.

Claim heartbeat, stale claims, shared schema coordination and conflict examples: [ownership and coordination](OWNERSHIP.md).
