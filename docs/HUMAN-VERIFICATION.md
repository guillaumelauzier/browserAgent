# Human verification (CAPTCHA) handling

Status: Implemented (synthetic challenge pages); not live-certified. Issue #157.

When a page shows a human-verification check, BrowserAgent stops acting on that page and hands the check to you. It **never** solves, scripts, clicks or bypasses a challenge. It uses no solver service, and it never changes the user agent or browser fingerprint.

## What is detected

The detector ([challenge.ts](../src/browser/dom/challenge.ts)) is deterministic and read-only. It looks at selectors, iframe addresses, the document title, short-page headings and the page address. It reports the kind, the names of the rules that matched (never page text), and whether the challenge is *blocking*.

| Kind | Examples of evidence |
|---|---|
| reCAPTCHA | v2 anchor or image-challenge frame, Enterprise frame, a visible `.g-recaptcha` widget |
| hCaptcha | hCaptcha frame, a visible `.h-captcha` widget |
| Cloudflare Turnstile | `challenges.cloudflare.com` frame, a visible `.cf-turnstile` widget |
| Cloudflare check | "Just a moment…" or "Attention required" title, `#challenge-stage` or `#challenge-form`, `__cf_chl_` address |
| Other interstitials | titles such as "Verify you are human", a "verify you are human" heading on a short page, `/sorry/index` or `/captcha` addresses |

Some markers are **not blocking** and never pause anything:
- a reCAPTCHA v3 badge;
- an invisible or hidden widget;
- a challenge-platform script on an ordinary page.

Body text alone never counts. An article about CAPTCHAs, or a chat reply quoting "verify you are human", is not a challenge.

The research-loop chat pages use the same detector, in addition to their own selectors.

## What happens in an agent task

1. **Detection.** Every page snapshot carries the detector's result. The task checks before each decision, before a direct page read, after each page load and after a failed action.
2. **Pause.** The task waits with status **Needs you** and the panel shows **Human verification required**. Its plan, completed steps and variables are kept. No model call is made and nothing is sent to the page.
3. **Alerts.** These follow **Settings → Human verification**:
   - The tab and its window come to the front (on by default).
   - The toolbar shows **!**.
   - An optional system notification can be shown. It is off by default. It uses the `notifications` permission the extension already holds for research-loop owner alerts. It names the site's host only.
   - The notification can also play the system sound (off by default).
4. **Completion.** The tab is checked again, read-only, when it finishes loading and once a minute (alarm). Once the challenge is gone, the task continues from its saved step and reads the page again first. If **Continue by itself** is off, it waits for you to press **I completed it — continue**. That button re-checks the page: while the challenge still shows, the task keeps waiting.
5. **Repeat prevention.** If the same site asks again within 10 minutes of a completed check, the task never continues by itself: you press Continue. Nothing is ever retried against a challenge page.
6. **Restarts.** The waiting state is stored with the task, so it survives worker and browser restarts. The checks start again when the worker starts.
7. **Stop.** **Stop task** ends the wait. Each verification is recorded on the task (origin, kind, outcome) without page content.

Nothing inside a challenge widget can be targeted:
- the element locator refuses it (`POLICY_BLOCKED`);
- challenge frames are never read or acted in (`framePolicy`, `classifyAction`).

Delegated helpers never ask the owner. A helper that meets a challenge ends, and its coordinator meets the challenge on its own tab.

## Research loops

