# Milestone 7 report: continuous ChatGPT-coordinated research loop

Status: **implemented and tested against mocks** (phases 7.1–7.8).

* Branch: `claude/busy-volta-w8mm71`.
* Design, safeguards and phase table: [RESEARCH-LOOP.md](RESEARCH-LOOP.md).

## 1. What a user can do now

1. **Open side panel → Loop → New loop.** Enter:
   * a project name and the URL of an existing ChatGPT conversation (the coordinator);
   * optionally, the Perplexity and Gemini conversation URLs and the Drive folder.
2. **Allow site access, then Connect Google Drive** (read-only metadata by
   default).
3. **Initialize the project.** One setup message goes to ChatGPT, which
   returns the project configuration. Any URLs or folder it proposes are
   shown for your confirmation.
4. **Start the research loop.** The loop runs round after round:
   * `Next` goes to ChatGPT, and its assignments go into the two fixed agent conversations;
   * both agents are monitored, and each document is verified in Drive;
   * `Next` is sent again, until ChatGPT declares the research complete.
5. **Control and inspect it** on the dashboard:
   * Pause, Resume, Stop;
   * Retry an agent, Ask an agent to publish;
   * Verify Drive, Request Next manually;
   * open each conversation or the Drive folder;
   * follow the per-agent status, the Drive summary, the history and the timeline.

## 2. Key decisions

* **Reversal of Milestone 6's choice, made explicit.** Milestone 6 used APIs
  and did not automate chat websites. This milestone has to type into the
  sites, because the brief requires the existing persistent conversations.
  It does so only:
  * in your own tabs, started by you, one message at a time;
  * stopping at any login wall, CAPTCHA or rate limit.

  The terms-of-service risk is documented for the user.
* **Reuse.** No parallel stack was added:
  * the browser transport is built from the existing TabManager,
    NavigationController, ContentBridge and domain policy;
  * Drive access extends the existing `DriveClient` and `GoogleAuth`;
  * storage extends the IndexedDB schema (v4);
  * routes go through the existing router and event hub;
  * actions are written to the existing audit log, which records the
    character count only, never the text.
* **Write-ahead turns with markers.** This is the basis of "never send a
  duplicate after an uncertain failure" (details in RESEARCH-LOOP.md).
* **Verification is independent of what agents say.** A report only points
  to a candidate. The Drive API decides. User attestation exists as a fallback
  and is labelled as such.

## 3. Verification

| Suite | Tests |
| --- | --- |
| `tests/unit/loop-protocol.test.ts` | 20: URL identity, setup and config, delegation JSON and text fallback, validation, completion, agent prompt and report |
| `tests/unit/loop-chat-page.test.ts` | 11: the three platform fixtures, inspect, insert and submit, refusals, login, CAPTCHA and rate-limit detection, 250k-character reply |
| `tests/integration/research-loop.test.ts` | 23: full loop, barrier, scenarios A–I, restart recovery, attestation, config locking |
| `tests/e2e/research-loop.spec.ts` | 2: the real extension against local mock chat pages and Drive. One is the acceptance demo (setup, confirmation, 2 rounds, completion, only 3 conversations, barrier timing). The other is a claim-only agent holding the loop (G). |

The whole unit and integration suite passes (30 files, 374 tests), and so does
the full Playwright suite (25 tests, including the earlier milestones). TypeScript
is clean and the production build succeeds.

A mutation check on the barrier condition (removed on purpose) made 17 of the
23 loop integration tests fail.

The end-to-end run found a real defect, which is now fixed and has a
regression test. After the user accepted the coordinator's configuration, the
next step was not scheduled, so the loop waited for the one-minute alarm.

## 4. Outstanding issues and limitations

* **Not run against the live sites.** The ChatGPT, Perplexity and Gemini
  selectors match their markup as understood at the time of writing, but they
  were exercised only on fixtures and mocks, as the brief requires ("do not
  submit real prompts during automated tests"). A manual trial on test
  conversations is needed before real use. Expect to adjust
  `src/browser/content-side/chat/profiles.ts`.
* **Terms of service.** Automating consumer chat apps may be restricted by
  the providers' terms. The user must decide.
* **Agents' Drive integrations.** Whether Perplexity and Gemini can publish
  to a given Drive folder depends on the user's accounts. The loop verifies;
  it cannot publish for them.
* **Chrome must stay open.** The loop resumes after the service worker sleeps,
  but not while Chrome is closed.
* **Phase granularity.** Phases 7.1–7.6 were developed and committed
  together rather than one commit per phase. Each phase has its own tests.

## 5. Recommended next steps

1. Run a supervised trial on throwaway conversations on each site and adjust
   the profiles.
2. Add an optional "approve each dispatch" mode, like Milestone 6's round
   approval, for the first rounds of a new project.
3. Export of the loop history, as Milestone 6's research log does.
