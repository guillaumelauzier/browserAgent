# Continuous research loop (Milestone 7)

A ChatGPT conversation you already have acts as the research coordinator.
The extension types each assignment into your existing Perplexity and Gemini
conversations. It then checks in Google Drive, through the Drive API, that
each agent published its document. Only when both documents are verified
does it send ChatGPT the single word `Next`. This repeats until the
coordinator declares the research complete or you stop the loop.

## Read this first: automating chat websites

Milestone 6 deliberately used official APIs and a manual relay, and did not
automate chat websites. Milestone 7 adds a **browser transport**: the
extension types into the page and clicks Send in your own signed-in tabs,
as you would. This has consequences you should accept knowingly:

* **Terms of service.** The terms of OpenAI, Perplexity and Google may
  restrict automated use of their consumer apps. Check them for your account
  before using the loop. The loop is started by you and runs in your browser,
  at a human pace (one message at a time per conversation). It stops rather
  than working around anything.
* **What it never does:**
  * It never uses internal endpoints or hidden APIs. It does not solve or
    bypass CAPTCHAs, login walls, rate limits or automation checks.
  * If one appears, the affected conversation is paused and you are told
    (badge "!" on the toolbar icon, and the reason on the dashboard).
* **Markup changes.** The page selectors are in one file
  (`src/browser/content-side/chat/profiles.ts`), with semantic fallbacks
  (`role="textbox"`, buttons named Send/Stop, `role="alert"`). **They have
  been tested only against fixtures and local mock pages, not against the live
  sites.** When a site changes its markup, the loop stops with "message box
  not found" rather than typing somewhere else.

## Workflow

| Step | What happens | Where |
| --- | --- | --- |
| Configure | You enter the coordinator URL, and optionally the Perplexity/Gemini URLs and Drive folder. URLs are validated per platform; only existing conversations are accepted (`/c/<id>`, `/g/<gpt>/c/<id>`, `/search/<slug>`, `/app/<id>`). | `identity.ts`, `LoopConfigForm` |
| 1. Initialise | One setup message (with a reference marker) asks for a `research_config` JSON. It is sent once; "Initialize again" needs confirmation. | `protocol.ts` `initPrompt` / `parseInitReply` |
| Confirm | URLs or a folder **proposed by the coordinator** must be confirmed by you. URLs you typed always win. | `confirmConfig` |
| Session check | Each conversation is opened (an existing tab showing it is reused) and must show that exact conversation, signed in, with a message box. The Drive folder must be readable. A loop linked to a researcher pool checks the coordinator and every enabled pool researcher's conversation (by researcher ID) instead of its two configured agents, and the pool's Drive folder; see [M7 integration contract](M7-INTEGRATION-CONTRACT.md). | `checkSessions`, `checkPool` |
| 2. `Next` | Exactly `Next` is sent to the coordinator. | `stepCoordinator` |
| 3. Parse | The reply is parsed as `research_delegation` JSON, with a text fallback. Unknown agents, other conversation URLs or folders, reused research ids, rounds that do not increase, and over-long or excessive assignments are rejected. One automatic correction is requested; after that the loop waits for you. | `parseCoordinatorReply` |
| 4–5. Dispatch | Each agent's prompt goes into its own configured conversation. The prompt carries a header `[Research task <id> · round N · Agent · ref bia-…]` and instructions to publish a Google Doc with an exact name in the folder, then reply with a `publication_report` JSON block. Both agents run in parallel. | `agentPrompt`, `stepResearch` |
| 6. Monitor | Each conversation is watched on its own. A reply is complete when a new assistant message exists, generation has stopped, and the text and page have been quiet for a few seconds. | `ChatPage.inspect` |
| 7. Verify | Drive API, read-only. See below. | `DriveVerifier.ts` |
| 8. Barrier | `Next` is sent only when **every** assignment of the round has a verified document. | `stepResearch` |
| 9. Complete | `research_complete` stops dispatching and keeps the full history. | |

