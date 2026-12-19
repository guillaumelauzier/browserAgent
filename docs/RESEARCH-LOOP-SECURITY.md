# Research loop: security and privacy review (#43)

Scope: the continuous research loop (`src/research/loop`, `src/background/loopRoutes.ts`, `src/ui/components/loop`). This review extends the credential review in #26 and the prompt-injection corpus in #27 without repeating them. Credential storage and OAuth origin binding (`GoogleAuth`, `ProviderStore`, `DriveClient`) belong to #26 and were not changed here.

Review baseline: main `3fe889d`. The controls below are verified by tests; the file names are given in each row. No live provider, Drive or Google account was used.

## Trust boundaries

| Boundary | What crosses it | Trust | Control (source) |
|---|---|---|---|
| Side panel → background | `UiRequest` messages | Only the extension's own pages | `chrome.runtime.onMessage` accepts only `sender.id === runtime.id` with an extension-page URL; content scripts are refused (`extension/background/index.ts`) |
| Chat page DOM → engine | `ChatInspection`: counts, markers, last texts, blocker | Untrusted page content | Only structured fields are used. A reply is data: it is parsed as JSON by `protocol.ts`, never executed. A conversation must keep its platform + id (`identity.ts` `sameConversation`), otherwise the turn is blocked |
| Coordinator (AI) → engine | `research_config` and `research_delegation` JSON | Untrusted AI output | URLs and folders proposed by the coordinator are only *proposals* until the owner confirms them (`confirmConfig`). Assignments naming another folder or another conversation are rejected, a correction is asked once, and nothing is dispatched (`protocol.ts` `parseCoordinatorReply`). Accepted proposals pass the cross-project isolation check |
| Engine → researcher chat | Prompts typed into the configured conversation | Owner-configured destinations only | Turns are bound to the conversation they were prepared for (fingerprint + conversation key, #39); conversation URLs must be existing conversations on allowlisted hosts (`checkLoopConversationUrl`): chatgpt.com, chat.openai.com, perplexity.ai, gemini.google.com; new-chat pages are refused |
| Researcher (AI) → engine | Reply text and `publication_report` | Untrusted AI output | A claim of publication is never enough on its own; file ids are taken only from Google Docs/Drive links (`parseDriveFileId`); model-written links are clickable in the UI only for docs.google.com and drive.google.com |
| Engine → Google Drive | Read-only metadata (and optionally text) | Owner's OAuth consent | Scopes `drive.metadata.readonly`, plus `drive.readonly` only if the owner selects text checks. The loop never writes, uploads, shares or creates links in Drive (`DriveVerifier.ts`) |
| Drive → engine | File metadata and text | Untrusted (any agent can write the folder) | A file counts only if it is in the configured folder, not trashed, changed after the prompt was sent, named for the research id and agent, not empty, and not already claimed **by any project** (#43) |
| Engine → audit log / console | Audit entries, log records | Local, may be exported or shared for support | No message text, only its length. The conversation URL is reduced to its origin plus a non-reversible reference (#43). Log messages have chat-platform URLs replaced the same way. Secret-named keys are redacted by the logger |

## Isolation between projects (#43)

* **Conversations.** One conversation (in any role) can belong to only one unfinished project. A conflict is refused at create, configuration update, owner confirmation of coordinator-proposed URLs, initialisation, start and resume (`isolation.ts` `conversationConflict`). A project that is completed, stopped or failed releases its conversations; its history is kept.
* **Drive documents.** Files already verified for any assignment of any project are excluded when verifying (`claimedFiles`). This holds even when two projects share a folder and a research id, and when an agent touches another project's file to make it look new.
* **Markers.** Each project's turns carry their own markers and fingerprints (#39), so reconciliation never matches another project's message.

## Coordinator rollover (#31)

* **Approval gate.** The extension opens and types into a new ChatGPT chat only after the owner's single approval of that rollover (`orchRolloverAuto`, a confirm dialog). The approval names the rollover intent and is never reused (`autoApprovalProblem`). Without it, context exhaustion only proposes a rollover.
* **No blind resend.** The handoff is typed again only after a definitive "not sent" (nothing clicked), at most once. An unclear send, or a restart mid-send, is held for the owner (`tests/integration/research-loop-rollover-auto.test.ts`).
* **Successor identity.** The successor URL is read from the page after the handoff's marker shows. It must be an existing ChatGPT `/c/` conversation used by no project, and the reply must echo the project ID and the nonce. It is stored locally only, never in views, events or logs.
* **Session checks.** A sign-in page, CAPTCHA, notice or non-empty chat stops and rolls back; the extension never signs in or solves a CAPTCHA. The ChatGPT account cannot be detected from the page.

## Privacy

* No cookies or passwords. The manifest has no `cookies` permission, and the loop reads no credentials from pages. Typing into password fields is blocked by the global policy.
* Private conversation URLs, master prompts and Drive ids stay in local IndexedDB (`loopProjects`, `loopTurns`). They are not sent anywhere except to the platform the owner configured. They are kept out of the audit log and the console (see above). Local-only configuration, export warnings and audit redaction are described in [PRIVACY.md](../PRIVACY.md) (#44).
* No public share links. The loop never calls any Drive write or permissions API. Documents are linked by their `webViewLink` (`docs.google.com` / `drive.google.com`) and keep whatever sharing the agent's own account gave them.

## Adversarial fixtures

All fixtures are synthetic (`tests/integration/loopFakes.ts`, `loopHarness.ts`):

| Attack | Expected | Test |
|---|---|---|
| Second project configured with a conversation of an unfinished project (as researcher or coordinator) | Refused; allowed after the first project stops | `research-loop-security.test.ts` |
| Coordinator proposes another project's conversation | Owner confirmation refused, nothing saved | same |
| Agent reports, and touches, a document already verified for another project | Not counted; the round does not advance | same |
| Delegation names another Drive folder, or another conversation in `session_url`, with injected instructions | Rejected after one correction request; nothing dispatched | same |
| Audit trail inspection | No conversation ids, project path or prompt text | same |
| Changed prompt text or changed conversation between intent and send | Refused before typing | `research-loop-dispatch.test.ts` (#39) |
| Reference/redaction helpers, links on foreign hosts | Unit-level checks | `tests/unit/loop-isolation.test.ts` |

## Known gaps (not done here)

* The loop does not inspect a document's sharing. A document an agent made public is still accepted as evidence. Detecting it needs the Drive permissions API and another scope decision. Proposed follow-up: report it as a warning in the verification notes.
* Isolation is by conversation identity. Two different conversations in the same provider account are not isolated from each other at the account level.
* The conversation-isolation check runs inside each project's lock, and two projects saved at the same instant could still race. Per-conversation leases are #36.
* Live certification against real providers and Google accounts is NOT EXECUTED (#42/#55).
