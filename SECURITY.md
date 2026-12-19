# Security Policy

## Supported versions

BrowserAgent is under active development. Security fixes are intended for the current default branch and latest published release, if available. Older development snapshots are not guaranteed support. Real-service validation remains outstanding; see the [roadmap](docs/ROADMAP.md).

## Reporting a vulnerability

Please use [GitHub private vulnerability reporting](https://github.com/guillaumelauzier/browseragent/security/advisories/new) if enabled. If unavailable, contact the repository maintainer privately through an available verified contact channel. Do not publish exploitable details in public issues or pull requests. No response-time SLA or bounty is promised.

Include affected version or commit, environment, impact, minimal reproduction steps and sanitized evidence. Never include real credentials, cookies, private conversation URLs, project configurations, prompts or Google Drive identifiers. Use dedicated test accounts and fictional data. Coordinate disclosure with the maintainer before publishing details. Triage, containment, credential revocation and recovery steps are in [incident response](docs/INCIDENT-RESPONSE.md).

## Scope and privacy requirements

Report vulnerabilities involving extension permissions, message origins, prompt injection, unauthorized actions, credential exposure, cross-project isolation, provider adapters, local storage, research delivery verification or dependencies. Do not access other users' data, bypass provider restrictions, disrupt services or incur unauthorized costs while testing.

Real project configurations, conversation links, master prompts and research history must remain local-only by default and must never enter the repository, public issues, CI logs or telemetry. This is a mandatory design requirement tracked in [#44](https://github.com/guillaumelauzier/browseragent/issues/44), not a claim of completed certification. Local storage does not protect against a compromised device. See [security architecture](docs/SECURITY.md) for existing controls and limitations.
