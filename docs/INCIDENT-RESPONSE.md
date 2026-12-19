# Incident response

Procedure for suspected security or privacy incidents affecting BrowserAgent users, contributors or the repository. Extends the [security policy](../SECURITY.md), [security architecture and threat model](SECURITY.md), [research loop security](RESEARCH-LOOP-SECURITY.md) and [privacy policy](../PRIVACY.md). This is a documented procedure, not evidence that any incident has occurred or that these steps have been exercised live. The repository owner is the incident decision-maker ([governance](../GOVERNANCE.md)).

## Severity levels

| Level | Definition (examples) | Target first action |
|---|---|---|
| SEV-1 Critical | Active exposure of credentials or private data in a public place (repository, issue, CI log); an action taken without approval; a compromised dependency or release artifact | Contain immediately; notify the owner privately |
| SEV-2 High | Exploitable vulnerability not yet exploited (policy bypass, origin confusion, cross-project leak); provider account or session suspected compromised | Contain the affected feature; private report |
| SEV-3 Medium | Defence weakened but still gated (redaction gap in local logs, misleading verification status) | Private report; fix in a focused PR |
| SEV-4 Low | Hardening or documentation gap with no data exposure | Normal issue (no exploit details) |

Targets are priorities, not a response-time commitment; no SLA is offered ([SUPPORT.md](../SUPPORT.md)).

## 1. Triage

1. Record what was observed, when, on which commit/version and browser, without copying secrets into the record.
2. Decide: is private data or a credential exposed **now**, and where (local device, public GitHub, provider, Drive)?
3. Assign a severity. When unsure, choose the higher level.
4. Do not discuss exploitable details publicly. Use [private vulnerability reporting](https://github.com/guillaumelauzier/browseragent/security) to reach the owner.

## 2. Containment

| Situation | Containment with existing controls |
|---|---|
| Agent or loop acting unexpectedly | **Stop** the task; **Emergency stop** in the loop operations panel stops every unfinished loop. Work already submitted on a platform continues there. |
| Untrusted site involved | Remove the site grant at `chrome://extensions` → Details → Site access; add it to the domain block list in Settings. |
| Suspect extension build | Disable the extension at `chrome://extensions`. |
| Model provider involved | Turn off page-text and screenshot consent; remove the provider. |
| Public leak on GitHub | Owner hides/edits the comment or closes the PR; see evidence rules before deleting. |

## 3. Credential revocation

Revoke at the issuer first; deleting a local copy does not invalidate a key.

* **Model provider API key:** revoke/rotate at the provider's console, then remove the key in Settings → Model provider (stored in `chrome.storage.local`).
* **Research session API keys:** revoke at the provider, then **Remove key** for that session in Settings → Research sessions.
* **Google:** **Disconnect** in the panel (calls Google's token revocation and clears the session grant), then remove the app's access in the Google account's security settings.
* **Provider chat accounts:** sign out of all sessions and change the password with the provider; review recent conversations for messages you did not send.
* **GitHub:** if a token was committed, revoke it on GitHub immediately; history rewriting is an owner decision and does not un-publish already-cloned data.

## 4. Evidence preservation and sanitization

* Preserve: timestamps, commit SHA, extension version, the sequence of actions, audit log entries (History page), loop events and attempt logs.
* Keep raw evidence **local** to the reporter's device. Share only sanitized copies.
* Sanitize before sharing: replace credentials, cookies, conversation URLs, Drive/Sheets IDs, prompts, research text, email addresses and account names with placeholders (`<REDACTED-KEY>`, `https://example.com/c/<id>`). Crop screenshots; do not rely on blurring.
* Do not clear the audit log or delete loop projects until the owner confirms evidence is no longer needed, unless leaving them causes ongoing exposure.

## 5. Local data leakage response

Local stores: settings and keys in `chrome.storage.local`; tasks, audit, tables, jobs, research and loop records in IndexedDB ([data architecture](DATA-ARCHITECTURE.md)). Local storage does not protect against a compromised device.

1. Identify which store and which data category leaked, and to where (export file, screenshot, log, issue).
2. Revoke any credential involved (section 3).
3. Remove the leaked copy from where it was shared; on GitHub ask the owner to hide or delete it.
4. If the device or profile is compromised, treat every stored key and session as exposed.
5. Fix the path that allowed it (redaction, export guard) with a regression test using synthetic data.

## 6. Provider compromise

If a model provider, chat site or Google integration is suspected compromised or returns hostile content:

1. Stop affected tasks and loops (Emergency stop).
2. Treat all content received from that provider since the suspected start as untrusted data; it was never executed, but review actions it may have influenced via the audit log.
3. Revoke credentials for that provider and disconnect Google if involved.
4. Do not switch accounts or work around quotas to continue; use another authorized provider or manual relay only after the owner decides.
5. Record affected rounds/tasks so results can be re-verified independently.

## 7. Recovery

1. Confirm the fix on a pinned commit with `npm run typecheck`, `npm test`, `npm run build` and relevant E2E; record exact results.
2. Re-enter configuration and fresh credentials; re-run the session check before resuming loops.
3. Resolve every uncertain send with the [decision tree](OPERATIONS.md#6-recovery-decision-tree-for-uncertain-submissions); never resend blindly.
4. Re-verify any research deliverable produced during the incident window.

## 8. Private disclosure

Report through [GitHub private vulnerability reporting](https://github.com/guillaumelauzier/browseragent/security) per [SECURITY.md](../SECURITY.md). Coordinate disclosure timing with the owner. After a fix, the owner decides whether to publish a security advisory; public write-ups contain sanitized details only. No bounty is offered.

## Tabletop exercise A: local data leakage (synthetic)

*Scenario.* A contributor attaches a screenshot of the loop dashboard to a public issue. It shows the coordinator URL `https://chatgpt.com/c/11111111-example` and the Drive folder `example-folder-123` (fictional).

| Step | Decision | Outcome |
|---|---|---|
| Triage | Private conversation URL and folder ID in public → SEV-1 | Owner notified via private reporting |
| Containment | Owner hides the comment and removes the attachment | Public exposure ended; GitHub caches noted as residual risk |
| Revocation | No credential in the image; conversation sharing checked in the provider UI (none public) | No key rotation needed |
| Evidence | Reporter keeps the original locally; issue gets a sanitized note "dashboard screenshot with private IDs removed" | Evidence preserved without re-exposure |
| Recovery | Optionally move to a new coordinator conversation (manual rollover) and folder | Old identifiers no longer used |
| Follow-up | Add "no private data" checkbox to templates (#53) | Recurrence less likely |

## Tabletop exercise B: provider compromise (synthetic)

*Scenario.* The fictional provider at `https://llm.example.com` reports a breach of API keys. Its model also begins returning tool calls that try to navigate to `https://attacker.example.test`.

| Step | Decision | Outcome |
|---|---|---|
| Triage | Credential exposure at provider + hostile responses → SEV-2 | Owner informed privately |
| Containment | Stop running tasks; turn off page-text consent; remove provider | No further data sent |
| Revocation | Rotate key at provider console; clear local key | Old key invalid |
| Evidence | Export audit entries for the window to a local file; sanitize URLs and task content before sharing | Establishes whether each navigation attempt was blocked by domain policy, needed approval, or ran |
| Recovery | Configure another authorized provider; re-run affected tasks under supervision | Results re-verified |
| Follow-up | If any action ran without approval, file a SEV-1 private report against policy code | Gap fixed with regression test |

Both exercises are walkthroughs on paper; no real incident actions were taken.
