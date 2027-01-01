# Gemini researcher session: live certification checklist (#34)

Status: NOT CERTIFIED. Fixture certification: **FIXTURE-CERTIFIED**. Live certification: **NOT EXECUTED**. Nothing in this document has been observed on gemini.google.com. The Gemini selectors in [`profiles.ts`](../src/browser/content-side/chat/profiles.ts) and the pages in [`tests/fixtures/geminiUi.ts`](../tests/fixtures/geminiUi.ts) are synthetic, approximating the public UI; they are not copied from a live page.

This checklist is for the owner. Run it on your own computer, signed in to your own Google account. Only you can run it: it uses your account, your quota and your Drive.

## Rules for the run

- Use a **dedicated test conversation** and a **dedicated, empty test folder** in Drive. Use a synthetic prompt (for example "Summarise three public facts about synthetic topic X"). Never use a real research project.
- **The extension never acts for you.** It never:
  - approves a deep-research plan;
  - answers a Gemini confirmation;
  - clicks a suggestion chip, "Show drafts" or a draft;
  - changes the model picker or the selected tool;
  - uses a Gemini extension such as "@Google Drive";
  - switches Google accounts, signs in, solves a CAPTCHA or works around a usage limit.

  If any of these happens during the run, stop and record a **fail**.
- **Recording results.** Record each step as pass, fail or not run, with the date, the extension commit, the browser version and the interface language. Write notes in your own words.
- **Never publish private data.** Do not post screenshots, conversation addresses, conversation titles, prompts, Drive or file IDs, or account names in GitHub. The certification record holds the step number, the result and a sanitized note only.

## What is fixture-certified (no live run needed to trust the logic)

| Behaviour | Fixture / test |
|---|---|
| Composer by `role="textbox"` in `rich-textarea`, or by the label "Enter a prompt here" / "Ask Gemini" (aria-label or placeholder) | `tests/unit/gemini-ui-chat-page.test.ts` |
| Send and Stop by aria-label; a Stop in the Send slot is never taken for Send | same |
| Reply text from `message-content` only: no toolbar ligatures, "Show drafts", drafts or "Show thinking" text | same; `tests/unit/orchestration-adapter-gemini-session.test.ts` |
| Suggestion chips of the latest reply only, reported and never clicked; the reply stays complete | same; `tests/integration/research-loop-gemini-session.test.ts` |
| "You stopped this response" → `interrupted`, held for the owner, never read as final | same three files |
| Error toast (`role="alert"`, error wording) → `error`; a benign toast ("Copied") → nothing; a usage-limit toast → `quota_limited` with its wait | first two files |
| Signed-out page (Google sign-in link) → `login_required` | same |
| Deep-research plan → `plan_awaiting_approval`; "Start research" is never clicked | same; `tests/unit/orchestration-adapter-gemini.test.ts` |
| A confirmation dialog with Cancel / Create → `confirmation_requested`; nothing is typed | `tests/unit/orchestration-adapter-gemini-session.test.ts` |
| A delivery receipt in a rendered JSON code block is extracted from the reply text | `tests/unit/gemini-ui-chat-page.test.ts` |
| Model and tool labels recorded with each reply. A drift from the configured or first-seen label warns once and never blocks | `tests/unit/loop-label-drift.test.ts`, `tests/integration/research-loop-gemini-session.test.ts` |
| Account index `/u/N` mismatch → `account_mismatch`, never switched | `tests/unit/orchestration-adapter-gemini.test.ts` |
| Mock Gemini page with model pill, labelled composer, toolbar and "Show drafts" in the full loop | `tests/e2e/research-loop.spec.ts` (mock server) |

## What requires a live run (owner-supervised)

Record each step as **pass**, **fail** or **not run**.

1. **Identity.**
   1. Open the test conversation in the account the researcher is bound to. The loop's session check reports the conversation as reachable.
   2. Open the conversation on another account (`/u/N` with another N). The loop reports `account_mismatch` and does not switch.
2. **Composer.**
   1. The loop types the prompt in full into the message box, in your interface language.
   2. Typing is verified, and Send is clicked once.
   3. If the box was not found, note the placeholder text you see. Do not paste markup.
3. **Streaming.** While Gemini writes, the loop shows "writing". It does not read the reply before Stop disappears and the page is quiet.
4. **Reply body.** The finished reply the loop records matches the visible answer. It holds no "Show drafts", no "Show thinking" text and no button labels or icon names (thumb_up, content_copy, …).
5. **Drafts.** If "Show drafts" is offered, open it yourself. The loop still records the reply shown as the main answer, and never selects a draft.
6. **Thinking panel.** With a thinking model, the reasoning panel is not part of the recorded reply.
7. **Suggestions.** If chips appear under the reply, the loop notes "N optional follow-up suggestions (not acted on)" and none is clicked.
8. **Stop.** Press Stop yourself during a reply. The loop holds with "stopped its reply" and does not read the partial reply. Resume holds again while the notice is shown.
9. **Error toast.** If Gemini shows "Something went wrong" (do not provoke it artificially), the loop reports an error and does not retype.
10. **Usage limit.** Only if you naturally reach a limit: the loop pauses this researcher with the wait the notice names, and does not switch accounts.
11. **Sign-in.** Sign out in a separate test profile. The loop reports a sign-in page and does nothing else.
12. **Model and tool labels.**
    1. The model label recorded with the reply matches the picker (for example "2.5 Pro"), without an arrow icon name.
    2. Change the model yourself between two rounds. A warning names both labels, and the loop keeps going.
    3. The picker is never opened by the extension.
13. **Deep research.**
    1. With the Deep Research tool selected, the plan is reported as waiting for approval.
    2. You click "Start research" yourself.
    3. Progress shows as research in progress.
    4. The finished report is read once.
14. **Drive.**
    1. Gemini creates the deliverable itself, through its own Drive or Docs features; you approve any confirmation it shows.
    2. The loop extracts the receipt from the reply.
    3. The independent Drive check verifies the file in the test folder.
    4. A file Gemini created outside the test folder is reported as being in the wrong folder, not accepted. The extension's Drive access is read-only, so it cannot move the file.
    5. Using a synthetic reply, compare a receipt with matching file ID and document link with one whose assignment or file fields disagree. A conflicting receipt supplies no document pointer. The independent check may still discover the actual authorized document in the test folder.
15. **Confirmation.** If Gemini asks to confirm an operation (a dialog or a yes/no question), the loop holds with "asks for confirmation", and nothing is answered automatically.
16. **Conversation title.** The title is read for display only. It is not written to evidence or GitHub.

## Recording the result

When every step passes, the owner adds dated `live` evidence for the matching Gemini rows in [`provider-compatibility.json`](provider-compatibility.json), following the maintenance rule in [provider compatibility](PROVIDER-COMPATIBILITY.md#capability-matrix-55). Until then every Gemini row stays live `not-verified`.

**Any failed step.** Note the step and what was seen, in words, then update the profile and the fixture together:

- a selector miss: the page structure, described in words;
- a wording miss: the exact notice text, if it holds no private data.