Coordinator text is data: nothing in a reply is executed, and only the parsed
fields above are used. Agents' replies are stored and shown, but never forwarded.

## Publication verification

Agents publish with their own Google Drive integration. The extension only
**reads** Drive, with your OAuth consent:

* `drive.metadata.readonly`, the default: names, folders, dates and sizes.
* `drive.readonly`, only if you choose "metadata and text": the document text,
  so a minimum length can be checked.

A document counts as verified only if all of these hold:

* It is in the configured folder, and it is not trashed and not a folder.
* It was modified after the assignment was sent (5 minutes of clock skew allowed).
* Its name is the expected file name, or contains both the research id and the agent's name.
* It is not already claimed by another assignment.
* It is not empty (with text checks: at least the configured number of characters).

The file id in the agent's report is checked first. If there is no usable
id, the folder is listed. Several matches are reported as ambiguous and left
to you. An agent's message that it uploaded the document is never enough on
its own (scenario G). If the document does not appear within the publication
wait, the assignment becomes "timed out". You can then:

* ask the agent to publish ("Ask … to publish");
* check Drive again;
* confirm the document yourself (recorded as *confirmed by you*, not as verified by the API).

### Capabilities and remediation (#41, `capabilities.ts`)

Each conversation keeps four capabilities. Each one is *unknown*,
*available*, *partial* or *blocked*, with the evidence and the time it was
observed (`LoopProject.capabilities`):

| Capability | Available when | Partial or blocked when |
|---|---|---|
| Drive publishing | A document was verified through the Drive API (documents you confirm yourself prove nothing about the agent) | Partial: no document by the deadline, or a reported document that was not found. Blocked: the agent reported it could not publish |
| Signed in | The page opened without a sign-in or CAPTCHA page | Blocked: a sign-in or CAPTCHA page |
| Usage limit | No limit notice once the cooldown is over | Blocked: a rate-limit or usage-cap notice holds new messages for a cooldown (30 min by default) |
| Page controls | The message box was found | Blocked: the message box is missing, so the site may have changed |

A blocked capability holds every new message to that conversation, and
blocked Drive publishing holds new research prompts to it. The turn is
marked blocked with the reason, and the owner decides: *Resume* re-checks
every blocked capability, and *Retry* re-checks the agent's own. Nothing is
resent automatically. The extension never uploads a substitute document.
Asking an agent to publish is a short follow-up that names the same research
id and assignment, not the full prompt again. It is limited to
`MAX_PUBLICATION_FOLLOWUPS` (2) per assignment; after that only the owner can
confirm the document or stop the round.

### Delivery gate for "Next" (#8, `deliveryGate.ts`, `registerReconciliation.ts`)

Before the coordinator is asked for the next wave, the last dispatched wave
must be proven delivered. The gate runs in `requestNext`, before an automatic
continuation, and again just before a pending `Next` is typed. It only reads.
When it fails, `Next` is not sent and the loop waits for you
(`awaiting_user`). Nothing is resent or retried.

* **Frozen roster.** When a wave is dispatched, `LoopRound.roster`
  (`WaveRoster`) records its assignment ids and required agents, before any
  prompt is typed. Required agents are the agents the wave was dispatched to,
  plus `deliveryGate.requiredAgents` that are enabled at that moment.
  Disabling or adding an agent later does not change what the wave owes. An
  assignment added to the wave after the freeze blocks the gate. Rounds from
  before #8 have no roster and keep the status-only barrier.
* **Receipts.** Each verified document gets a `LoopAssignment.receipt`
  (`DeliveryReceipt` v1). A receipt binds the project, wave, assignment, agent
  and research id to the Drive file id, the authorised folder (and whether
  Drive listed the file there), the observed `modifiedTime` (the baseline
  revision), the prompt's send time and the verification method. With text
  checks it also holds a non-reversible text fingerprint and whether the text
  names the research id. The text itself is never stored. Documents you
  confirm yourself get an owner-attested receipt.
