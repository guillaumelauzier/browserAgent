# Continuous research loop (Milestone 7)

A ChatGPT conversation you already have acts as the research coordinator.
The extension types each assignment into your existing Perplexity and Gemini
conversations. It then checks in Google Drive, through the Drive API, that
each agent published its document. Only when every required document is
verified (and, when a master register is configured, the register records
them) does it send ChatGPT `Next`. A loop linked to a researcher pool uses
any number of Perplexity and Gemini conversations instead of the two
configured agents (see docs/M7-INTEGRATION-CONTRACT.md); the owner's setup
guide is [RESEARCH-OWNER-GUIDE.md](RESEARCH-OWNER-GUIDE.md). This repeats until the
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
| 2. `Next` | Owner decision (latest): exactly `Next`, with no nonce line and no briefing, in the new `exact` loop mode, the default for new projects once it lands in its own change (not on main yet; see [the specification](RESEARCH-ORCHESTRATION.md#next-exact-mode-owner-decision-and-the-legacy-protocol-v2-nonce-line)). Current code and the explicit legacy protocol-v2 option: `Next` followed by a fresh nonce line (`[bia nonce n-…]`); the first `Next` of a loop that has not yet answered in protocol v2 is preceded by the v2 briefing (#35). In that legacy mode the nonce matches the reply to its round and prevents duplicate sends and waves. | `stepCoordinator`, `prepareLegacyNext` |
| 3. Parse | The reply must be a `bia.assignments/v2` envelope that echoes the project ID and the nonce (#35, same as linked loops). Unknown or disabled researchers, a missing required researcher, other folders, reused wave or assignment IDs, waves that do not increase, and over-long or excessive assignments are rejected. The reply is read through the ChatGPT adapter (#32): over 400,000 characters, from another conversation, or not following this round's nonce-tagged message, it is not read; a page showing a usage-limit notice or another non-reply state holds the loop for you without a correction. A reply that was cut off (an open code block or envelope, "Continue generating") is held for you after up to 2 minutes without change, never corrected or partly read (item 25). One automatic v2 correction is requested; after that the loop waits for you. Waves stored before #35 (no `LoopRound.protocolV2`) keep the legacy `research_delegation` parser. | `parseWaveEnvelope` + `legacyEnvelopeContext`/`fromEnvelope`; `parseCoordinatorReply` for v1 waves |
| 4–5. Dispatch | Each agent's prompt goes into its own configured conversation. The prompt carries a header `[Research task <id> · round N · Agent · ref bia-…]` and instructions to publish a Google Doc with an exact name in the folder, then reply with a `publication_report` JSON block. For a v2 wave the header also names the assignment ID and the agent replies with a v2 `delivery_receipt`. Both agents run in parallel. | `agentPrompt`, `stepResearch` |
| 6. Monitor | Each conversation is watched on its own. A reply is complete when a new assistant message exists, generation has stopped, and the text and page have been quiet for a few seconds. | `ChatPage.inspect` |
| 7. Verify | Drive API, read-only. See below. | `DriveVerifier.ts` |
| 8. Barrier | `Next` is sent only when **every** assignment of the round has a verified document. | `stepResearch` |
| 9. Complete | `research_complete` stops dispatching and keeps the full history. | |

Coordinator text is data: nothing in a reply is executed, and only the parsed
fields above are used. Agents' replies are stored and shown, but never forwarded.

### Protocol v2 for unlinked loops (#35)

New waves of an unlinked loop use the same assignment protocol as linked
pools (`bia.assignments/v2`): a per-wave nonce on `Next`, envelopes that
echo the project ID and nonce, assignment IDs, and a v2 `delivery_receipt`
from each agent. The roster is the implicit pool of two (`legacyRoster`):
researcher IDs are the legacy keys `perplexity` and `gemini`, and a
researcher is required only when `LoopConfig.deliveryGate.requiredAgents`
names it. The coordinator is briefed once with the same master-prompt
briefing as linked loops (prefixed to the first `Next`); the loop records
`protocolV2BriefedAt` when the first valid v2 reply arrives, and briefs again
after "Initialize again" or a link/unlink. A wave's nonce is written ahead in
`LoopRound.protocolV2`, and each assignment keeps its envelope references in
`LoopAssignment.envelope`; the idempotency key becomes
`project:wave:assignment`.

**Migration safety.** These are optional fields on existing records, so
there is no IndexedDB schema change. A round stored before #35 has no
`protocolV2`: its reply is still parsed as `research_delegation`, its
prompts, follow-ups and reports keep the legacy format, and a restart in the
middle of such a wave resumes it without resending anything
(`tests/integration/research-loop-protocol-v2.test.ts`). The next wave is v2.
v1 research IDs count as used wave IDs, so a v2 wave can never reuse one.

**Differences from v1 to know about.** v2 has no per-assignment
`session_url`, so "another conversation" is no longer expressible in a reply;
an assignment to a researcher outside the wave's roster (for example a
disabled agent) is rejected instead of being ignored.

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
to you. Folder listings follow Drive's page tokens up to 10 pages of 100
(1,000 files, `DRIVE_LIST_LIMITS`, #37). If a folder holds more files changed
since the prompt than that, the listing is cut off and the check fails
closed: the assignment is never verified or reported missing from a partial
listing (two matches are still ambiguous), so `Next` stays blocked until the
agent reports the file id or older files are moved out. A page that fails
fails the whole check. The pre-dispatch baseline is marked truncated only
when a listing really hits that bound. An agent's message that it uploaded the document is never enough on
its own (scenario G). If the document does not appear within the publication
wait, the assignment becomes "timed out". You can then:

* ask the agent to publish ("Ask … to publish");
* check Drive again;
* confirm the document yourself (recorded as *confirmed by you*, not as verified by the API).

### Drive rate limits and production read ports (items 21, 33)

Google answers a Drive rate limit either with HTTP 429 or with HTTP 403 and
the reason `rateLimitExceeded` / `userRateLimitExceeded` (in
`error.errors[0].reason`, or `error.status: RATE_LIMIT_EXCEEDED`).
`DriveClient` reads that machine reason only, never Google's free text:

* A **read** answered with a 429 or a 403 rate limit is retried with the
  existing bounded backoff: at most 2 retries, waiting `Retry-After` when
  given (capped at 30 s), otherwise 0.5 s then 1 s.
* A **write** (folder creation, upload) is never retried, rate limit or not:
  a lost reply may hide a created file.
* A rate limit still failing after the retries is a retryable
  `DATA_SOURCE_ERROR` with `details.kind: 'rate_limit'`, the reason and
  `httpStatus: 403` (no `status: 403`, so it is never read as "no access").
  Any other 403 stays a non-retryable refusal (`status: 403`,
  `kind: 'permission_denied'`).

`src/research/verification/drivePorts.ts` adapts `DriveClient` and
`SheetsClient` to the read-only `DriveReadPort` and `SheetsReadPort` of the
delivery and register gates (`createDriveReadPort`, `createSheetsReadPort`,
with an optional `getSheetMetadata`: worksheet titles and row counts, no
values). `toInaccessibleReason` maps an error to the gate's reason: `auth`
(401, expired or revoked sign-in), `denied` (any 403 that is not a rate
limit), `not_found` (404, trashed) and `error` (everything else, including an
exhausted rate limit: try again later). Tested against a fake Google HTTP
endpoint only; not live-certified.

### M03 delivery checks (free-text references, blockers, duplicates, packages, misplaced files)

Status: **fixture-certified, live NOT executed** (`tests/integration/research-loop-delivery-m03.test.ts`, `tests/unit/delivery-*.test.ts`).

* **Free-text references** (`orchestration/deliveryReferences.ts`). Without a JSON receipt, Google Docs, Sheets, Slides and Drive file or folder URLs in the latest reply (and the latest response's anchors, `ChatInspection.links`, kept on the turn as `replyLinks`) are read with strict patterns. Only `https` on `docs.google.com` and `drive.google.com` and the known path shapes count. A bare ID counts only when labelled ("File ID: …"). The first Doc (else other file) becomes a `free_text` pointer report. It is a pointer only: `verifyDelivery` still decides.
* **Reported blockers** (`orchestration/deliveryBlockers.ts`). EN/FR/DE/ES phrases ("I couldn't create the document", "je n'ai pas accès à votre Drive", "die Datei konnte nicht gespeichert werden", "la exportación falló", plus the existing `NO_DRIVE_RE`), in a reply with no receipt and no link, hold the assignment (`deliveryHold.kind = 'blocker'`) for the owner. Nothing is retried.
* **Duplicates** (`orchestration/deliveryHolds.ts` `findDuplicateDocuments`). After the main document verifies, another fresh file of the same type in the folder that has the expected name (or the verified file's name), or a linked document already proving another assignment, is a `duplicate` hold. Several files named with the assignment ID and no pointer were already `ambiguous` in `verifyDelivery`; they now also carry a `duplicate` hold.
* **Package completeness** (`checkPackage`). Optional, backward-compatible envelope fields per assignment: `required_deliverables: [{kind:'doc'|'sheet', name_contains, min_rows?, role?:'evidence_log'}]` and the shorthand `evidence_log: true | {name_contains?, min_rows?}` (at most 5 parts). Each part must be exactly one fresh file (not an unchanged baseline file, not claimed elsewhere in the project) in the folder, either linked or named with the assignment ID. It must name the assignment ID in its name or content. Sheet rows are read with the existing read-only `SheetsReadPort.getValues(id, 'A1:Z')` (non-empty rows minus a header). A missing evidence log, too few rows, or a missing part is an `incomplete` hold. Verified parts are stored on `v2.package`. Researcher prompts list declared parts; prompts without them are unchanged.
* **Misplaced files** (`misplacedFile`, `misplacedHold`). A rejected pointer whose file exists outside the authorized folder (any loop), or a linked package part outside it, becomes a `misplaced` hold. The hold records the file name, the current parent folder name, the expected folder name and when it was found, with the IDs kept locally. Owner text uses names only: "Move file '<name>' into folder '<expected>' in Google Drive, then click Recheck Drive". The file is never accepted in place and never moved (Drive stays read-only; there is no relocate). **Recheck Drive** (`verifyNow`) re-arms held assignments (not blockers). A pass clears the hold and records `reconciled: { by: 'owner', … }`.
* **No advancement**: a held assignment is `manual_intervention`, which never resolves the wave barrier. So "Next" is not sent, and `requestNext` is refused, while any blocker, duplicate, incomplete package or misplaced file is open. The register gate still runs afterwards and can still hold the wave.
* Unchanged: `verifyDelivery`, `recheckReceipt`, `evaluateWaveDeliveries` and `runRegisterGate` signatures; `wrong_folder` remains the reject/gap reason; `REGISTER_COLUMNS`; OAuth scopes. Duplicate and package checks run for researcher-pool (v2) assignments. Pointers, blockers and misplaced-file holds also apply to unlinked loops.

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

Perplexity’s per-draft character-overflow warning is a composer error, not
a usage quota. The agent still refuses to send while the warning is present
and must not edit a different draft. Older direct conversation cooldowns
stored solely from this exact warning are no longer treated as quota evidence;
genuine and shared account/provider cooldowns remain enforced.

A blocked capability holds every new message to that conversation, and
blocked Drive publishing holds new research prompts to it. The turn is
marked blocked with the reason, and the owner decides: *Resume* re-checks
every blocked capability, and *Retry* re-checks the agent's own. Nothing is
resent automatically. The extension never uploads a substitute document.
Asking an agent to publish is a short follow-up that names the same research
id and assignment, not the full prompt again. It is limited to
`MAX_PUBLICATION_FOLLOWUPS` (2) per assignment; after that only the owner can
confirm the document or stop the round.

### Delivery gate for "Next" (#8): one model for every loop

The owner chose one receipt and register model for every loop (2026-12-19,
issue #8): the researcher-pool model of
`src/research/orchestration/deliveryReceipt.ts` and `registerGate.ts` (#97).
An unlinked two-agent loop runs through it as an implicit pool of two
(`src/research/loop/legacyPool.ts`). The earlier loop-only gate (#100,
`loop/deliveryGate.ts`, `loop/registerReconciliation.ts`) is retired; its
test oracles were ported (see the mapping below), and the history it stored
is still read.

Before the coordinator is asked for the next wave, the last dispatched wave
must be proven delivered. For an unlinked loop the gate runs in
`requestNext`, before an automatic continuation, and again just before a
pending `Next` is typed. A linked pool runs the same wave check inside its
register gate, after its receipts were sent to the coordinator. The gate
only reads. When it fails, `Next` is not sent and the loop waits for you
(`awaiting_user`). Nothing is resent or retried.

* **Implicit registry.** An unlinked loop's registry project is derived on
  the fly with the lossless legacy migration (`migrateLegacyLoopProject`).
  It is never stored, so there is no registry record and no IndexedDB
  schema change. Researcher IDs are the legacy keys (`perplexity`,
  `gemini`), never array positions. The registry project ID is the loop ID
  when that is a stable ID, otherwise `legacy-<loop id>`
  (`legacyRegistryProjectId`). The legacy `deliveryGate.register` becomes
  the pool's register mapping.
* **Frozen wave.** When a wave is dispatched, `LoopRound.poolWave` records a
  `RosterSnapshot` of the derived registry and the assignment IDs, before
  any prompt is typed. The wave ID is the coordinator's research ID. Required
  researchers are the agents the wave was dispatched to, plus
  `deliveryGate.requiredAgents` that are enabled at that moment. Disabling or
  adding an agent later does not change what the wave owes. Linked pools
  freeze `LoopWave.roster` when `Next` is prepared and
  `LoopWave.assignmentIds` when the wave is accepted.
* **Receipts.** Each verified document gets the unified `DeliveryReceipt`
  (`LoopAssignment.poolReceipt` for unlinked loops, `v2.receipt` for pools).
  It binds project, wave, assignment and researcher to the Drive file, its
  parent and ancestry, the authorised folder, the revision (`revisionKey`),
  the send time (`dispatchedAt`) and the method. With text checks it also
  holds the SHA-256 of the text (for re-checks), a normalised-text
  fingerprint (for duplicates) and whether the text names the marker (the
  research ID for unlinked loops). The text itself is never stored. Documents
  you confirm yourself get an owner-attested receipt.
* **Wave check** (`evaluateWaveDeliveries`). Each of these blocks `Next`:
  a required researcher with no assignment, an assignment added after the
  freeze or lost since, a required assignment with no receipt, a receipt
  bound to another project, wave, assignment, researcher or file, a revision
  older than the assignment, a file outside the authorised folder, the same
  file proving another assignment (this wave, an earlier wave or another
  project), or the same normalised text in two documents. Optional policy
  (`LoopConfig.deliveryGate`) adds more checks for unlinked loops.
  `requireIndependent` rejects owner-attested receipts. `requireContent` and
  `requireContentMarker` need the "content" verification mode. Pools always
  require independent, content-checked receipts that carry the marker.
* **Re-check** (`recheckReceipt`). Each Drive receipt's file is read again. A
  file that is missing, trashed, moved or unreadable blocks `Next`. For an
  unlinked loop a changed file blocks only with `pinRevision`, as before; a
  pool blocks on any content change. The verifier's `readPort()` is used,
  else the pool's Drive port. *Owner decision (PR #123 review,
  2026-12-19): keep this behaviour; an edited document blocks an unlinked
  loop only with `pinRevision`.*
* **Master register** (`runRegisterGate`, `#97` format, optional for
  unlinked loops, required for pools). The range is read-only and must have
  `evidence_id`, `assignment_id`, `wave_id`, `file_id`, `status` and
  `updated_at` columns. `project_id` is optional; rows naming another project
  are ignored. A receipt without evidence IDs (every unlinked-loop receipt)
  needs exactly one row with its assignment and file, for its wave, with an
  integrated status and a valid `updated_at`. Every receipt of earlier frozen
  waves must still be recorded (`historyReceipts`), and every row of the last
  snapshot that opened the gate must remain (`LoopProject.registerSnapshot`
  for unlinked loops). Each of these blocks `Next`: a missing, duplicate,
  conflicting or stale row, removed history, an invalid header, more than
  50,000 rows, or a register that cannot be read. With no Sheets port
  (`LoopEngineDeps.sheets`, else `orchestration.sheets`) a configured register
  blocks. The result is stored on the wave (`LoopRound.reconciliation`).
* **Legacy register header (unlinked loops only).** *Owner decision (PR #123
  review, 2026-12-19): unlinked loops accept both formats.* A register whose
  header has `research_id`, `agent` and `file_id` but not the six unified
  columns is mapped by `adaptLegacyRegister` (`legacyPool.ts`) into the
  unified form, then judged by the same `evaluateRegisterGate`. The optional
  legacy columns `assignment_id`, `round`, `evidence_id` and `project_id` are
  checked when present. Rows for files that are not this loop's deliveries
  are ignored. A row whose research ID, agent, assignment ID or round
  disagrees with the delivery counts as missing for that delivery and, in
  the current wave, as a conflicting row. A file recorded twice, or a reused
  or empty evidence ID, is a duplicate or schema problem. `project_id` may
  name the loop ID or its derived registry ID; any other value keeps the row
  out. The legacy format has no status or timestamp, so mapped rows count as
  integrated at read time. Linked pools still require the six columns.
* **Relay.** Pools send the receipts to the coordinator automatically
  (`receiptsMessage`) and enter the `reconciling` phase. Unlinked loops do
  not: their coordinators were not briefed on that message. *Owner decision
  (PR #123 review, 2026-12-19): keep the relay manual for unlinked loops; no
  new outbound message.* The first time the register gate fails for a wave,
  the timeline shows the same `receiptsMessage` text (IDs only) for you to
  relay.
* **Stored history.** Waves and receipts stored before the unification
  (`LoopRound.roster`, `LoopAssignment.receipt`) are kept unchanged. They
  are read through `frozenWaveOf` and `fromStoredReceipt` with their original
  binding (the loop project ID and the round ID). A receipt issued after the
  upgrade for such a wave takes the same binding. A wave persisted mid-wave
  resumes without advancing early and without resending
  (`research-loop-unified-gate.test.ts`, "migration safety").
* `DeliveryReceipt` is the runtime record. The exchange format `receipt.v1`
  (#56, `src/research/protocol/schemas.ts`) is separate. Mapping one to the
  other is follow-up work.

#### Guarantee mapping: retired #100 gate → unified model

| #100 guarantee (retired module) | Unified implementation | Ported test |
| --- | --- | --- |
| Frozen roster at dispatch; later config changes ignored (`freezeRoster`) | `freezeLegacyWave` → `RosterSnapshot` + assignment IDs | unit "freezes the dispatched assignments…", integration "a config change after dispatch…" |
| `roster_unassigned`, `unrostered_assignment`, `assignment_missing` | `evaluateWaveDeliveries` (same reasons) | unit "a required agent without an assignment…", "a rostered assignment that vanished…" |
| Pre-#8 rounds not gated | `legacyWaveInput` → undefined | unit "waves from before #8…" |
| `missing_receipt`, `mismatched_receipt` (project, wave, assignment, agent, file) | `evaluateWaveDeliveries` | unit "a missing receipt blocks…", "a receipt bound to another…" |
| `stale_receipt` with clock skew | `evaluateWaveDeliveries` (`dispatchedAt`) and `verifyDelivery` | unit "a stale revision…", integration "a tampered (stale) receipt…" |
| `wrong_folder` | `evaluateWaveDeliveries` (ancestry), `verifyDelivery`, `recheckReceipt` | unit "a document outside…" |
| `duplicate_file` (wave, earlier wave, other project) | `evaluateWaveDeliveries` (`projectDeliveries`, `otherClaimedFiles`) | unit "duplicates…", "a file proven in an earlier wave…" |
| `duplicate_content` (normalised text) | `textFingerprint` (`normalizedTextFingerprint`, same format) | unit "duplicates…" |
| `not_independent`, `content_unchecked`, `marker_missing` | `WaveDeliveryPolicy` | unit "policy…", integration "requireIndependent…" |
| `revalidate`: gone, trashed, moved, denied, changed (+ `pinRevision`) | `recheckReceipt` via `readPort()`; `pinRevision` kept for unlinked loops | unit "re-check before Next…", integration "moved out of the folder or trashed…", "pinRevision…" |
| Register: unreadable / no reader fails closed | `runRegisterGate` `access_denied`; engine blocks without a Sheets port | unit "an unreadable register…", integration "without Sheets access…" |
| Register: header checks, duplicate columns | `parseRegister` (six columns; `project_id` duplicates too) | unit "an empty register…" |
| Register: minimal legacy header `research_id, agent, file_id` (unlinked loops) | `adaptLegacyRegister` → `evaluateRegisterGate` | unit "legacy register format…", integration "the legacy register header…is accepted" |
| Register: row limit (50,000) | `REGISTER_MAX_ROWS` | unit "a register larger than the limit…" |
| Register: `missing_row`, `history_missing` | `missing`, `history_removed` (`historyReceipts`, snapshot) | unit "missing rows…", integration "history preserved" |
| Register: `duplicate_row` | `duplicate` (evidence-less receipt recorded twice; duplicate evidence IDs) | unit "duplicate and conflicting rows…", integration "recorded 2 times" |
| Register: `conflicting_row` (research id, agent, assignment, round) | `conflict` (assignment, file; the assignment ID names the researcher) and `stale` (wave) | unit "duplicate and conflicting rows…", integration "conflicting rows…" |
| Register: `missing_evidence`, `duplicate_evidence` | `schema` row error, `duplicate` | unit "evidence ids must be present and unique" |
| Register: rows of other projects ignored (`project_id`) | optional `project_id` column | unit "rows of another project are not counted" |
| `receiptRelayText` (IDs only) | `receiptsMessage` (automatic for pools, timeline relay for unlinked loops) | unit "relay text lists IDs only…", integration "Next waits until the register records…" |

Owner decisions on these changes (PR #123 review, 2026-12-19):

* **Register format:** unlinked loops accept both the #100 header and #97's
  six columns (see "Legacy register header" above). Linked pools require the
  six columns.
* **Receipts:** relay stays manual for unlinked loops, through the timeline;
  no automatic outbound message.
* **Edited documents:** unchanged. An unlinked loop blocks on an edit only
  with `pinRevision`; a pool blocks on any content change.

## Security and isolation

See [RESEARCH-LOOP-SECURITY.md](RESEARCH-LOOP-SECURITY.md) (#43) for the
trust-boundary map, cross-project isolation, audit and log redaction, and the
adversarial fixtures.

## Reliability: never send twice by accident

* **Write-ahead.** Every message is a `ChatTurn` stored before anything is
  typed: pending → submitting → submitted → replied. Other states are
  uncertain, timed out, failed and blocked.
* **Coordinator reply binding.** After a crash or service-worker restart,
  a submitted coordinator message must appear as the newest user message
  beyond the saved baseline. The reader checks a full-message fingerprint
  when the content script provides one. The same check applies before a
  newer assistant reply can advance the wave. If the exchange changed or a
  send cannot be proved, review the saved conversation before continuing.
* **Typing and sending.** The text is typed and read back. Send is clicked
  only if the box holds exactly the prompt. The coordinator also checks
  the last exchange again after editing the composer. If the page recycled
  the editor, the fresh element is read. If a different draft exists or the
  exchange changed, the app leaves the draft for the owner. A click whose
  effect is unclear is never repeated automatically.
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

## Reading the coordinator (#435)

The reader uses provider turn roles or a bounded transcript whose leading
speaker labels and turn controls identify each message. An unknown newer
turn holds the read. Hidden turns, hidden code blocks and streaming status
are checked separately from text, so a rendered fragment cannot serve as
a finished assignment. A hold shows fixed diagnostic codes and counts.

Exact replies can name a researcher by the stable ID already saved in the
project. Structured ID, project and provider fields must agree with the
saved configuration. Prompt text is preserved through preview and import.
A completed wave with the same researcher-to-prompt assignments is held
even if the coordinator changed the surrounding explanation.

When a linked structured loop sends verified receipts, it now asks for one
`coordinator_receipts_ack` identifying the project and wave. A mismatched
or missing reply holds `Next` before the independent register check. To
recover, correct the assistant reply to the existing receipts message and
resume. Older receipt messages keep the protocol they were sent with.

Synthetic checks cover consecutive waves, edited replies, worker recovery
and role-less ChatGPT layouts. Owner validation remains necessary for the
actual coordinator layout, editor behaviour and rollover in the signed-in
browser. Any live send needs separate authorization. Google authentication
is coordinated separately with Session 04.

## Failure scenarios

| | Scenario | Behaviour |
| --- | --- | --- |
| A | One agent finishes first | Its document is verified. The loop waits for the other; no `Next`. |
| B | Perplexity or Gemini conversation unavailable | That agent is set to *auth required* or *manual intervention*. A required agent holds the loop for the owner (#66, below); research already sent to the other agent keeps running on its platform and its reply is read after resume. |
| C | Agent fails or shows an error | That assignment fails. "Retry" asks before resending a received prompt. |
| D | Malformed coordinator reply | One automatic correction request, then the loop waits for you. Nothing is dispatched. |
| E | Coordinator conversation changed or missing | The loop pauses. A new chat is never created and another conversation is never substituted. |
| F | Drive access fails | The project is blocked with the reason. "Connect Google Drive" grants access again. |
| G | Agent claims an upload that is not in Drive | Not verified. You get the follow-up, recheck and attest options. |
| H | Browser or worker restart | Recovery from stored state. Markers settle interrupted sends. |
| I | Login, CAPTCHA, rate limit | Detected on the page. The affected conversation pauses, and you are notified. |
| J | A session needs attention while the loop runs (#66): signed out, CAPTCHA, another Google account (`/u/N`) or another page | Nothing is typed into it. The coordinator or a required researcher holds the loop (a researcher's CAPTCHA only its own session, #157) (*awaiting you*, or *paused* for a changed coordinator conversation) and records the session in `LoopProject.attentionHold`. "Resume" checks each held session again first and keeps waiting while one still fails. A message that may have gone out stays *uncertain* and is never retyped. An optional pool researcher is only a warning: its assignment is set aside (failed, nothing sent) so the wave does not wait for it. |

### Sessions that need attention mid-wave (#66, `sessionAttention.ts`)

* **Where it is checked.** Every message is checked against the live page right
  before typing, and every reply while it is awaited (`stepTurn`). The checks
  are the existing ones: conversation identity, the Gemini account check of
  the provider adapter (`checkGeminiAccount`), the page's sign-in or CAPTCHA
  banner, and the session tabs' sign-in/CAPTCHA address rule
  (`blockerFromUrl`).
* **Between steps.** When the session tab service (#117) notices a tab of a
  running loop leaving its conversation or showing a sign-in or CAPTCHA, it
  calls `ResearchLoopEngine.sessionNeedsAttention`. The loop is held before
  its next step can type. Policy and load failures of the tab do not hold it.
* **Who blocks.** The coordinator and required researchers hold the loop,
  except that a CAPTCHA on a researcher during research holds only that
  session (#157): the others finish and the next wave waits.
  An optional pool researcher only warns, as in the pool session check
  (#120). A sign-in or CAPTCHA on one pool conversation is recorded for that
  researcher, not as a provider-wide capability hold.
* **Resume.** The owner resumes, with one exception (#157): a loop held only by
  a CAPTCHA continues through the same path once its bound tab shows the
  conversation again, if **Continue by itself** is on
  (see [HUMAN-VERIFICATION.md](HUMAN-VERIFICATION.md#research-loops)). Resume opens and inspects each held
  session first (the same probe as the session check). While one still needs
  attention, the loop keeps waiting with the reason; nothing is sent.
* **Tests:** `tests/integration/research-loop-attention.test.ts` (signed out
  mid-wave, wrong account, signed out while researching, an interrupted send,
  the coordinator, the session tab trigger, optional and required pool
  researchers).

### Recovering a failed exact wave

Pause before inspecting drafts. Remove only confirmed duplicate or damaged
unsent text, keeping any unrelated work. Leave a single matching draft in place.
An explicit **Resume** retries failed research assignments in the current wave
only when both saved records show Send was never reached. A matching draft is
reused. A different draft stops the edit. Review uncertain sends in their
conversation before deciding how to continue. Do not request another wave to
recover a failed paste.

Perplexity receives a single plain-text paste in its Lexical editor. Gemini
document chips are compared using their original link destinations. Current
research plans still require approval. Draft verification precedes Send,
conversation confirmation and independent Drive verification.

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

### Project setup wizard (#29, #30, #66, `SetupWizard.tsx`, `setupWizard.ts`)

Loop page → **Set up a project**. A guided path over the existing pieces: it
has no configuration store, engine or tab logic of its own, and every write
goes through the same routes as the "Researcher pools", "Master prompts" and
dashboard cards. Status: implemented and fixture-tested (unit, integration
and e2e against the local mock chat pages). **Live certification: NOT
EXECUTED.**

1. **Project.** A new project (the `newProjectDraft` roster: one coordinator
   plus four Perplexity and four Gemini rows), or an existing researcher
   pool to edit (`draftFromProject`). Name and description.
2. **Links.** The ChatGPT coordinator link (locked for a saved project:
   replacing it is a rollover) and one row per researcher with provider,
   label, conversation link, role, priority, enabled and required. Rows can
   be added, removed or disabled with no fixed count. Each link is checked
   as you type, with the message tied to its field (`aria-describedby`,
   `aria-invalid`): provider host and conversation path (the loop's own
   `conversationIdentity` rules), a link of the wrong provider for the row,
   the same conversation twice in the draft, and a conversation already used
   by another stored project or an unlinked research loop
   (`linkProblems`). **Paste many** takes one or more links per line
   (bullets, numbering and commas are ignored), sends the single ChatGPT link
   to an empty coordinator field, fills empty enabled rows of each provider
   in order, then adds rows; unusable lines are listed by line number,
   never by link (`splitPasteMany`, `applyPasteMany`).
3. **Master prompt.** Shows what a coordinator of this project is briefed
   with today (project override, else global, else the built-in template)
   with a 12-character digest and a preview, from `orchPromptList`. Choices:
   keep it; pin a specific version (a project version is activated; a global
   version is copied into a new project override and activated, so the
   global prompt does not change); or write a project override, validated
   live with `orchPromptValidate`. Applied after the save with
   `orchPromptCreate` / `orchPromptActivate`. Already pinned coordinator
   generations keep their version.
4. **Drive and register.** Drive folder (link or ID), register spreadsheet
   (Sheets link or ID), sheet name and cells, checked locally
   (`mappingProblems`; the range is composed as `Sheet!A1:H`, quoted when
   needed). **Check access** is optional and read-only: it uses the existing
   `sheetsOpen` metadata route (title and sheet names through the owner's
   Google connection) and never writes. There is no Drive folder check,
   because no read-only folder route exists for the panel; the pool's session
   check reads the folder before the first "Next".
5. **Review.** A summary (counts, never links or IDs), the research loop to
   link (create one, link an existing unlinked loop with the same
   coordinator, or save the pool only; linking needs the folder and the
   register, as `linkProblem` requires), **Check everything**: the roster
   diff and destructive-change confirmation from `orchPreview` (the same
   `PreviewView` as the editor), and the session tabs that would open from
   `wizardTabsPreview`. That route is read-only: it runs `planOpenSessions`
   for the draft's preview against every other configured project, the open
   tabs, the stored associations and the owner's preferences, and returns
   the plan without URLs: sessions, new versus reused tabs, skipped or
   refused sessions with the reason, grouping, background opening, and
   whether the batch is above the confirmation threshold
   (`SESSION_TAB_CONFIRM_ABOVE`, 12: a 1 + 4 + 4 project opens without
   confirmation, 13 or more new tabs wait). Any edit invalidates the
   check; Save needs a fresh one.
6. **Save and start.**
   * `orchSave`: one compare-and-set write to the local registry
     (IndexedDB). If it fails nothing else happens.
   * The prompt choice, then the loop: `loopCreate` (named after the project,
     same coordinator and folder, **one wave at a time**, `autoContinue:
     false`) and `loopLinkRegistry`, or `loopLinkRegistry` on the chosen loop.
   * Session tabs follow the owner's preferences. Editing a pool that is
     already linked relies on `orchSave`'s after-save hook (#153), which opens
     the linked loop's tabs and leaves a notice when a batch waits; the
     wizard shows the tab state and that notice. On a first link the save ran
     before the link, so the hook had nothing to open: when
     `autoOpenOnSave` is on the wizard asks `loopTabsOpen` for the project,
     unconfirmed. A batch above the threshold is never self-confirmed: the
     wizard shows the plan and **Open N tabs**. Opening is navigation only.
   * The existing start gate (`loopTabsStatus` → `authorizedStartGate`) with
     its reasons. **Start authorized research** appears only when
     `startAuthorizedResearch` is on and every gate passes, and research
     starts only when the owner clicks it and confirms (`loopCommand` start
     with `expectedStatus`). Initialising the loop is still the owner's action
     on the dashboard.

Privacy: the draft lives only in React state; nothing is written to
`localStorage` (a test checks it). Conversation, Drive and Sheets links
appear only inside input fields, never in text, events, notifications or
route responses; errors name the provider, the row or the other project.

Keyboard: the step list is a `nav` of buttons with `aria-current="step"`,
focus moves to the step heading on every step change, Back is always
available, and Next checks the steps being left.

Tests: `tests/unit/setup-wizard-links.test.ts` (helpers),
`tests/unit/setup-wizard-component.test.tsx` (the component against the real
routes with fake tabs), `tests/integration/setup-wizard.test.ts` (the
preview route; save, link and open for 1 + 4 + 4 and 1 + 8 + 8; the
after-save hook on an edit) and `tests/e2e/setup-wizard.spec.ts` (the real
extension with mock links: nine grouped background tabs opened on save without confirmation,
the start gate, Start only on click; an expanded 1 + 8 + 8 pool waiting for
the confirmation).

### Operations panel (#40, `opsView.ts`, `OpsPanel.tsx`)

`view()` returns `ops`, which is derived only from the stored project,
rounds, assignments, turns and events. It is the same after a restart. It
shows:

* the coordinator generation (a linked loop's active generation from the registry; otherwise 1);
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

### Control centre and owner alerts (workstream H, `overview.ts`, `ownerAlerts.ts`, `ControlCentre.tsx`)

Status: fixture-certified, live NOT executed.

`deriveOverview` (pure, in `src/research/loop/overview.ts`) builds one row per
loop: status, phase, current wave or round, coordinator generation and
rollover state, per-researcher status (`idle`, `assigned`, `writing`,
`replied`, `verified`, `blocked`, with cooldown and lease), delivery and
register gate state, blocker reason, pending approvals (generic
`{ kind, label }`) and blocked or failed sessions. Linked loops list the
pool researchers of the current wave's frozen roster (else the pool's enabled
researchers); two-agent loops list their enabled agents. `deriveOps` uses the
same function, so `OpsView.researchers` is filled for both kinds of loop.

The read-only `loopOverview` route (optionally `{ projectId }`) adds pool
names, live conversation leases (`LeaseStore.live`) and the shared scheduler's
cooldowns and blocked researchers (`SchedulerStateStore.load`); a failed live
read falls back to the durable records. It never returns a conversation URL,
a conversation key, a Drive or Sheets ID or prompt text; untrusted error text
is bounded and its links replaced. `loopPauseAll` pauses every running loop
(resumable). The control centre sits at the top of the Loop page with
per-row Open, Pause and Resume (through `loopCommand` with `expectedStatus`),
**Pause all** and **Emergency stop: all loops** (`loopEmergencyStop`).

Owner alerts (`notifications` permission, owner decision 2026-12-19): the
background observes every saved loop and raises a generic desktop alert when a
loop enters *needs owner*, *approval waiting*, *rollover approval* or
*research complete*, and after an emergency stop. One alert per loop and kind
every five minutes; states present at worker start are primed, not alerted.
The project name is included only with the local per-project opt-in
(`loopSetAlertPrefs`, `chrome.storage.local`, off by default). The badge is
unchanged.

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
  for a single open when background opening is off). "Exact conversation"
  is the identity in `identity.ts`. A trailing slash, a query string or a
  fragment does not make it another conversation; another Gemini account
  (`/u/N/`) does. *Force new tab* works only for an owner request. Automatic opening never adds a second tab on a
  conversation. Batches of more than 12 new tabs need the owner to confirm the
  preview (`SESSION_TAB_CONFIRM_ABOVE` in `SessionTabPlan.ts`, raised from 6
  by owner decision on 2026-12-19), and the hard cap is 30. Automatic triggers (save, restore) cannot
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
  *missing*, and so does a remembered tab that no longer exists (checked
  before every open and status request), so the dashboard and the start gate
  never count a tab from before a restart. A closed tab is not reopened by
  itself.
* **Restore after a browser restart.** About 5 seconds after the browser
  starts, the extension adopts the tabs Chrome restored, matched by
  conversation. It no longer counts them as tabs it opened, so *Close tabs
  opened by the extension* leaves them alone. It then reopens missing sessions that had a tab, only if
  *Restore missing tabs* is on. It runs on `runtime.onStartup` and also on
  the first service-worker start of a browser session (marker in
  `chrome.storage.session`), because `onStartup` was not delivered in
  automated Chromium relaunched on the same profile. That marker is also
  cleared when the extension is reloaded or updated, so a restore runs then
  too. It runs at most once per browser session. More than 12 new tabs (all
  projects together) are not opened: the *Session tabs* card shows the
  warning, and the owner opens them from the preview. Restoring never starts
  research. When a
  session's conversation changes (an edited link, or accepting the
  coordinator's proposed configuration), the association moves to the new
  conversation and the old tab is left open.
* **Grouping** uses `chrome.tabs.group`, which needs no extra permission.
  Only the new tabs the extension opens for a project are grouped, one group
  per project. A tab that is reused, such as one the owner opened, is never
  moved into the group. The group is titled with the project's display name
  through `chrome.tabGroups.update`, which needs the `tabGroups` permission
  (added by owner decision on 2026-12-19; justified in
  [Chrome Web Store readiness](CHROME-WEB-STORE.md#permission-justification)).
  The title comes from `sessionGroupTitle` (pure, `SessionTabPlan.ts`):
  control and bidi characters are removed, whitespace is collapsed, words
  that look like a URL, a host, an e-mail address or a long opaque ID (such
  as a Drive ID) are dropped, and the rest is cut to 40 characters; an empty
  result becomes "Research". A conversation URL or private ID is never used.
  Without `chrome.tabGroups` (an older browser, or a test double) the group
  stays untitled and the tabs open as usual. After a restart, Chrome restores its own groups, but
  the extension does not know their new IDs. A reopened tab therefore goes
  into a new group.
* **Preferences** are stored locally, set by the owner under *Session tabs →
  Tab preferences*, and default to the conservative values:
  `autoOpenOnSave: false`, `reuseExistingTabs: true`, `groupByProject:
  false`, `restoreMissingTabs: false`, `openInBackground: true` and
  `startAuthorizedResearch: false`. An owner who wants other values turns
  them on in the panel. A project's own *Open configured conversations on
  save* choice overrides `autoOpenOnSave`. Opening on save covers creating
  or editing a loop and saving a researcher pool (`orchSave`) that a loop is
  linked to. Linking a pool to a loop does not open tabs. The pool's Drive
  folder is never opened as a tab. This is a deliberate owner decision
  (2026-12-19), not a gap: the session check reads the folder through the
  Drive API, and a Drive tab would add a private link to the tab strip
  without helping the loop. Batches of more than 12 new tabs also wait on
  save. A standard 1 coordinator + 4 Perplexity + 4 Gemini project is 9
  tabs, so it opens on its first save without a confirmation; a larger pool
  (for example 1 + 7 + 6) waits. A loop save shows the warning on the Loop
  page. A pool save shows it in the *Session tabs* card.
  `startAuthorizedResearch` only shows a *Start authorized research* button.
  The button appears once every gate in `authorizedStartGate` passes: the
  project is initialised, the proposed configuration is accepted, the loop
  is draft, paused, or ready and waiting for the owner (the session check
  passed, one wave at a time) with nothing blocked, a round budget is set (one wave
  or a continuous limit), and every enabled session's tab is open on its
  conversation. The owner still clicks the button and confirms, and the
  engine checks everything again. Nothing starts after an automatic open or
  a restore.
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
  preview still needs confirmation above 12 new tabs.

Tests: `tests/unit/session-tab-pool.test.ts` (adapter and held planner) and
`tests/integration/session-tabs-pool.test.ts`. The integration tests cover
1 coordinator + 4 Perplexity + 4 Gemini, expansion to 6 + 6, a disabled
and a removed researcher, two linked projects with identical researcher IDs
next to an unlinked loop, a rollover moving the association, a refusal
during the freeze and a rollback, restart recovery, the status route, and
no lease, scheduler or sent-text side effects. `tests/e2e/session-tabs.spec.ts`
opens a linked 2 + 2 pool through the real extension against local mock
pages.

`tests/e2e/session-tabs-prefs.spec.ts` turns every owner preference on and
checks the following through the real extension:

* Saving a loop opens its sessions in the background, in one group.
* An owner's tab on the same conversation, with a query and a fragment, is
  reused and stays out of the group.
* Saving again opens nothing.
* Saving a linked pool opens every researcher. Two projects get two groups.
* A 1 + 4 + 4 pool waits for the owner's confirmation.
* The *Start authorized research* button appears only once every gate
  passes, and research starts only on the owner's click.
* A relaunch of the same profile (with and without Chrome's own session
  restore) adopts the restored tabs and reopens the missing one without
  duplicates. A 12-tab restore waits for the owner.

`tests/integration/session-tabs-prefs.test.ts` covers stale tabs, notices,
address variants and the ready gate. All of this is mock-only, with no live
certification. A real Chrome restart of an installed (not command-line
loaded) extension has not been observed.

### Coordinator rollover (#31, `coordinatorRollover.ts`, `localRollover.ts`, `CoordinatorRolloverCard.tsx`)

Owner-initiated only. `LoopRollover` drives `RolloverManager` under the
engine's per-loop lock (`ResearchLoopEngine.withLoop`):

* **start** records the intent (open assignments, wave counters, old URL).
  While it is not terminal, `stepTurn` types nothing new for the loop
  (`rolloverHolds`), "Next" and the receipts are held, and work already
  sent continues to be read and verified. Refused while a coordinator
  message is submitting, submitted or uncertain.
* **capture** takes the link the owner pasted (an existing ChatGPT `/c/`
  conversation used by no project) and fixes the handoff: the rendered
  master prompt plus the bounded recovery handoff, fingerprinted.
* **confirm** takes the reply the owner pasted. `checkReady` requires one
  `coordinator_ready` object with this project ID, the handoff nonce and
  the protocol version. One compare-and-set save activates the new
  generation and archives the old one.
* **adopt** (also run by `recover()` at worker start, before the engine)
  sets the loop's coordinator to the active generation, marks it briefed,
  re-addresses never-typed coordinator messages (same text and marker,
  resealed), and marks messages sent to the old conversation and never
  answered as failed, so the owner decides whether to ask again.

Context exhaustion (`detectContextExhaustion`) on a coordinator page
blocks that message and records `orchestration.rolloverProposal` (linked)
or `coordinatorProposal` (unlinked, once initialized). It never starts a
rollover.

A browser-verified handoff must be the newest user message in the captured
successor conversation. The automatic path checks the approved origin,
the new chat and the pending intent again immediately before Send. It
persists each attempt, so a definitively unsuccessful attempt allows one
retry across restarts. A send with uncertain outcome is reconciled from
history. Activation checks the old generation and conversation binding
before the registry write. Recovery finishes an already committed switch,
or abandons an intent whose predecessor was replaced elsewhere.

**Loops without a researcher pool** go through the same `LoopRollover`
steps. `localRolloverManager` (`localRollover.ts`) runs `RolloverManager`
over the loop itself. The intent is `LoopProject.coordinatorRollover`. The
"registry" is the loop's coordinator: `coordinatorGeneration`,
`coordinatorArchive` and `coordinatorRevision`, which the activation's
compare-and-set checks.

- The handoff is `handoffPrompt(config)`, the same protocol v2 briefing an
  unlinked loop prefixes to its first "Next" (#35), and the recovery handoff.
- Adoption records `coordinatorAdopted`. `localRolloverHolds` holds until
  then, so a restart between activation and adoption still types nothing
  until `recover()` has re-addressed the held messages.

**Automatic replacement after one approval** (owner decision 2026-12-19,
`autoRollover.ts`, `LoopRollover.approveAuto` / `advance` / `advanceAll`).
The card's **Replace automatically** asks the owner once (a confirm dialog).
The route `orchRolloverAuto` carries the ID of the rollover the card showed,
or none, in which case a new rollover is started for this approval. The
approval is recorded on that intent (`RolloverIntent.auto.approval`). A stale
card, a second approval of the same rollover, or a finished rollover's ID is
refused. A later rollover needs its own approval. Nothing below runs without
the approval. Each step is recorded on the intent before the next one starts,
and `advance` performs one step per call. The background calls `advanceAll`
after the approval, on its own timer while waiting, and from the one-minute
alarm. The steps run under the same per-loop lock and the same dispatch freeze
as the manual flow:

1. **open** (`opening` is recorded first) ChatGPT's new-chat page on the
   origin of the coordinator being replaced (`newChatUrlFor`: for
   `https://chatgpt.com/…`, `https://chatgpt.com/`). It opens in a background
   tab through `BrowserChatDriver.openNewChat`, which uses the same tab and
   navigation services and checks the domain policy.
2. **check** (`checkNewChatPage`): the tab is still that new-chat page (a
   sign-in redirect is not), with no sign-in, CAPTCHA, error or usage notice,
   a message box, an empty chat and no draft. The ChatGPT account cannot be
   read from the page, so a different account is **not detectable**; the
   owner's signed-in tab is used as it is. The handoff (master prompt pinned
   at rollover start, #30, plus the bounded recovery handoff) is fixed and
   fingerprinted (`auto.master`, `auto.fingerprint`).
3. **send** (`sending` is recorded first) types and submits the handoff
   through the chat driver. A failure before the click is definitively not
   sent: the message box did not hold the exact text, or Send was missing or
   disabled (`definitelyNotSent`). Only then is the handoff typed again,
   automatically, at most once. Any other outcome, including a restart during
   `sending`, is `unclear` and is never retyped. The page is still read for
   the handoff's marker; once the reply deadline passes, the rollover is held
   for the owner.
4. **capture**: once the page shows the handoff's marker and a `/c/` address
   (`captureConversationUrl`), the manager's capture checks run. The address
   must be an existing ChatGPT conversation used by no project; an unlinked
   loop also checks that no other loop uses it. Then the same handoff is
   recorded as prepared and sent (fingerprint compared).
5. **confirm**: the reply is read through `chatgptAdapter.classify` (the
   adapter's completion rule) and checked with `checkReady` (project ID, nonce
   and protocol). Then the manager's `verify` and compare-and-set `activate`
   run, and the loop adopts the new generation as in the manual flow.

Failures:

* A page that fails the check, a tab that cannot be opened or read, a handoff
  not sent twice, a confirmation naming another project (at once), no address
  or no valid confirmation before the reply deadline (`replyTimeoutMs`,
  5 minutes by default), three bad confirmations, a conversation already used,
  and a lost compare-and-set all **roll back**. The old generation stays
  active and the card offers the manual start again.
* Cancel works at every step.
* While the extension acts (`approved` … `sent`), the manual capture and
  confirmation are refused. After an unclear send or a hold they are offered
  again.
* After a restart, `recover()` schedules `advance`, which continues from the
  recorded step. A restart in `opening` may leave one extra empty new-chat
  tab; nothing is typed twice.
* Wave IDs, researcher IDs and URLs, open assignments and the loop's resume
  behave exactly as in the manual flow.
* The successor URL is stored locally (intent and registry or loop) and is
  never in the view, the timeline or logs. Error text is passed through
  `redactConversationUrls`.

Not verified: live ChatGPT. The new-chat page, the address assignment and the
reply timing are exercised only against fakes and the e2e mock page
(`/mock-chat/chatgpt/new`).

Tests: `tests/integration/research-loop-rollover-auto.test.ts` (full path
linked and unlinked; approval bound and not reusable; nothing without
approval; each page problem; one resend; unclear send held; wrong project;
bad reply and timeout; no address; address in use; lost compare-and-set;
manual steps refused while acting; a restart after each of 0–8 steps and
during `sending`), `tests/unit/loop-auto-rollover.test.tsx` and the second
test in `tests/e2e/coordinator-rollover.spec.ts`.

Tests: `tests/integration/research-loop-rollover.test.ts` (owner flow,
mid-wave freeze, a restart after every transition and inside activation,
wrong project, wrong nonce, invalid links, a lost compare-and-set, cancel,
context exhaustion), `tests/unit/loop-rollover-card.test.tsx` and
`tests/e2e/coordinator-rollover.spec.ts`; unlinked loops in
`tests/integration/research-loop-rollover-unlinked.test.ts`.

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
| #8 | Unified delivery gate for Next on #97's model: frozen wave, receipts, Drive re-check, master register; legacy loops as a pool of two; migration safety; oracles on a legacy loop and a pool | `unified-delivery-gate.test.ts`, `research-loop-unified-gate.test.ts`, `research-loop-pool.test.ts` |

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
  make them publish; it can only ask, then verify. The separately opted-in
  restricted recovery publisher (#326) is described below.
* Delivery gate (#8): there is no settings UI for `deliveryGate` yet. It is
  set through `LoopConfigInput.deliveryGate`. An unlinked loop's register is
  read through the pool's Sheets port, which the background worker wires.
  Receipts of unlinked loops are not sent to the coordinator automatically
  (owner decision); the timeline shows the text to relay. No live Drive or Sheets validation.
* Folder listings stop at 10 pages / 1,000 files per folder (#37); past that,
  delivery checks that need the listing fail closed instead of searching
  further. Paging is tested against a fake Drive endpoint only.
* A loop runs only while Chrome is open. The minute alarm resumes it after
  the worker sleeps, but not after Chrome is closed.


### Exact-mode delivery IDs (#37)

For overlapping researchers sharing a project folder, the coordinator may put **one
unique marker line** in each prompt, for example `BIA-DELIVERY-ID: fixture-wave01-report01`.
In that prompt it must ask the researcher to name its document exactly
`fixture-wave01-report01` (or that name with `.md` / `.txt`) and include the same
standalone marker line in its document. Use a fresh ID for every assignment and
wave. The extension still types only the coordinator's unmodified prompt and “Next”.

The verifier searches the authorized project folder and verifies the file name,
content marker, complete pre-dispatch baseline, creation time, actual parent
ancestry, required sections, content length, and stable revision. Multiple
matching files or repeated IDs hold the assignment. The final wave gate searches
again, so a late duplicate or replacement cannot unlock “Next”. Existing prompts
without markers keep the original attribution rules. A file outside the assigned
folder or a provider success claim alone is not a receipt.

If the provider saves outside the destination or cannot write, the assignment
remains held until the owner or a separately authorized publisher corrects the
placement; polling can then verify the corrected file without resending research.
The #37 verification path itself does not grant write access, copy or move
files, or convert inline responses to documents. Automatic recovery writes require a separately approved
publisher with account/folder binding, durable write intent, deduplication, and
independent read-back. This is intentional: #37 and the exact loop's verification
contract are read-only.

### Opt-in restricted Drive recovery (#326)

On a saved linked project, use **Restricted Drive recovery** in the Project
Registry editor. Enter one distinct submission folder ID per enabled researcher,
review the consent, and enable it. The owner must already have granted the
existing limited Drive publishing scope (`drive.file`) and connected the same
Google account used for verification. This does not request broader write
access. The setting stays local, defaults to off, and can be disabled. Account,
root, mapping, isolation and destination ancestry are checked again before a
write.

Recovery applies only to a completed exact-mode reply with a verified submit,
unique delivery ID and complete pre-dispatch baseline. It has two modes:

* A unique freshly created, content-verified document directly inside the
  authorized project root may move to that researcher's configured submission
  folder, if the existing limited permission permits it.
* For a provider that cannot publish, explicitly request inline-only delivery
  in the original coordinator prompt; do not ask it to upload as well. Example:

      BIA-DELIVERY-ID: fixture-wave02-report01
      BIA-RECOVERY: INLINE
      Do not create or upload a provider document. Return only the complete report
      between BIA-RECOVERY-BEGIN and BIA-RECOVERY-END on their own lines.
      Include BIA-DELIVERY-ID: fixture-wave02-report01 as a standalone line
      inside the report, followed by the requested evidence and sections.

  The prompt must contain the delivery ID on exactly one standalone line.
  The reply must be a complete bounded block with the same standalone ID;
  the extension uploads its body as a Markdown file to the authorized folder.
  A partial answer, linked provider document, duplicate name, excluded folder
  or incomplete bounded listing is not sufficient.

A provider document outside the project root (including My Drive root) is
not automatically moved or copied. When limited access is refused, the owner
must place the correct document in the configured folder or resolve file-specific
access. No broad discovery, permissions changes, sharing or overwrites occur.
Each potential write has a durable assignment-bound intent with a reserved
file ID or verified existing file ID, destination and content fingerprint.
After a lost response or restart, the publisher only reconciles that same
receipt; it does not repeat a possibly completed write. If reconciliation
cannot prove placement the assignment stays held.

Nothing is written while the loop is paused ("Check Drive" only reads), after
Stop, or once another worker holds the loop's step; this is checked again right
before the write. When a write was refused or never landed, place the document
in the submission folder yourself, named with its delivery ID. The assignment
then shows it under "Needs you": confirm it with "This is the document". It is
checked in Drive like any other pick. While the document the recovery placed is
still in Drive, no other document is accepted for that assignment; move the
unwanted one to the trash first. When a Master Register is configured, a
recovered document needs its row there too before "Next".

Before moving, source parent
and version are re-read; this is not an atomic Drive compare-and-swap against
external concurrent edits. Independent read-back and the existing wave gate
must prove current placement and content before Next.

The regression fixture uses two synthetic projects with eight distinct
researcher folders each, simulating eight project-root moves and eight
inline Markdown uploads, including lost write replies. This is not a live
provider or Google Drive permission test.
