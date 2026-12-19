# Milestone 6 report: multi-model research orchestration

Status: **complete** (phases 6.1–6.8). Branch `claude/gracious-ride-2htbhc`,
commits `2378198` (design and 6.1) to `d9b27c3` (6.8). The design and every
phase are documented in detail in [RESEARCH.md](RESEARCH.md); this report
summarises what was built, how it was verified, and what is still open.

## 1. What a user can do now

1. **Register research sessions** (Settings → Research sessions). Each is a
   coordinator or a researcher on ChatGPT, Gemini, Perplexity, Grok, DeepSeek
   or a custom OpenAI-compatible endpoint. Each uses one of two transports:
   * **Official API:** base URL, model and key, plus consent for that exact
     API origin.
   * **Manual relay:** the configured conversation URL, where you paste
     prompts and answers yourself.
2. **Create a research project** (Research → New project):
   * the question, a coordinator and researchers, up to N rounds, and a
     budget (default 60 API requests, optional token cap);
   * whether each round needs your approval (the default);
   * before starting, the form lists every host the question will be sent to.
3. **Run rounds.** The coordinator proposes requests as structured JSON.
   * You approve, skip or reword them.
   * They go to the researchers, the answers are collected, and they are
     handed back to the coordinator as labelled untrusted data.
   * This repeats until the coordinator writes the final report or the
     rounds run out.
   * Manual sessions wait for you: Copy prompt → paste into the chat → Paste
     answer.
4. **Control it.** Pause/resume, stop, raise the budget mid-project, retry an
   unusable coordinator reply, resend an answer with an unknown result (with
   a duplicate warning), skip, or stop waiting.
5. **Read the report.** It contains:
   * the coordinator's summary;
   * a numbered source list (platform citations and links in answers, with
     who gave each);
   * the full research log, with all model text quoted and nothing shortened.

   It is shown formatted or as plain text, and can be copied or downloaded
   as `.md`. A research log can be downloaded for any project, finished or
   not.
6. **Publish to Google Drive.** A confirmation names the account, file,
   folder, format and size. The upload is single, verified and audited.

## 2. Key decisions

| Decision | Alternatives | Why |
|---|---|---|
| **API-first; chat websites are not automated** (you chose this) | Driving the chat sites with DOM automation; manual relay only | Several platforms' terms restrict automated use. APIs give a real completion signal, and retries are under our control. Manual relay stays as a per-session fallback, and the configured conversation URL is always the one used. |
| **Coordinator turns are assignments** | A separate coordinator code path | One set of rules for timeouts, unknown results and no blind resend covers both roles. |
| **Write-ahead `sending` inside the rate-limit slot; recovery turns it into `uncertain`** | Mark sent after the reply | A restart or crash can't hide a prompt that may have been delivered, and nothing is resent without your confirmation. |
| **Strict delegation schema; one automatic correction, then you decide** | Free-text coordinator instructions | The coordinator can only propose prompts to known researchers, within limits. Other content is ignored and listed as a warning, never executed. |
| **Model text quoted in the report; own Markdown renderer** | Render answers as-is; a Markdown library | A model can't add fake sections or HTML. No new dependency. |
| **Drive `drive.file` scope, extension-created folder, no Picker** | Full Drive scope; Google Picker | Least privilege. The Picker needs remote script, which the content security policy forbids. |

No new runtime or build dependencies were added in M6, and the manifest's
permissions are unchanged. Google access still uses the optional `identity`
permission, requested when you click.

## 3. How the brief's constraints are met

* **Always use the configured conversation URL:** manual relay and "Open
  conversation" use only the stored, validated https URL on the platform's
  own host.
* **Never blindly resubmit an uncertain prompt:**
  * timeouts, network errors, 502/504 and unreadable replies are `uncertain`
    and never retried;
  * resending needs an explicit duplicate confirmation;
  * the same rule applies to Drive uploads, which are checked by key instead
    of re-uploaded.
* **Never truncate; partial ≠ complete:**
  * `length`, filtered and unknown finishes are stored as `incomplete` and
    never handed back as complete;
  * oversize input is refused, not cut.
* **Coordinator messages are untrusted:** only the schema fields are read,
  and nothing in them is executed. Researcher answers are wrapped in escaped
  `<untrusted_research_response>` blocks.
* **No bypassing:** CAPTCHAs, authentication, quotas and rate limits stop the
  assignment as `needs_user` or `failed`. Only 429/503 are retried (at most
  twice, honouring Retry-After up to 30 s).