* **Receipt checks** (`evaluateWaveReceipts`). Each of these blocks `Next`:
  a required agent with no assignment, a rostered assignment with no receipt,
  a receipt bound to another wave, assignment or file, a revision older than
  the assignment, a file outside the folder, the same file proving another
  assignment (in this project, an earlier wave or another project), or
  identical text in two documents. Optional policy (`LoopConfig.deliveryGate`)
  adds more checks. `requireIndependent` rejects owner-attested receipts.
  `requireContent` and `requireContentMarker` need the "content" verification
  mode.
* **Re-check.** Each Drive receipt's file is read again (metadata only). A
  file that is missing, trashed, moved out of the folder or unreadable blocks
  `Next`. With `pinRevision`, a file changed since its receipt also blocks.
* **Master register** (`deliveryGate.register`, optional). The extension reads
  the configured Sheet range read-only through the `RegisterReader`
  dependency. The header must have `research_id`, `agent` and `file_id`. The
  `assignment_id`, `round`, `evidence_id` and `project_id` columns are checked
  when present. Every receipt of this wave and of every earlier frozen wave
  must appear exactly once, with matching values and a unique evidence id.
  Each of these blocks `Next`: a missing row, a row from an earlier wave that
  has vanished, a duplicate or conflicting row, a missing or reused evidence
  id, an invalid header, or a register that cannot be read. Rows for other
  files are ignored. The result is stored on the wave
  (`LoopRound.reconciliation`). `receiptRelayText` formats the receipts for
  manual relay to the coordinator.