A session on a challenge is held by the existing attention hold (#66). The dashboard says it *needs human verification (CAPTCHA)*, and other research projects keep running.

During an active wave in a linked pool, a Gemini or Perplexity session that needs the owner can wait while other eligible sessions continue. Only resolved human-verification holds can resume automatically under the existing preference. Sign-in, account or conversation changes, and provider approval prompts require an explicit owner recheck. Required research still has to clear the independent delivery gate before the next wave.

Within one loop, a check on a researcher during research holds **only that session**. Nothing is read from or typed into its page by the loop's steps, and the other researchers finish their work. The next wave waits: once only held sessions are left, the loop changes to *needs you*. In exact mode with sequential dispatch, a prompt that is not sent yet keeps its place, so later prompts wait behind it.

These still pause the whole loop:
- a check on the coordinator;
- a check found by the session check before the wave starts;
- any other problem (sign-in, account, another page, a confirmation).

With tab focus enabled, the extension brings the affected session's bound tab and window forward for CAPTCHA or sign-in. It checks the tab's current address again before focusing and recognizes only trusted verification redirects. Complete the check yourself.

**Completion.** The bound tab is read again, read-only, when it finishes loading and once a minute. Looking never opens, navigates or focuses a tab. When the conversation is back without a check, the loop continues through the same path as **Resume**: each held page is checked again, and a prompt that was already sent is not sent twice. The hold is stored with the project, so this also works after a restart.

The loop waits for you to press **Resume** when:
- **Continue by itself** is off;
- the same session asks again within 10 minutes of a completed check;
- a session has another problem (sign-in, another account or page, a provider confirmation, a stopped reply);
- another message needs you (for example an uncertain send), or a later problem replaced the reason;
- you paused the loop, or its bound tab was closed.

## Settings

| Setting | Default | Effect |
|---|---|---|
| Bring the tab to the front | on | `tabs.update(active)` and `windows.update(focused)`; no permission needed |
| Continue by itself once the check is gone | on | Off: the task waits for Continue, and a research loop for Resume |
| System notification | off | Uses the existing `notifications` permission; title "Human verification required", host only |
| Sound | off | The system notification is not silent |

## Tests and evidence

- Unit tests:
  - [challenge-detector.test.ts](../tests/unit/challenge-detector.test.ts): each kind, the look-alikes, the locator and frame refusals;
  - [verification-service.test.ts](../tests/unit/verification-service.test.ts): focus, notification, alarm;
  - [approval-and-settings.test.ts](../tests/unit/approval-and-settings.test.ts): defaults.
- Integration tests in [human-verification.test.ts](../tests/integration/human-verification.test.ts):
  - pause before any decision;
  - nothing sent;
  - resume from the checkpoint;
  - Continue checked;
  - auto-resume off;
  - repeat prevention;
  - stop;
  - page reads;
  - worker restart.
- Research loops:
  - [research-challenge-resume.test.ts](../tests/integration/research-challenge-resume.test.ts): continues once, nothing sent twice, and every case that must wait for the owner;
  - [research-session-hold.test.ts](../tests/integration/research-session-hold.test.ts): only the affected session waits, in two-agent loops, pools and exact mode;
  - [research-human-verification.test.ts](../tests/integration/research-human-verification.test.ts): the hold, focus and other projects;
  - [research-loop.spec.ts](../tests/e2e/research-loop.spec.ts): the real extension holds and then continues by itself on mock chat pages.
- End-to-end test in [human-verification.spec.ts](../tests/e2e/human-verification.spec.ts), with the synthetic page [challenge.html](../tests/e2e/fixtures/challenge.html):
  - the real extension pauses with "Human verification required";
  - the tab is focused;
  - 0 actions are taken and the widget is never clicked;
  - the test plays the owner, and the task then continues by itself and completes.

All results come from synthetic pages with no real challenge script. No live third-party challenge was exercised, so this is not live certification. Threat model: [T10](THREAT-MODEL.md#t10-human-verification-challenges-157).

## Known limitations

- Detection covers known widgets and interstitial markers only. An unknown challenge relies on the model's prompt rule (ask the user) and on the approval gate.
- Research loops use the existing loop dashboard, badge and owner alerts; the system-notification and sound settings above apply to agent tasks. Provider challenge detection, tab focus across real windows and live sign-in recovery still require owner testing.
- The once-a-minute alarm is Chrome's minimum for the supported versions. A check that passes without a page load is noticed within a minute, or at once with Continue.
