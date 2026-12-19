# Privacy and local data policy

BrowserAgent is a local-first extension under active development. This policy defines mandatory design and release requirements, not a certification of all current code.

## Private configuration
Real project names/mappings, private conversation URLs (including archived coordinators), master prompts, Drive folder/register IDs, research content and execution history must remain in local extension storage by default. Never commit, publish, synchronize, or include them in telemetry, CI, issues, PRs or diagnostics. Only synthetic fixtures and generic templates belong in GitHub. See #44.

## Data handling
Use restricted extension storage and IndexedDB, least-privilege access, project isolation and redacted logs. Never read browser cookies or collect passwords/OTPs. Local storage is not protection against a compromised device. Retain only necessary data; provide owner-controlled deletion and explicit local backup/export with warnings. No automatic remote backups.

## Authorized transfers
Send only necessary task data to explicitly authorized providers and Google integrations, subject to their policies. Private configuration is not a blanket authorization to send it to models or unrelated webpages. Verify destination and account; do not create public sharing links. Explain data flows and request consent before enabling integrations.

## Research orchestration private configuration (#44)

**What is private.** `PRIVATE_FIELD_INVENTORY` in `src/research/orchestration/privacy.ts` lists every private field with its store: in the project registry, the project name and description, the active ChatGPT coordinator URL and every archived coordinator generation, Perplexity and Gemini researcher conversation URLs, roles and account bindings, the Drive folder, register spreadsheet/range and library folder IDs, and the legacy loop mapping; master prompt versions; orchestration state (leases, rollover intents, receipts, including new coordinator URLs written by rollover); and the legacy loop's configuration, proposed URLs, turns and assignments (research history).

**Where it lives.** Only in this browser profile: IndexedDB stores `orchestrationRegistry`, `orchestrationPrompts`, `orchestrationState` and the `loop*` stores, plus `chrome.storage.local` / `chrome.storage.session` for settings. The sync storage area is never used (a unit test scans `src/` and `extension/` for it), there is no telemetry, and nothing uploads configuration. At start-up the background worker asks Chrome to restrict extension storage to trusted contexts (extension pages and the worker, not content scripts in web pages). Chrome may refuse this for `local` storage; the extension's content scripts do not use `chrome.storage` either way. **Local storage is not protection against a compromised device**: malware, another person with access to the unlocked profile, or a malicious extension with enough permissions can read it.

**Where it must never go.** GitHub (code, fixtures, issues, PRs, commits), CI logs and artifacts, telemetry, crash reports, diagnostics, console and audit logs, public share links, and any web page or agent other than the conversation the value belongs to. Rollover writes the new coordinator URL to the local registry only.

**Redaction.** Every log record is redacted by the logger itself (`src/shared/privacy/redaction.ts`): ChatGPT, Perplexity and Gemini conversation URLs, Drive/Docs/Sheets URLs and Drive-like IDs next to a folder/file/spreadsheet key become `[private:<kind>]`; values under private keys (URLs, links, prompts, instructions, conversations, coordinator, researchers, Drive IDs, replies) become `[private]`; secret keys and token-shaped strings become `[redacted]`. Placeholders carry no hash or fragment of the identifier.

**Backups.** Export is an explicit owner action: `exportRegistryBackup` refuses without `ownerConfirmed: true` and returns a prominent warning (also stored inside the file) that the file contains private URLs and IDs and must not be shared, uploaded or committed. The suggested name `bia-registry-backup-<date>.json` is git-ignored. There is no automatic or remote backup and no sharing. Import (`importRegistryBackup`) validates every project and cross-project conversation uniqueness first and returns all projects or none, so a bad file causes no partial write; its errors do not echo URLs.

**Repository and CI.** Only fictional fixtures (`fixture-…`, `canary-…`, `example`, …) and generic schemas belong in the repository. `.gitignore` excludes `.env*`, `*.local.json`, `*.private.json`, `local-config/` and backup files. `npm run scan:private` (`scripts/scan-private-data.mjs`, run in CI before the tests) fails on real-looking conversation, Drive/Docs URLs and common secret formats in tracked files and prints only `file:line`, the kind and a redacted preview. Existing synthetic test IDs are listed as exact literals, each with a reason, in `scripts/private-data-allowlist.json`; never add a real value there. `tests/unit/orchestration-privacy.test.ts` checks synthetic canaries across logs, diagnostics sinks, redaction, export/import, rollover and cross-project isolation.

**Release gate.** A release is blocked while the private-data scan or the privacy tests fail, or when any private-data leak is known. If a real URL or ID is ever committed, treat it as exposed: remove it, rotate or replace the conversation/folder where possible, and report it privately (see [SECURITY.md](SECURITY.md)).

## Verification
Test import/export, logs, crash recovery, rollover, cross-project access and CI artifacts using synthetic data. Block release on private-data leakage. See [security policy](SECURITY.md), [architecture](docs/SECURITY.md) and #43–#44. Report vulnerabilities privately.

## Automated release gate
`npm run check:privacy` (CI: `npm run check:privacy -- --dist dist` after the build) scans every git-tracked file and the production build output for private keys, provider/cloud tokens, bearer credentials and private conversation, Docs/Sheets and Drive URLs ([scripts/privacy-scan.mjs](scripts/privacy-scan.mjs)). Findings show only the file, line, rule and a redacted fingerprint (first four characters and a SHA-256 prefix), never the value. Use synthetic placeholders containing `EXAMPLE`, `SYNTHETIC` or `0000`; any other exception must be pinned by path, rule and fingerprint with a rationale in [scripts/privacy-allowlist.json](scripts/privacy-allowlist.json). Unit tests prove a runtime-built canary fails the gate without being printed and that existing log/audit redaction paths do not emit canaries. The scanner is pattern-based: it cannot recognise private data with no known shape (project names, prompt text), so review still applies.
