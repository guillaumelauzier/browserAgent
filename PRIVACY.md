# Privacy and local data policy

BrowserAgent is a local-first extension under active development. This policy defines mandatory design and release requirements, not a certification of all current code.

## Private configuration
Real project names/mappings, private conversation URLs (including archived coordinators), master prompts, Drive folder/register IDs, research content and execution history must remain in local extension storage by default. Never commit, publish, synchronize, or include them in telemetry, CI, issues, PRs or diagnostics. Only synthetic fixtures and generic templates belong in GitHub. See #44.

## Data handling
Use restricted extension storage and IndexedDB, least-privilege access, project isolation and redacted logs. Never read browser cookies or collect passwords/OTPs. Local storage is not protection against a compromised device. Retain only necessary data; provide owner-controlled deletion and explicit local backup/export with warnings. No automatic remote backups.

## Authorized transfers
Send only necessary task data to explicitly authorized providers and Google integrations, subject to their policies. Private configuration is not a blanket authorization to send it to models or unrelated webpages. Verify destination and account; do not create public sharing links. Explain data flows and request consent before enabling integrations.

## Verification
Test import/export, logs, crash recovery, rollover, cross-project access and CI artifacts using synthetic data. Block release on private-data leakage. See [security policy](SECURITY.md), [architecture](docs/SECURITY.md) and #43–#44. Report vulnerabilities privately.

## Automated release gate
`npm run check:privacy` (CI: `npm run check:privacy -- --dist dist` after the build) scans every git-tracked file and the production build output for private keys, provider/cloud tokens, bearer credentials and private conversation, Docs/Sheets and Drive URLs ([scripts/privacy-scan.mjs](scripts/privacy-scan.mjs)). Findings show only the file, line, rule and a redacted fingerprint (first four characters and a SHA-256 prefix), never the value. Use synthetic placeholders containing `EXAMPLE`, `SYNTHETIC` or `0000`; any other exception must be pinned by path, rule and fingerprint with a rationale in [scripts/privacy-allowlist.json](scripts/privacy-allowlist.json). Unit tests prove a runtime-built canary fails the gate without being printed and that existing log/audit redaction paths do not emit canaries. The scanner is pattern-based: it cannot recognise private data with no known shape (project names, prompt text), so review still applies.