* `DeliveryReceipt` is the loop's stored runtime record. The exchange format
  `receipt.v1` (#56, `src/research/protocol/schemas.ts`) is separate. Mapping
  one to the other is follow-up work.

## Security and isolation

See [RESEARCH-LOOP-SECURITY.md](RESEARCH-LOOP-SECURITY.md) (#43) for the
trust-boundary map, cross-project isolation, audit and log redaction, and the
adversarial fixtures.

## Reliability: never send twice by accident

* **Write-ahead.** Every message is a `ChatTurn` stored before anything is
  typed: pending → submitting → submitted → replied. Other states are
  uncertain, timed out, failed and blocked.
* **Markers.** Every message except `Next` contains a marker `bia-<12 hex>`,
  derived from its idempotency key. After a crash or service-worker restart
  in the middle of a send, the conversation is searched for the marker:
  * if it is found, the message counts as sent;
  * if it is not, the turn becomes *uncertain* and you decide ("It was sent" / "It was not sent — send it").

  `Next` is matched by the message counts and the last user message instead.
* **Typing and sending.** The text is typed and read back. Send is clicked
  only if the box holds exactly the prompt. A click whose effect is unclear
  is never repeated automatically.
* **Dispatch ledger (#39, `dispatch.ts`).** Each turn also stores, when it
  is recorded:
  * a fingerprint of its exact text;
  * the `platform:key` of its conversation.

  Immediately before the write-ahead, the turn is refused (blocked, nothing
  typed) if the text no longer matches its fingerprint or the configured
  conversation is not the one it was prepared for. Every attempt is appended
  to `attemptLog`: not sent, sent, unclear, interrupted, found in history, not
  found after restart, refused, and each user decision. The first confirmation
  is kept in `ack`: `send_verified`, `page_confirmed`, `found_in_history` or
  `user_confirmed`. A pending turn whose log shows it may already have gone
  out (with no later user decision) becomes *uncertain* instead of being
  typed. Crash-after-send-before-ack is reconciled from the conversation for
  marked prompts and for `Next`, and is never replayed blindly.
* **Retries of answered prompts.** Retrying a prompt the agent already
  received (or answered with an error) needs your confirmation, and uses a
  new marker.
* **Persistence.** Everything is in IndexedDB (schema v4: `loopProjects`,
  `loopRounds`, `loopAssignments`, `loopTurns`, `loopEvents`). The engine is
  driven by:
  * a timer;
  * a `chrome.alarms` alarm every minute, which survives the worker being
    stopped;
  * `recover()` at startup.

  Steps are serialised per project.

## Failure scenarios

| | Scenario | Behaviour |
| --- | --- | --- |
| A | One agent finishes first | Its document is verified. The loop waits for the other; no `Next`. |
| B | Perplexity or Gemini conversation unavailable | That agent is set to *auth required* or *manual intervention*. The other continues. |
| C | Agent fails or shows an error | That assignment fails. "Retry" asks before resending a received prompt. |
| D | Malformed coordinator reply | One automatic correction request, then the loop waits for you. Nothing is dispatched. |
| E | Coordinator conversation changed or missing | The loop pauses. A new chat is never created and another conversation is never substituted. |
| F | Drive access fails | The project is blocked with the reason. "Connect Google Drive" grants access again. |
| G | Agent claims an upload that is not in Drive | Not verified. You get the follow-up, recheck and attest options. |
| H | Browser or worker restart | Recovery from stored state. Markers settle interrupted sends. |
| I | Login, CAPTCHA, rate limit | Detected on the page. The affected conversation pauses, and you are notified. |

## Dashboard (side panel → Loop)

* **Status and progress:** project, coordinator status and round, the next
  action, and per-agent cards (prompt, research, publication and
  verification status, document link).
* **Drive summary:** this round's expected, verified and missing documents,
  and the total verified across rounds.
* **Completion, history and timeline:** the completion summary, research
  history and the execution timeline.
* **Controls:**
  * Initialize, Start, Pause, Resume, Stop;
  * Retry Perplexity or Gemini, Ask coordinator again, Ask an agent to publish;
  * Verify Drive, Request Next manually (the barrier still applies);
  * resolve an uncertain send, confirm a document yourself;
  * open each conversation and the Drive folder;
  * Allow site access, Connect Google Drive.

Links written by models are clickable only if they point to
`docs.google.com` or `drive.google.com`.

### Operations panel (#40, `opsView.ts`, `OpsPanel.tsx`)

`view()` returns `ops`, which is derived only from the stored project,
rounds, assignments, turns and events. It is the same after a restart. It
shows:

* the coordinator generation (always 1 until rollover, #31);
* each conversation's state: idle, sending, waiting for reply, needs you,
  blocked, usage-limit cooldown or disabled, with its capabilities (#41) and
  current problem;
* the wave's progress by assignment status;
* Drive verification counts: verified by the API, verified with text, and
  confirmed by you;
* warnings and errors from the current wave only (older ones are history);
* a *stale* flag when a running loop records nothing for 10 minutes.

Commands go through `loopCommand`: start, pause, resume, stop, one wave and
continuous. Each returns an acknowledgment with the status before and after.
Each carries the status the panel showed (`expectedStatus`), and a command
from a stale view is refused. This check runs just before the command and is
advisory, not a lock; each command is still serialised per project.

*Continuous* needs a limit (1–100) on automatically started rounds. When it
is reached, the loop waits for the owner. *Request Next* or *Start* starts
the budget again. Projects created before this feature keep unbounded
continuation until the mode is set. *Emergency stop* (`loopEmergencyStop`)
stops every unfinished loop. Nothing more is sent; work already running on
the platforms continues there.

### Session tabs (#66, `SessionTabPlan.ts`, `sessionTabs.ts`, `SessionTabsPanel.tsx`)

*Session tabs* opens each configured conversation in its own browser tab.
Opening a tab only navigates. It never types, sends a prompt, records a chat
turn, takes a dispatch slot or starts the loop. The only page read is a
check for a sign-in page or CAPTCHA.

* **Planner** (`planOpenSessions`, pure): opens one session, all enabled
  sessions of a project, or all enabled projects. It takes any number of
  sessions per provider, with roles (coordinator or researcher). It reuses
  the identity checks in `identity.ts`: HTTPS, a known provider host, an
  existing conversation and the right provider. Where the URL carries the
  account (Gemini `/u/N/`), it checks that too. If any session in scope is
  invalid, uses the wrong account, is a duplicate, shares a conversation
  with another active project, or matches several open tabs, the planner
  refuses the whole batch. Disabled sessions and archived or finished
  projects are skipped, except when the owner explicitly asks for one
  session. An existing tab on the exact conversation is reused (and focused
  for a single open when background opening is off). *Force new tab* works
  only for an owner request. Automatic opening never adds a second tab on a
  conversation. Batches of more than 6 new tabs need the owner to confirm the
  preview, and the hard cap is 30. Automatic triggers (save, restore) cannot
  confirm a batch.
* **Executor** (`SessionTabService`): it opens tabs through `TabManager` in
  the background, without making them the agent's working tab, and checks
  the domain policy again before each tab. A tab that lands elsewhere,
  shows a sign-in page or CAPTCHA, or later leaves its conversation is
  marked *needs attention*. Such a session is paused for opening and is not
  reopened automatically. Closing affects only tabs the extension opened
  that still show their conversation. Tabs the user opened, and unrelated
  tabs, are never closed.
* **Associations** (`chrome.storage.local`, key `loop.sessionTabs`, local
  only) map project and session to a tab. They store a non-reversible
  conversation reference, not the URL. A closed tab marks the session
  *missing*. After a restart, tabs Chrome restored are adopted by URL.
  Missing tabs are reopened only with *Restore missing tabs*. When a
  session's conversation changes (an edited link, or accepting the
  coordinator's proposed configuration), the association moves to the new
  conversation and the old tab is left open.
* **Grouping** uses `chrome.tabs.group`, which needs no extra permission.
  Groups have no title, because a title needs the `tabGroups` permission,
  which the manifest does not request. No manifest permission was added.
* **Preferences** are stored locally, set by the owner under *Session tabs →
  Tab preferences*, and default to the conservative values:
  `autoOpenOnSave: false`, `reuseExistingTabs: true`, `groupByProject:
  false`, `restoreMissingTabs: false`, `openInBackground: true` and
  `startAuthorizedResearch: false`. A project's own *Open configured
  conversations on save* choice overrides `autoOpenOnSave`.
  `startAuthorizedResearch` only shows a *Start authorized research* button.
  The button appears once every gate in `authorizedStartGate` passes: the
  project is initialised, the proposed configuration is accepted, the loop
  is draft or paused with nothing blocked, a round budget is set (one wave
  or a continuous limit), and every enabled session's tab is open on its
  conversation. The owner still clicks the button, and the engine checks
  everything again.
* **Requests**: the UI calls `loopTabs*` messages. Only the extension's own
  pages are accepted, never web pages, and previews returned to the UI
  contain no URLs.

**Unlinked loops** keep their fixed roster (one coordinator, one
Perplexity, one Gemini). `loopSessionTabProjects` maps it into the generic
session list, unchanged.

**Loops linked to a researcher pool** (`orchestrationLink.ts`, #28/#29) are
planned from the registry instead (`sessionTabPool.ts`):

* `poolSessionTabProject` (pure) maps the registry project to the planner's
  session list. The list holds the **active** coordinator generation, under
  the stable session ID `coordinator` and labelled with its generation, and
  every researcher that has a conversation. Any number of researchers per
  provider is allowed. Each researcher's session ID is its stable researcher
  ID, and the row shows its label, provider, owner-written role and
  enabled flag. A Gemini account binding (`/u/N`) becomes the planner's
  account check. Archived coordinator generations and removed researchers
  are never in the list. Disabled researchers are listed but skipped. A
  finished loop or an archived pool is archived for tab purposes. If the
  pool no longer exists, nothing is opened.
* `sessionTabProjectsFor` reads the registry (and the rollover state) every
  time a plan is made. A committed rollover or an edited roster is therefore
  picked up without any new event or coupling. It only reads: it never
  acquires a lease, bumps a fencing token, enqueues scheduler work or sends
  text. Tests check that lease, scheduler, rollover and registry state are
  unchanged after opening, restoring, saving and closing pool tabs.
* **Coordinator rollover (#31).** While a rollover for the pool is not in a
  terminal state, the coordinator is *held*. Opening or focusing its tab is
  refused for every trigger, even an explicit forced open, with the reason
  "A coordinator rollover is in progress". Researchers still open. This
  keeps a tab from racing the rollover's capture of the new conversation.
  Once the rollover activates the new generation, the next reconcile (run
  before every open and every dashboard status request) moves the
  `coordinator` association to the new conversation. If exactly one tab
  already shows it, that tab is adopted (not owned). Otherwise the
  association becomes *missing* and opens on the next open or restore. The
  archived generation's tab is kept in the association's `previous` list.
  It is never reopened, navigated or closed by restore, save or open. Only
  an explicit *Close tabs opened by the extension* closes it, and only if
  the extension opened it and it still shows that generation. A rolled-back
  rollover releases the hold, and generation 1 stays.
* The dashboard shows each pool session's stable ID, its role (with the
  generation for the coordinator), its provider and a *Held* note during a
  rollover. The start gate lists a held coordinator as not ready. The bulk
  preview still needs confirmation above 6 new tabs.

Tests: `tests/unit/session-tab-pool.test.ts` (adapter and held planner) and
`tests/integration/session-tabs-pool.test.ts`. The integration tests cover
1 coordinator + 4 Perplexity + 4 Gemini, expansion to 6 + 6, a disabled
and a removed researcher, two linked projects with identical researcher IDs
next to an unlinked loop, a rollover moving the association, a refusal
during the freeze and a rollback, restart recovery, the status route, and
no lease, scheduler or sent-text side effects. `tests/e2e/session-tabs.spec.ts`
opens a linked 2 + 2 pool through the real extension against local mock
pages. All of this is mock-only, with no live certification.

## Phases and tests

| Phase | Content | Tests |
| --- | --- | --- |
| 7.1 | Types, IndexedDB v4, conversation identity, setup prompt and config parsing, project initialisation | `loop-protocol.test.ts`, `research-loop.test.ts` (initialisation) |
| 7.2 | Delegation protocol (JSON and text fallback), corrections | `loop-protocol.test.ts` |
| 7.3 | Content-side chat pages for the three platforms (inspect, insert, submit) | `loop-chat-page.test.ts` |
| 7.4 | Dispatch and monitoring through `BrowserChatDriver` (TabManager, NavigationController, ContentBridge, domain policy) | `research-loop.test.ts` |
| 7.5 | Drive verification (read-only scopes) | `research-loop.test.ts` |
| 7.6 | Barrier, rounds, completion, automatic continuation | `research-loop.test.ts` |
| 7.7 | Loop dashboard | e2e |
| 7.8 | Failure handling and recovery, end-to-end demonstration | `research-loop.test.ts`, `tests/e2e/research-loop.spec.ts` |
| #8 | Frozen wave roster, delivery receipts, Drive re-check, master register reconciliation gate for Next | `loop-delivery-gate.test.ts`, `research-loop-delivery-gate.test.ts` |

Phases 7.1–7.6 were built and tested together, then committed together.

The end-to-end demonstration runs the real extension against three local
mock chat pages and a mock Drive API (`tests/e2e/mockChat.mjs`):

* the setup message, the configuration confirmation, two rounds and completion;
* only the three configured conversations used;
* `Next` sent only after both documents of the round existed;
* a claim-only agent holding the loop until the document is really published.

Automated tests never send prompts to real accounts.

## Limitations

* The selectors have not been validated against the live sites; see above.
* One assignment per agent is in flight at a time; extra assignments for the
  same agent in a round are sent one after another.
* Publication is by the agents' own Drive integrations. The extension cannot
  make them publish; it can only ask, then verify.
* Delivery gate (#8): there is no settings UI for `deliveryGate` yet. It is
  set through `LoopConfigInput.deliveryGate`. The background worker does not
  yet wire a Sheets `RegisterReader`, so a configured register blocks `Next`
  until one is provided. Receipts are not yet sent to the coordinator
  automatically; use `receiptRelayText` for manual relay.
* A loop runs only while Chrome is open. The minute alarm resumes it after
  the worker sleeps, but not after Chrome is closed.
