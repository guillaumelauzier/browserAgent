# Provider compatibility and certification

Status: consumer conversation adapters (#32–#34) are implemented and verified against synthetic fixtures only; real-service validation is outstanding and no provider is live-certified. Existing API/manual relay is documented in RESEARCH-ARCHITECTURE.md.

| Provider | Intended capabilities | Current certification |
|---|---|---|
| ChatGPT | Existing conversation, Next, structured assignments, private URL capture, context-exhaustion detection, coordinator rollover | Synthetic fixtures only; not live-verified |
| Perplexity | Persistent researcher sessions, prompt submission, completion, deep-research status, Drive receipts | Synthetic fixtures only; not live-verified |
| Gemini | Persistent researcher sessions, account binding, research plan hold, progress, completion, Drive receipts | Synthetic fixtures only; not live-verified |
| Google Drive/Docs/Sheets | Authorized read-only artifact and register verification | Real OAuth/content verification outstanding |
| Ollama (agent model, local) | OpenAI-compatible chat with tool calling; capability probe (`/api/tags`, `/api/show`) | Synthetic fixtures (M8, [RECOVERY.md](RECOVERY.md)) and one scripted run on a real server in a container ([#134 record](REAL-SERVICE-CERTIFICATION.md#local-model-recovery-134)); owner's machine not verified |
| llama.cpp server (agent model, local) | OpenAI-compatible chat; tool calling with `--jinja`; probe (`/health`, `/props`, `/v1/models`) | Synthetic fixtures (M8) and one scripted run on a real server in a container ([#134 record](REAL-SERVICE-CERTIFICATION.md#local-model-recovery-134)); owner's machine not verified |

## Capability matrix (#55)

Source of truth: [`provider-compatibility.json`](provider-compatibility.json). Status logic: [`src/research/compatibility.ts`](../src/research/compatibility.ts). Sync and evidence checks: [`tests/unit/provider-compatibility.test.ts`](../tests/unit/provider-compatibility.test.ts). The table below is generated from the JSON (`renderCompatibilityTable`) and a test fails when they differ.

- **Claimed** is what the code is designed to do. `supported` means implemented and passing the cited synthetic fixtures or mocked-API tests — it is **not** live certification. `proposed` means not implemented.
- **Effective** is computed as of the JSON's `asOf` date: no evidence → `unknown`; any evidence recorded `fail` → `failing`; newest passing evidence older than `policy.maxEvidenceAgeDays` (90) → `stale`; otherwise the claimed status. Claimed `supported`/`partial` without dated passing evidence is a validation error.
- **Evidence** cites only fixtures and tests that exist in this repository (the test checks each path and test name). The SHA is the commit the tests were observed passing at (base `e4aa2bf`, full Vitest suite 764/764 on 2026-12-19; adapter hardening `e09e20b`, full Vitest suite 2489/2489 on 2026-12-19); Playwright e2e specs are not cited because they were not executed for this record.
- **Live** is `not-verified` or `unknown` for every row: no authorized live provider, OAuth or Drive test has been run (see [real-service certification](REAL-SERVICE-CERTIFICATION.md)). Only passing evidence of kind `live` can make it `verified`; the function downgrades any other claim.
- **Interface date** is the date of the last change to the selector profile (`profiles.ts`), whose selectors were exercised only against synthetic fixtures. A provider UI change invalidates the affected rows until the fixture and profile are updated and re-run.

Maintenance: when a fixture, selector profile or adapter changes, update the entry's evidence (path, test, full SHA, date, result), bump `asOf`, paste the regenerated table, and run `npm test`. Record failures as `result: "fail"` rather than deleting evidence.

<!-- compat-matrix:start -->
| Provider | Interface | Capability | Fixture / test | Evidence SHA, date, result | Claimed | Effective | Live | Selector / interface drift |
|---|---|---|---|---|---|---|---|---|
| ChatGPT | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Read messages, composer and streaming state of an existing conversation | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass<br>e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Message roles via data-message-author-role; composer #prompt-textarea; Stop via data-testid=stop-button. Fixture markup is synthetic; semantic fallbacks (role=textbox, buttons named Send/Stop) cover some drift. Update profiles.ts and the fixture together. Alternative selectors in each profile list and localized (FR/DE/ES) Send/Stop names are fixture-tested; inline edit boxes inside messages are never taken for the composer. |
| ChatGPT | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Insert the complete prompt, verify it, submit; unclear submit never repeated | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Send button data-testid=send-button / #composer-submit-button / aria-label 'Send prompt'. A renamed button falls back to the semantic Send lookup. |
| ChatGPT | loop protocol JSON in conversation text (src/research/loop/protocol.ts) | Structured assignment extraction from the coordinator's reply (Next) | `tests/unit/loop-protocol.test.ts` (unit)<br>`tests/integration/research-loop.test.ts` (integration) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Provider-independent text protocol; depends on the reply text being readable (lastAssistantText). Markdown rendering changes can alter code fences. |
| ChatGPT | page text and error banner (detectContextExhaustion in src/research/orchestration/adapters/chatgpt.ts; wording in adapters/notices.ts) (profile dated 2026-12-19) | Detect a full coordinator conversation (proposes a rollover; usage limits stay a quota signal) | `tests/unit/orchestration-context-exhaustion.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Wording-based on synthetic paraphrases (English, French, German, Spanish); the live notice text was not observed. A new phrasing is missed and the turn shows as an error or an unreadable reply; the owner can still start a rollover by hand. |
| ChatGPT | adapter over ChatInspection (src/research/orchestration/adapters/chatgpt.ts, common.ts) (profile dated 2026-12-19) | Classify the coordinator page (ready, streaming, complete, sign-in, CAPTCHA, quota, error, wrong conversation, full, unknown) and never type into a page that needs the owner | `tests/unit/orchestration-adapter-chatgpt.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Depends on the ChatPage inspection above; adapter logic is provider-independent and pure. |
| ChatGPT | tab address only (captureConversationUrl in src/research/orchestration/adapters/chatgpt.ts; rollover manager src/research/orchestration/rollover.ts) | Capture the actual private URL of a newly created successor conversation | `tests/unit/orchestration-adapter-chatgpt.test.ts` (unit)<br>`tests/unit/orchestration-rollover.test.ts` (unit)<br>`tests/integration/research-loop-rollover-auto.test.ts` (integration) | e09e20b 2026-12-19 pass<br>58bda37 2026-12-19 pass | partial | **partial** | not-verified | No selectors: the address the tab shows is captured once and never overwritten. In the automatic rollover it is read from the new chat once the handoff's marker is visible (fakes and the e2e mock new-chat page); live ChatGPT address assignment is not verified. |
| ChatGPT | rollover state machine (src/research/orchestration/rollover.ts, src/research/loop/coordinatorRollover.ts) | Coordinator rollover to a verified successor generation | `tests/unit/orchestration-rollover.test.ts` (unit)<br>`tests/unit/loop-rollover.test.tsx` (unit)<br>`tests/integration/research-loop-rollover-auto.test.ts` (integration)<br>`tests/integration/research-loop-rollover.test.ts` (integration) | e09e20b 2026-12-19 pass<br>58bda37 2026-12-19 pass | partial | **partial** | not-verified | Manual (the owner creates the successor and pastes its link and reply) or automatic after one owner approval per rollover. Tested with in-memory fakes and mock pages; not exercised against a live ChatGPT conversation. |
| ChatGPT | new-chat page of the old coordinator's origin (LoopRollover.advance in src/research/loop/coordinatorRollover.ts, src/research/loop/autoRollover.ts; BrowserChatDriver.openNewChat) | Open the successor ChatGPT conversation automatically once the owner approves a rollover | `tests/integration/research-loop-rollover-auto.test.ts` (integration)<br>`tests/unit/loop-auto-rollover.test.tsx` (unit)<br>`tests/e2e/coordinator-rollover.spec.ts` (e2e) | 58bda37 2026-12-19 pass | partial | **partial** | not-verified | Fixture-verified only (fakes and the e2e mock new-chat page). After the owner's single approval of a rollover, a background tab opens the new chat; it is checked (no sign-in, CAPTCHA or notice; empty; no draft), and the handoff is typed once through ChatPage. The ChatGPT account is not detectable. Live new-chat markup and address assignment are not verified. |
| Perplexity | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Read messages and composer of a persistent researcher conversation | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | User turns data-testid=user-query; answers #markdown-content-*; composer textarea#ask-input. Synthetic fixture only. |
| Perplexity | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Insert, verify and submit a prompt | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Submit data-testid=submit-button / aria-label Submit. |
| Perplexity | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Detect CAPTCHA and stop instead of bypassing | `tests/unit/loop-chat-page.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e4aa2bf 2026-12-19 pass<br>e09e20b 2026-12-19 pass | supported | **supported** | not-verified | CAPTCHA detected by challenge iframes and widgets (Cloudflare, Turnstile, reCAPTCHA, hCaptcha), localized interstitial titles, challenge wording on pages without a message box, or a challenge/sign-in address. Profile sign-in markers count even beside a message box. A new challenge provider would be missed and would surface as a missing composer instead. |
| Perplexity | consumer web UI; research selectors in src/browser/content-side/chat/profiles.ts; adapter src/research/orchestration/adapters/perplexity.ts (profile dated 2026-12-19) | Deep research progress/completion status distinct from ordinary streaming | `tests/unit/loop-chat-page.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Research status read from synthetic markers (data-testid=research-progress, deep-research-status[data-state]); the live markup is not known. If the markers are missing, research falls back to ordinary streaming and quiet-time completion. |
| Perplexity | adapter over ChatInspection (src/research/orchestration/adapters/perplexity.ts, common.ts) (profile dated 2026-12-19) | Classify a researcher thread (ready, streaming, research running, complete, sign-in, CAPTCHA, quota, error, wrong thread, unknown) and pause on limits without switching accounts | `tests/unit/orchestration-adapter-perplexity.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Depends on the ChatPage inspection above; adapter logic is pure. |
| Gemini | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Read messages and composer of a persistent researcher conversation | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Custom elements user-query / model-response; composer rich-textarea .ql-editor. Synthetic fixture only. |
| Gemini | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Insert, verify and submit a prompt; unclear submit reported | `tests/unit/loop-chat-page.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Send button.send-button / aria-label 'Send message'. |
| Gemini | consumer web UI; selectors in src/browser/content-side/chat/profiles.ts (profile dated 2026-12-19) | Detect usage-limit notices and hold prompts for a cooldown | `tests/unit/loop-chat-page.test.ts` (unit)<br>`tests/unit/loop-capabilities.test.ts` (unit)<br>`tests/integration/research-loop-remediation.test.ts` (integration)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e4aa2bf 2026-12-19 pass<br>e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Limit notices read from role=alert text in English, French, German and Spanish (synthetic paraphrases); retry times parsed in the same languages, clock times ignored. Wording changes may be classified as a generic error rather than a quota. |
| Gemini | consumer web UI; research selectors in src/browser/content-side/chat/profiles.ts; adapter src/research/orchestration/adapters/gemini.ts (profile dated 2026-12-19) | Deep research plan held for the owner's approval (never approved automatically); progress and completion | `tests/unit/orchestration-adapter-gemini.test.ts` (unit)<br>`tests/unit/loop-chat-page.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Plan read from deep-research-confirmation-widget / data-test-id=research-plan or a visible approval button named Start research (FR/DE/ES names synthetic). The button is reported, never clicked. Live markup not verified. |
| Gemini | conversation address /u/N (src/research/orchestration/adapters/gemini.ts) (profile dated 2026-12-19) | Detect a page on another Google account than the bound one and never switch accounts | `tests/unit/orchestration-adapter-gemini.test.ts` (unit)<br>`tests/unit/orchestration-adapter-hardening.test.ts` (unit) | e09e20b 2026-12-19 pass | supported | **supported** | not-verified | Address-based (/u/N); Google may change how the account index appears in the address. |
| Perplexity, Gemini | publication_report JSON in agent reply (src/research/loop/protocol.ts) | Extract the agent's Drive publication claim (untrusted) | `tests/unit/loop-protocol.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Text protocol; independent of page markup beyond reading the last reply. |
| Google Drive | Drive API v3 read-only metadata (src/research/loop/DriveVerifier.ts) | Independently verify an agent's document: folder, freshness, name, not trashed | `tests/integration/research-loop.test.ts` (integration) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | API contract, not selectors; tested against an in-memory fake (tests/integration/loopFakes.ts), not Google. |
| Google Drive | Drive API v3 upload with drive.file (src/integrations/google-drive/DriveClient.ts) | Upload a report once, label it and verify on read-back | `tests/integration/research-publish.test.ts` (integration) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Mocked fetch only; real OAuth and API responses not exercised. |
| Google OAuth | chrome.identity / implicit flow (src/integrations/google) | Incremental scopes, token caching and revocation | `tests/unit/google.test.ts` (unit) | e4aa2bf 2026-12-19 pass | partial | **partial** | not-verified | Real consent screens, client configuration and verification status are outside fixtures (#5). |
| OpenAI-compatible API | chat completions over fetch (src/research/adapters/ApiAdapter.ts) | Send once, classify cut-off/uncertain answers, retry only unprocessed 429/503 | `tests/unit/research-adapters.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | Response shape (choices, finish_reason, usage, citations) is mocked; provider-specific extensions are not verified. |
| Manual relay (any) | user copies prompts and answers (src/research/adapters/ManualAdapter.ts) | Fallback when automation is unsupported | `tests/unit/research-adapters.test.ts` (unit) | e4aa2bf 2026-12-19 pass | supported | **supported** | not-verified | No provider dependency; the user performs the provider interaction. |
| All consumer UIs | consumer web UI | Bypass CAPTCHA, login or quotas | — | — | unsupported | **unsupported** | unknown | Deliberately not supported (provider terms and security policy). |
<!-- compat-matrix:end -->

## Adapter hardening fixtures (#31–#34)

The [browser adapter contract suite](../tests/unit/browser-adapter-contract.test.ts) runs independent synthetic DOMs through the content-side driver and response parsers. All three profiles cover prompt spacing and blank lines, stale and delayed replies, structured extraction, selector drift, and blocked writes. Only new matching user history acknowledges a submission. Owner live checks are still required for current selectors, editor behavior and provider response rendering.

What the synthetic fixtures verify (Vitest, jsdom; no live calls). Fixture files: [`tests/unit/loop-chat-page.test.ts`](../tests/unit/loop-chat-page.test.ts) (DOM, content side), [`tests/unit/orchestration-adapter-hardening.test.ts`](../tests/unit/orchestration-adapter-hardening.test.ts) (page observations, all three adapters), [`tests/unit/orchestration-context-exhaustion.test.ts`](../tests/unit/orchestration-context-exhaustion.test.ts) with the corpus in [`tests/adapterFixtures.ts`](../tests/adapterFixtures.ts). Page wording lives in [`adapters/notices.ts`](../src/research/orchestration/adapters/notices.ts), shared by ChatPage and the adapters.

| Page variant | Typed state | ChatGPT | Perplexity | Gemini |
|---|---|---|---|---|
| Alternative selectors in each profile; localized Send/Stop names (FR/DE/ES) | inspection fields | fixture | fixture | fixture |
| Reply still streaming, or text still growing, or page not quiet | `generating` (never `complete`) | fixture | fixture | fixture |
| Regenerated earlier reply (no new reply) | `awaiting_reply` | fixture | fixture | fixture |
| Owner edited the "Next" message (nonce gone) | reply rejected as stale | fixture | — | — |
| Inline edit box inside a message | never taken for the composer | fixture | — | — |
| Error banner (incl. network, FR/DE/ES) or a short reply that is itself an error notice | `error` | fixture | fixture | fixture |
| Usage-limit notice with or without a retry time (EN/FR/DE/ES); clock times ignored | `quota_limited` (+ `retryAfterMs`) | fixture | fixture | fixture |
| Sign-in page (banner, profile marker beside a message box, localized button, or sign-in address) | `login_required` | fixture | fixture | fixture |
| CAPTCHA / Cloudflare challenge (widget, localized interstitial title, challenge wording, challenge address) | `captcha` | fixture | fixture | fixture |
| Another conversation, new-chat page, project or shared copy, unreadable address | `wrong_conversation` | fixture | fixture | fixture |
| Another Google account (`/u/N`) on the page or in the binding | `account_mismatch` | — | — | fixture |
| Empty or whitespace-only reply | `awaiting_reply` | fixture | fixture | fixture |
| Reply at the inspection cap (1,000,000 characters, cut by ChatPage) | `unknown` (never read) | fixture | fixture | fixture |
| Coordinator reply bound (400,000) and receipt bound (500,000), exact edges | rejected above the bound | fixture | fixture | — |
| Deep research running, or finished with a receipt | `research_in_progress`, then `complete` | — | fixture | fixture |
| Deep-research plan waiting for approval (also localized button names) | `plan_awaiting_approval`; never approved | — | — | fixture |
| Streaming or deep-research text mentioning limits or errors | not read as a notice | fixture | fixture | fixture |
| Full conversation (banner or short finished reply, EN/FR/DE/ES) | `context_exhausted` | fixture | — | — |

**Context-exhaustion detection (#31).** `detectContextExhaustion` reads the content side's error banner first, then a short (≤ 400 characters), finished reply that is itself the notice. It never reads a streaming reply, deep-research content or a long reply, and skips phrases that are quoted, asked about, hypothetical, reported or negated. A missing message box is reported as an agreeing signal and never proves exhaustion on its own. Usage-limit notices stay a quota signal, and a banner that names a full conversation is labelled `error` (not `rate_limit`) by ChatPage, so the engine does not cool the coordinator down. Evidence is a fixed sentence plus the matched phrase (at most 120 characters), never the surrounding text. The positive corpus (23 paraphrases in four languages) is all detected, as a banner and as a reply. The negative corpus (28 texts: ordinary replies about context, limits or length; quoted, asked-about, hypothetical or negated notices; usage limits; a single over-long message; localized lookalikes) has zero false positives. The phrasings are synthetic paraphrases, not copies of the live site.

**Not live-verified.** None of these behaviours has been observed on chatgpt.com, perplexity.ai or gemini.google.com. In particular:

- The live wording of ChatGPT's full-conversation notice, and whether it appears as a banner, as the reply or with the message box disabled. A new phrasing is missed: the turn then shows as an error or an unreadable reply, and the owner can still start a rollover by hand.
- Whether signed-out ChatGPT and Perplexity pages carry the profile sign-in markers. The adapters treat those markers as signed out even beside a message box, so a marker that also appears on signed-in pages would block that session until the profile is corrected.
- The live markup of Perplexity research progress and Gemini plan, progress and completion, and the localized names of the plan approval button.
- Localized usage-limit, error and challenge wording in French, German and Spanish.
- Account switching behaviour of Gemini (`/u/N`) when the signed-in accounts change.

Adapters must verify account and conversation identity, use semantic locators, distinguish streaming/research/error/quota states, preserve full text, and reconcile ambiguous sends. Respect provider terms and limits; use supported APIs or manual relay when automation is unsupported. Never bypass CAPTCHA, login or quotas. Connected Drive access does not prove write capability.

## Latest-response signals (Milestone 03, #33, #34)

Status: **fixture-certified, live NOT executed.** Selectors and wording are synthetic, approximating the public UIs; none has been observed on the live sites.

ChatPage reports these optional, bounded, untrusted fields on `ChatInspection`, read only from the **latest** assistant response (inside it, inside its exchange wrapper `turn` when that wrapper holds no other response, or after it in the page). Nothing is reported while a newer user message has no reply yet, and nothing is ever read from an earlier reply. Bounds are `CHAT_SIGNAL_BOUNDS` in [`adapters/notices.ts`](../src/research/orchestration/adapters/notices.ts).

| Field | What it is | Bound | Effect |
|---|---|---|---|
| `suggestions` | optional follow-up chips / "Related" questions | 8 items × 200 chars | none: a finished reply stays `complete`; evidence notes "N optional follow-up suggestions (not acted on)". Never clicked (`click_suggestion` is never automatic). |
| `confirmation` | a yes/no or approve/cancel request: buttons in the latest reply, an open dialog with answer buttons, or a final paragraph that explicitly asks for a yes/no decision | text 2,000 chars; ≤ 6 options × 80 chars | state `confirmation_requested`, never `complete`; the loop holds for the owner |
| `interrupted` | "You stopped this response", "Response stopped", "Réponse interrompue"… (selector, or a whole short final line) | 300 chars | state `interrupted` for a new reply; never read as final; the loop holds for the owner |
| `links` | anchors inside the latest reply; `https:` only (no `javascript:`, `data:`, `http:`) | 100 links; text 300 chars; href 2,048 chars | none (evidence for later delivery checks) |
| `sources` | citations or source cards attached to the latest reply (Perplexity) | as `links` | none |
| `conversationTitle`, `modelLabel`, `modeLabel` | sidebar title or heading; model picker; search/research mode | 200 / 80 / 80 chars | none: recorded as evidence only, never blocking (owner decision: drift warns, it does not stop) |

The reply text is taken from the profile's `responseBody` inside the latest response when it matches (no icon ligatures or action-button labels), else from the whole response element as before.

**Text-level confirmation detection** (`findConfirmationRequest`) is conservative: only the reply's final paragraph is read; quoted and code text is ignored; it needs an explicit decision request (an answer format such as "(yes/no)", "Reply yes to confirm", "Please confirm before I…", "Shall I proceed?") or a final question proposing an operation on a deliverable ("Would you like me to create the Google Doc … in the folder …?"), in EN/FR/DE/ES. Optional offers ("Let me know if you'd like more detail", "If you would like me to continue…", "Would you also like a spreadsheet version?") and questions inside a research report never count. Fixtures: [`tests/unit/orchestration-latest-signals.test.ts`](../tests/unit/orchestration-latest-signals.test.ts), [`tests/unit/loop-chat-page-signals.test.ts`](../tests/unit/loop-chat-page-signals.test.ts), [`tests/unit/orchestration-adapter-signals.test.ts`](../tests/unit/orchestration-adapter-signals.test.ts).

**Owner hold.** In the research loop a new, quiet reply showing a confirmation or a stopped reply is never marked replied. `replyHold` (in [`sessionAttention.ts`](../src/research/loop/sessionAttention.ts)) is the single decision; today it always holds. The turn is blocked (`blockKind: other`), the project goes to `awaiting_user` with the attention kind `provider_confirmation` or `interrupted`, nothing is typed or answered, and resume checks the page again first: the hold stays while the page still shows the request. An optional pool researcher is set aside instead (#120). The opt-in per-project exact-match policy for Perplexity confirmations is a later change on top of this seam; the default stays "ask the owner". Fixture: [`tests/integration/research-loop-provider-confirmation.test.ts`](../tests/integration/research-loop-provider-confirmation.test.ts).

**Not live-verified:** the selectors of every new field on all three sites, the live wording of confirmation requests and stop notices, whether Perplexity renders confirmations as buttons, a dialog or plain text, and where its sources sit relative to the answer.

## Perplexity researcher sessions and confirmations (Milestone 03, #33)

Status: **fixture-certified, live NOT executed.** Selectors and wording are synthetic, approximating the public UI. Owner checklist: [Perplexity live certification](PERPLEXITY-LIVE-CERTIFICATION.md).

- **Page:** the composer is also found by its accessible name ("Ask a follow-up", "Ask anything"; textarea or contenteditable); sources are read from the latest exchange (above or beside the answer), `https` only; mode (Search / Research / Labs) and model labels are evidence only: drift warns and never stops (provider-neutral label-drift module, Gemini PR #210), and the picker is never touched; related questions are never pressed.
- **Confirmation requests** (`adapters/providerOperation.ts`): the request text is parsed into an operation: `create_doc`, `create_sheet`, `create_file` or `unknown`; filename; folder (name or path, Drive link or labelled ID); labelled research/assignment IDs; number of deliverables; and any destructive or outward-facing wording (delete, overwrite, share, publish, move, rename, send, payment or upgrade, permissions). EN/FR/DE/ES.
- **Policy** (`loop/confirmationPolicy.ts`, owner decision 2026-12-19): default **ask**, every confirmation pauses for the owner with the parsed operation and its checks. Per-project local opt-in **`auto_exact`** (off by default) answers once only when every check passes: Perplexity session with an assignment; one Google Doc or Sheet of the assignment's deliverable type; filename equal to the expected file (case and spacing aside; no "contains"); folder ID equal to the authorized folder, or folder name equal to the name the owner set; one of the assignment's research/wave/assignment IDs named and no other labelled ID; nothing unauthorized; exactly one affirmative button; no earlier confirmation for the assignment. A field the assignment does not define (for example an assignment without expected file or folder) never matches. A request that reaches the length the page reader keeps (2,000 characters) always waits, because it may say more after the cut.
- **Once only:** the dispatch ledger (`ChatTurn.confirmations`, `loop/dispatch.ts`) is written before the button is pressed; any entry on any turn of the assignment blocks further automatic answers, so a repeated confirmation is held ("Repeated confirmation").
- **Press:** `chatConfirm` (`ChatPage.confirm`) presses, by element, the single affirmative button inside the confirmation container the latest inspection detected, only if the page still shows the exact text that was checked; a plain-text request is never answered (nothing is typed). `answered`, `unclear` and `refused` are recorded; anything but `answered` holds.

**Not live-verified:** how Perplexity renders confirmations (card, dialog or text), its wording, the sources and mode markup, and whether the composer's accessible name matches.

## Gemini researcher session (Milestone 03, #34)

Status: **fixture-certified, live NOT executed.** Selectors are synthetic, approximating the public UI ([`profiles.ts`](../src/browser/content-side/chat/profiles.ts), fixtures in [`tests/fixtures/geminiUi.ts`](../tests/fixtures/geminiUi.ts)). Owner checklist: [Gemini live certification](GEMINI-LIVE-CERTIFICATION.md).

- **Composer:** `rich-textarea [contenteditable][role="textbox"]` first, then the label "Enter a prompt here" or "Ask Gemini" (aria-label or placeholder), then the old Quill classes. **Send/Stop** by aria-label ("Send message", "Stop response"); a Stop shown in the Send slot (`.send-button.stop`) is never taken for Send.
- **Reply text** from `message-content` inside the latest `model-response` only: never the toolbar (icon ligatures), "Show drafts", the drafts or the "Show thinking" panel. A code block's header ("JSON", copy icon) stays in the text; receipt extraction still finds the JSON after it.
- **Exchange wrapper** `.conversation-container`; **suggestion chips** of the latest reply are reported and never clicked; "You stopped this response" → `interrupted` (held for the owner); an error toast (`role="alert"` with error wording) → `error`, a benign toast → nothing; a Google sign-in link → `login_required`.
- **Labels (evidence only):** conversation title (display only, never put in evidence), model pill (label text without the arrow ligature), selected toolbox tool ("Deep Research", "Canvas") as the mode. The loop records the model and mode labels on each replied turn (`ChatTurn.pageLabels`). When a label differs from the one first seen in that session (`LoopProject.labelBaselines`, see [`labelDrift.ts`](../src/research/loop/labelDrift.ts)), it emits one warning per distinct label and keeps going. The Gemini adapter compares against configured labels (`GeminiExpectation.model`/`mode`) when a caller supplies them. The extension never opens or changes the picker. A per-researcher configuration field for the expected labels is not added yet (shared registry schema).
- **Hazards:**
  - Gemini may create a Drive file outside the assignment's folder. The independent delivery check reports it (`deliveryReceipt.ts`), and the extension cannot move it (read-only Drive access).
  - Gemini extensions ("@Google Drive") are the researcher's own business and are never operated by the extension.
- **Not live-verified:**
  - every selector above;
  - whether chips, the stop notice and toasts render as in the fixtures;
  - the model pill's inner structure;
  - how the selected tool is marked.

## Persistent Gemini and Perplexity sessions

The browser checks the assigned conversation before typing, clicking Send, or answering an eligible Perplexity confirmation. The content script rechecks the address because a tab can navigate after the worker's last inspection. The provider's selected conversation link, when available, must agree with the address. Resolve duplicate tabs or associate the intended tab before dispatch. Gemini's account slot is part of the conversation binding. The slot cannot identify the person signed in to it, and Perplexity's thread URL carries no stable account identifier. Verify the signed-in account in the provider UI during initial setup and after reauthentication.

A supported composer must resolve to one eligible editor with a matching Send control. The extension samples the draft again after the editor renders and checks the full text immediately before Send. If the editor has a different draft, review it in the tab before resuming. After Send the extension waits for one new matching user message. The dispatch record survives a restart. If the browser loses the outcome or the transcript changes, the extension checks the conversation and waits for an owner decision when it cannot establish what happened.

An acknowledged prompt, a streaming reply, background research, a plan awaiting approval, a completed reply, a provider failure, and an uncertain Send have distinct evidence. Only a quiet, current reply tied to the assigned prompt can reach delivery checks. A research-plan approval always requires the owner. In a linked pool, a researcher requiring verification, sign-in or a decision waits while other eligible sessions work. The chosen dispatch order and required Drive verification still govern the wave barrier. Cooldowns use the existing conversation and account budgets. The extension never switches accounts.

| Diagnostic | What to check |
|---|---|
| `PROVIDER_TAB_AMBIGUOUS` | Close duplicate tabs or associate the intended tab in the control centre. |
| `PROVIDER_THREAD_CHANGED`, `PROVIDER_THREAD_CONFLICT` | Reopen the assigned conversation and verify the selected thread and account. If Send may have happened, inspect its transcript first. |
| `PROVIDER_COMPOSER_UNVERIFIED`, `PROVIDER_EDIT_IN_FLIGHT` | Let the editor load, close other editors or dialogs, and check the draft. |
| `PROVIDER_SEND_IN_FLIGHT`, `PROVIDER_SEND_INTERRUPTED`, `PROVIDER_REPLY_UNBOUND` | Check the newest user message and reply before reconciling or retrying. |
| `PROVIDER_PLAN_APPROVAL` | Review and approve the research plan directly on the provider page, then resume monitoring. |
| `PROVIDER_LIMIT`, `PROVIDER_REPLY_ERROR` | Follow the provider's limit or recovery instructions and check the existing conversation. |

The synthetic checks cover the provider adapters, mixed history, a hidden challenge marker versus a visible challenge, DOM replacement, background progress, worker restart and several concurrent sessions per provider. The signed-in layouts, real browser redirects, provider quotas and live publication still require the owner-supervised [Gemini](GEMINI-LIVE-CERTIFICATION.md) and [Perplexity](PERPLEXITY-LIVE-CERTIFICATION.md) checks.

For joint provider, Google Connect and Drive verification, follow the [owner-assisted eight-researcher acceptance procedure](REAL-SERVICE-CERTIFICATION.md#owner-assisted-eight-researcher-acceptance). Use `PROVIDER_SEND_UNVERIFIED` or `PROVIDER_SEND_DISABLED` to identify a composer that could not safely send. `PROVIDER_SEND_TIMEOUT` or `PROVIDER_SEND_UNCONFIRMED` needs a check of the existing conversation before another attempt. The Google Connect diagnostics distinguish window creation (`oauth_window_create`), page load (`oauth_window`), native client configuration (`oauth_chrome_client`), Web redirect mismatch (`oauth_redirect`), consent and policy. Report only fixed diagnostic codes and outcomes.

## Job sources

Status: **registry only (#341). No adapter exists, no job site is contacted, and no automated job action is enabled.** The data is in [`src/integrations/jobs/registry.ts`](../src/integrations/jobs/registry.ts); [`decide.ts`](../src/integrations/jobs/decide.ts) answers whether an action may run.

**Evidence.** On 2026-12-23 a search located the addresses below, but the pages could not be opened from the development environment. **None has been read.** For all 20 pairs these are therefore *unresolved*: permitted discovery, import, form-draft and submission modes, authentication, limits and handoff to an employer's own application system. The review date is empty and the reviewer is *pending owner review*. Site addresses and locales come from the same search or general knowledge; the owner confirms them in the review.

| Market | Source | Registered sites (locales) | Official pages located, not read | Discover, import, draft, submit |
|---|---|---|---|---|
| Europe | Indeed | `de.indeed.com` (de-DE)<br>`fr.indeed.com` (fr-FR)<br>`ie.indeed.com` (en-IE) | [terms](https://www.indeed.com/legal) · [developer](https://docs.indeed.com/legal-terms/developer-agreement) · [developer](https://docs.indeed.com/legal-terms/indeed-apply) | manual-only |
| Europe | LinkedIn Jobs | `www.linkedin.com` (en, de-DE, fr-FR) | [terms](https://www.linkedin.com/legal/user-agreement) | blocked |
| Europe | StepStone | `www.stepstone.de` (de-DE) | [terms](https://www.stepstone.de/Ueber-StepStone/legal-notes/general-terms-use/) | manual-only |
| Europe | EURES | `europa.eu/eures/` (en) | [terms](https://eures.ec.europa.eu/data-protection-statements/data-protection-statement-and-specific-terms-and-conditions-use-eures-portal-services_en) | manual-only |
| Europe | Welcome to the Jungle | `www.welcometothejungle.com` (en, fr-FR) | [terms](https://www.welcometothejungle.com/en/pages/terms) · [developer](https://developers.welcomekit.co/) | manual-only |
| Canada | Indeed | `ca.indeed.com` (en-CA)<br>`emplois.ca.indeed.com` (fr-CA) | [terms](https://www.indeed.com/legal) · [developer](https://docs.indeed.com/legal-terms/developer-agreement) · [developer](https://docs.indeed.com/legal-terms/indeed-apply) | manual-only |
| Canada | LinkedIn Jobs | `www.linkedin.com` (en-CA, fr-CA) | [terms](https://www.linkedin.com/legal/user-agreement) | blocked |
| Canada | Job Bank | `www.jobbank.gc.ca` (en-CA)<br>`www.guichetemplois.gc.ca` (fr-CA) | [terms](https://www.jobbank.gc.ca/reg/indregistertermsofuse) · [terms](https://www.guichetemplois.gc.ca/conditionsutilisationchercheur) | manual-only |
| Canada | Jobillico | `www.jobillico.com` (en-CA, fr-CA) | [terms](https://www.jobillico.com/terms-condition) | manual-only |
| Canada | Eluta | `www.eluta.ca` (en-CA) | none found | manual-only |
| Switzerland | jobs.ch | `www.jobs.ch` (de-CH, fr-CH, en-CH) | [terms](https://www.jobs.ch/en/terms/) | manual-only |
| Switzerland | jobup.ch | `www.jobup.ch` (fr-CH, en-CH) | [terms](https://jobup.ch/en/terms/) | manual-only |
| Switzerland | JobScout24 | `www.jobscout24.ch` (de-CH, fr-CH, en-CH) | [terms](https://www.jobscout24.ch/en/legal-notes/) | manual-only |
| Switzerland | Job-Room | `www.job-room.ch` (de-CH, fr-CH, it-CH, en-CH) | [terms](https://www.arbeit.swiss/en/legal-information) | manual-only |
| Switzerland | Indeed | `ch.indeed.com` (de-CH, en-CH) | [terms](https://www.indeed.com/legal) · [developer](https://docs.indeed.com/legal-terms/developer-agreement) · [developer](https://docs.indeed.com/legal-terms/indeed-apply) | manual-only |
| UAE | Bayt | `www.bayt.com` (en-AE, ar-AE) | [terms](https://www.bayt.com/en/pages/terms/) | manual-only |
| UAE | Naukrigulf | `www.naukrigulf.com` (en-AE) | [terms](https://www.naukrigulf.com/ni/nilinks/nkr_links.php?open=tos) | manual-only |
| UAE | GulfTalent | `www.gulftalent.com` (en-AE) | [terms](https://www.gulftalent.com/terms) | manual-only |
| UAE | LinkedIn Jobs | `www.linkedin.com` (en-AE) | [terms](https://www.linkedin.com/legal/user-agreement) | blocked |
| UAE | Indeed | `ae.indeed.com` (en-AE) | [terms](https://www.indeed.com/legal) · [developer](https://docs.indeed.com/legal-terms/developer-agreement) · [developer](https://docs.indeed.com/legal-terms/indeed-apply) | manual-only |

**What always works.** For every pair the owner can paste a vacancy or choose a CSV file. Both are pure parsing ([`vacancy.ts`](../src/integrations/jobs/vacancy.ts)): no network, no storage. The text is marked untrusted, invisible characters are removed, and links are never opened. Limits: 50,000 characters per vacancy; 1,000,000 characters, 500 vacancies and 52 columns per file. Oversized or invalid input is refused, not cut. The Data tab's *Job sources* card shows the state of each action, the step to do by hand, and a check of a pasted text or file. It saves nothing.

**What an automated action needs.** An entry in `JOB_SOURCE_GRANTS` (empty today) for that exact market, source, locale, origin and action. A grant for a listing feed never covers a form or a submission. `decideJobAction` refuses with a reason and the manual step when:

- the pair is not registered, or the address is not exactly a registered origin (lookalikes, subdomains, other ports, `http:` and embedded credentials included);
- the page left the source. An employer's own application site is another site, which a grant for the source does not cover;
- the employer reached differs from the one in the vacancy or, for a form or submission, either name is missing;
- the owner or legal review is missing, more than 180 days old, or revoked. A page read by an agent is not a review.

An allowed answer is necessary, not sufficient: the domain policy, manual-only sites and approvals still apply.

**LinkedIn** is refused before any grant is read. The [selected CRM exception](CRM.md#selected-profile-review-76-draft) reads one contact profile and does not extend to jobs.

**To enable an action**, the owner reads the source's current terms, records the page with its reading date, completes the pair's review fields and adds a grant for that one action, in a reviewed PR.

## Certification record
For each capability record provider, interface/version/date, commit, fixture or authorized live test, expected/observed result, limitations and evidence. Use synthetic data and dedicated test folders; no paid live research without approval. A changed interface invalidates affected certification until retested. See #5, #32–#34, #41–#42.

The opt-in smoke matrix harness, typed provider/Google error classification, OAuth scope verification and the sanitized evidence format are described in [real-service certification](REAL-SERVICE-CERTIFICATION.md#opt-in-smoke-matrix-harness-5). They are tested with synthetic replies only; no provider above is certified by them until the owner records live evidence.


Perplexity submitted-query layout (observed browser markup, synthetic regression):
query bubbles with Edit query / Copy query controls are recognized alongside
legacy user-message selectors. Confirmation reads the body, excluding the
timestamp and Read more control, and wakes when the posted message renders.
A changed, ambiguous or incomplete body still cannot confirm a Send; never
resend an uncertain submission automatically. Full live certification remains
outstanding.
