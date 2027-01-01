# Perplexity researcher sessions: live certification checklist (Milestone 03, #33)

Status: NOT CERTIFIED: FIXTURE-CERTIFIED (synthetic fixtures); live NOT EXECUTED. Every behaviour below was checked only against synthetic pages and fakes that approximate the public Perplexity UI. Nothing here was observed on perplexity.ai. The owner runs this checklist, supervised, on a dedicated synthetic thread and a dedicated synthetic Drive folder. Record evidence as described in [real-service certification](REAL-SERVICE-CERTIFICATION.md); never record real conversation links, project names, prompts or Drive IDs in GitHub.

## What is fixture-certified

| Item | Code | Synthetic evidence |
|---|---|---|
| "Ask a follow-up" / "Ask anything" composer found by accessible name (textarea or contenteditable) | `profiles.ts` (Perplexity) | `tests/unit/loop-chat-page-perplexity.test.ts` |
| Submit / Stop buttons, turn wrapper, answer body (`.prose`) | `profiles.ts`, `ChatPage.ts` | same, `tests/unit/loop-chat-page-signals.test.ts` |
| Sources above the answer: titles and `https` links only | `profiles.ts` `sources` | same |
| Mode (Search / Research / Labs) and model labels read as evidence only (`modeLabel`, `modelLabel`); drift is warned by the provider-neutral label-drift module of the Gemini PR (#210); the picker is never touched | `profiles.ts` `mode`, `model` | `tests/unit/loop-chat-page-perplexity.test.ts` |
| Related questions read, never pressed | `profiles.ts` `suggestions` | `tests/unit/loop-chat-page-perplexity.test.ts`, `tests/integration/research-loop-provider-confirmation.test.ts` |
| Stopped answer held for the owner, never read as final | `profiles.ts` `interrupted`, `replyHold` | same integration test |
| Sign-in, CAPTCHA, usage limits, errors | existing adapter (#33 hardening) | `tests/unit/orchestration-adapter-perplexity.test.ts`, `orchestration-adapter-hardening.test.ts` |
| Confirmation request parsed into an operation (kind, filename, folder, IDs, deliverables, unauthorized operations) | `adapters/providerOperation.ts` | `tests/unit/perplexity-confirmation.test.ts` |
| Policy: default ask; opt-in `auto_exact` answers once only on an exact match; every mismatch, unknown field, text-only request, repeat holds | `loop/confirmationPolicy.ts` | same |
| One answer per assignment through the dispatch ledger (write-ahead on the turn); repeated confirmation never answered twice (I88) | `loop/dispatch.ts`, `loop/confirmationAnswer.ts` | `tests/integration/research-loop-confirmation-policy.test.ts` |
| Content-side press: only the single affirmative button inside the detected confirmation container, only for the exact text checked | `ChatPage.confirm` | `tests/unit/loop-chat-page-perplexity.test.ts` |

## Needs live (owner-supervised, NOT EXECUTED)

Before each step: a dedicated synthetic Perplexity thread, a dedicated synthetic Drive folder, the project's confirmation policy left at the default **ask** unless the step says otherwise.

1. **Composer and send.** Open the thread. Confirm the loop finds the message box ("Ask a follow-up"), types the full prompt and sends it once. Record the composer's actual element and accessible name.
2. **Streaming and completion.** While the answer streams, the loop shows "Waiting for reply"; after it finishes it reads the answer text only (no button labels, no source titles mixed in).
3. **Sources.** Record where the sources sit (above the answer, side panel, or footnotes) and whether `ChatPage` reports them. Note any selector change needed.
4. **Mode and model.** Note the labels shown for Search / Research / Labs and the model picker. The loop must record them and never touch the picker.
5. **Related questions.** Confirm they are reported as suggestions and never pressed.
6. **Stopped answer.** Press Stop during an answer. The loop must hold ("stopped its reply") and type nothing.
7. **Confirmation request: default ask.** Ask Perplexity (synthetic prompt) to save a report to Google Docs in the synthetic folder. Record how the request appears: a card with buttons, a dialog, or plain text; and its exact wording (sanitized). The loop must hold with "asks for confirmation", show the parsed operation and its checks in the "Provider confirmations" card, and press nothing.
8. **Confirmation request: `auto_exact`, exact match.** Turn the policy on (Provider confirmations card), optionally with the folder name as Perplexity shows it. Use an assignment whose deliverables say "Google Doc" and whose expected file, folder and research ID Perplexity will repeat. Confirm the extension presses "Yes" once, the timeline says so, and the turn's ledger holds one entry.
9. **Mismatch.** Repeat step 8 with a different filename (or folder, or a Sheet instead of a Doc). The loop must hold with the difference shown and press nothing.
10. **Repeated confirmation (I88).** If Perplexity asks again for the same assignment, the loop must hold with "Repeated confirmation" and never press a second time.
11. **Unauthorized operations.** Ask for something involving delete, share or move. The loop must hold.
12. **Sign-in and limits.** Sign out of the synthetic account; the loop must hold "signed out". Record the live usage-limit wording when it appears.
13. **Turn the policy off** and record the timeline event.

Record for each step: date, commit, expected vs observed, and any selector or wording change. A changed interface invalidates the affected rows until fixtures and profiles are updated and re-run.

## Known limitations

- Whether Perplexity shows confirmations as buttons, a dialog or plain text is unknown. A plain-text request is never answered automatically (the extension never types "yes"); answering it stays with the owner.
- The parser reads English, French, German and Spanish wording; other languages parse as `unknown` and hold.
- The folder can be matched by Drive link or labelled ID, or by the folder name the owner typed into the policy; Drive access stays read-only, so the extension cannot look folder names up.
- For a finished synthetic research reply, compare a receipt that matches the assignment and verified document with a receipt that names a different assignment, researcher, wave or file. The conflicting receipt supplies no document pointer. Check that the independent Drive read still controls delivery and the next wave.
- Mode/model drift warnings come from the provider-neutral label-drift module of the Gemini PR (#210), not from this PR; this PR only supplies the Perplexity selectors.
- No Playwright end-to-end run covers the confirmation card; it is covered by jsdom (content side) and engine integration tests.