* **Consent and credentials:**
  * consent is given per API origin, and changing the origin clears it;
  * API keys are kept apart from session data, never sent to the UI and
    never logged;
  * Google tokens live in session storage only;
  * no cookies or passwords are read.
* **Publication is never silent:** every upload is confirmed, audited and
  shown with its result. There is no automatic fallback publishing.
* **Tests use no real accounts:** everything runs against the local mock
  server (`tests/e2e/server.mjs`).

## 4. Verification

| Check | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| Vitest (unit and integration, whole project) | 27 files, **320 tests pass** |
| Playwright (real extension, mock model and Google servers) | **23 tests pass** |
| `npm run build` | succeeds; the production bundle contains no e2e token, mock URL or mock topic |

M6 tests by file:

* `research-sessions` 14, `research-delegation` 13, `research-adapters` 20,
  `research-usage` 3, `research-report` 8 (unit);
* `research-store` 7, `research-dispatch` 14, `research-orchestrator` 17,
  `research-publish` 14 (integration);
* `research.spec` 4 and `research-page.spec` 1 (end-to-end). The second
  drives the whole page: create, approve an edited round, relay a manual
  answer, read the report, publish to Drive, and a lost upload reply
  followed by a check.

Size: about 4,300 lines of M6 source in `src/research`, the Drive client,
the research UI and routes. The milestone changed 58 files, mostly tests and
docs.

## 5. Outstanding issues and limitations

**Not yet tried with real services.** All verification uses mocks. Before
relying on it:

* one real API session per platform you plan to use;
* one Drive publish with your own Google Cloud OAuth client (Drive API
  enabled, `drive.file` on the consent screen).

Platform details (citation fields, error bodies, model names) may differ
from the mock.

Other known limits:

1. **Context growth.** Each coordinator turn replays the earlier exchanges in
   full, because nothing is shortened. Many rounds with long answers can
   exceed a model's context window. The request then fails visibly, with no
   automatic summarising. (Since #23, context is also preserved when a
   session moves between API and manual relay or to a new conversation URL:
   the missing exchanges are carried in full, never shortened.)
   (Since #6, an optional per-session context budget refuses an over-long
   request before sending, and a provider's "context too long" refusal is
   recorded as an explicit overflow; see RESEARCH.md §16.)
2. **No streaming.** Requests wait for the full answer, with a 120 s
   timeout. The session store accepts 5–600 s; since #6 the Settings form
   has a field for it, and a project can also set a round deadline. A slow
   model can hit the timeout, and the result is then `uncertain`.
3. **Service-worker lifetime.** MV3 may stop the worker during long waits.
   Recovery marks those requests `uncertain` (no silent loss and no
   resend), but you will have to resolve them. (Since #6, a project's round
   deadline is armed as a `chrome.alarms` alarm too, so it fires after the
   worker stopped; paused time is not counted, and the deadline can be
   changed or cleared on an existing project; see RESEARCH.md §16.)
4. **Sources are listed, not checked.** The report says so; links are never
   fetched.
5. **Citations** come only from platforms that return them (for example
   Perplexity). The others answer from model knowledge.
6. **API keys are not encrypted at rest** (`chrome.storage.local`). An
   extension cannot hide a key from a local attacker, so this is documented
   rather than disguised.
7. **Drive:**
   * a 5 MB upload limit (larger reports are refused, and the download still
     works);
   * fixed destinations (My Drive or the extension's folder);
   * Chromium can resend a request by itself when a connection closes before
     any reply byte. The upload key makes such a duplicate findable, but it
     can't be prevented from the extension.
8. **UI gaps:** no project search or archive. The saved report is built when
   the coordinator finishes; the research log download covers the other
   cases.

## 6. Recommended next steps

1. **Smoke test with real accounts (manual, about 30 minutes).**
   * One API researcher plus a manual coordinator, two rounds, then publish
     to Drive.
   * Watch for differences in error messages and citations.
   * Small fixes from this would go in the platform catalogue
     (`src/research/platforms.ts`) and `ApiAdapter`.
2. **Then the remaining roadmap:**
   * **M4 Visual intelligence:** screenshots with consent, and visual
     targeting when the DOM isn't enough.
   * **M5 Advanced workflows:** multi-step orchestration across tabs.

   M5 would also be the natural home for scheduled or longer-running
   research.
3. **Optional M6 follow-ups, if the smoke test shows a need:**
   * coordinator context summarising, only with visible notice and never by
     silent truncation;
   * resumable Drive uploads above 5 MB;
   * project archive and search.
