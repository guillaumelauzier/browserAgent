# Governance

## Roles

| Role | Authority |
|---|---|
| Repository owner | Sole maintainer of record. Decides scope, priorities, merges, releases, access, repository settings, branch protection, billing and any live provider use or spending. |
| Contributor (human or engineering agent) | Proposes changes through issues and pull requests. May claim issues, review and comment. Has no merge, release, settings or spending authority. |

There is no separate maintainers list. Agent claims, handoffs and reviews are **advisory**: they coordinate work but never grant authority, approve a merge or override the owner ([ownership and coordination](docs/OWNERSHIP.md)).

## Decision process

1. Routine changes: issue → claim → focused PR → review → owner merge decision.
2. Changes to module boundaries, persistent state, shared schemas, permissions or security gates: record an architecture decision in [ARCHITECTURE-DECISIONS.md](docs/ARCHITECTURE-DECISIONS.md) (context, alternatives, decision, rationale, consequences, status, evidence commit) in the same or a preceding PR. An ADR is *Proposed* until the owner accepts it.
3. Security, privacy or release gates (see [release certification](docs/RELEASE-CERTIFICATION.md)) cannot be waived by a contributor; only the owner may record an exception, in writing on the relevant issue.

## Escalation

1. Discuss on the issue or PR with evidence (commits, test output, source paths).
2. If contributors disagree or claims conflict, follow the conflict steps in [ownership and coordination](docs/OWNERSHIP.md) and stop overlapping edits.
3. If still unresolved, ask the repository owner for a decision on the issue. The owner's recorded decision is final.
4. Security and privacy problems go through private reporting ([SECURITY.md](SECURITY.md), [incident response](docs/INCIDENT-RESPONSE.md)), never public threads.

## Changes to governance

Governance documents change only through a pull request merged by the repository owner.
