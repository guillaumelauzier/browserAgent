# RUN-02: workflow verification and owner pilot

Status of [#373](https://github.com/guillaumelauzier/browserAgent/issues/373): do the CRM, marketing, application and business workflows give exact results from launch to readback, including when the worker restarts during a write? Everything here is synthetic. **No live run has been made, and mock results are not live certification.**

## What runs today

```bash
npx vitest run tests/integration/run02
```

| Acceptance item | Status on `main` @ `00a9b24` | Evidence or blocker |
|---|---|---|
| 17 selected rows: every value and grey cell exact | Pass (fake sheet) | `run02-crm-restart.test.ts` |
| Five project worksheets exact, holds respected | Pass over three runs (fake sheet) | One run takes at most two destinations until #360 |
| Second run writes nothing | Pass | Same test |
| Worker stopped during a value, colour or project write, with the write applied or lost | Pass, 6 of 6 cases | Read back first, never resent, no cell written twice |
| Different Google account after the restart | Pass | Nothing read or written until the first account is back |
| Old approval or finished run replayed | Pass | Refused |
| No personal data in the CRM audit trail | Pass | Same test |
| Missing-profile red marking, slow and localized dialogs (en, fr, de) | Pass (synthetic pages, fake sheet) | `run02-profile-review.test.ts`; the labels were not checked on the live site |
| Network export import: one disposition per row, exact cells, second import writes nothing | Pass (synthetic file, fake sheet) | `run02-connections-import.test.ts`; two known gaps below |
| Aggregate marketing plan | Blocked | #361 |
| 20 market/source pairs | Blocked; expected modes ready | #341, #365, #366 |
| Applications and employer receipts | Blocked; 12 cases and a simulated employer ready | #364 |
| Business registry checks and two Sheet views | Blocked; six cases ready | #368, #369 |
| Launch from the panel in the installed extension | Blocked | #370 |

Blocked items are `todo` tests, so each run counts them separately from passes. Throughput has not been measured: a fake sheet answers instantly, so its timing says nothing about real use.

## Using the fixtures

The expected results in `tests/fixtures/run02/` were written from the ticket text, not from the code. When an adapter lands, replace its `todo` with a test that compares the adapter's output with the table. If they disagree, settle which one matches the ticket before changing either; do not regenerate the table from the output.

## Known gaps

The background accepts a request to discard a sync while a value or colour write is still unconfirmed; only project writes are protected. The panel does not offer Discard in that state, and the sheet can still be reconciled afterwards.

Connections import (#358):

- **Hidden conflict.** A row that repeats a profile already in the file but carries the CRM ID of another worksheet contact is counted as a duplicate instead of raising a question. Nothing wrong is written. An expected-failure test covers it.
- **Grey stays.** When an import fills an email or phone cell that a selected review turned grey, the cell stays grey. A second selected review of the row clears it.

## Owner pilot checklist

Only the owner runs this. Use a new spreadsheet and test contacts who agreed to it. Do not submit a real application or buy a verification. Keep the notes local and report counts only.

1. **Prepare.** Copy the workbook. Add a source worksheet and two project worksheets with the headers in the [CRM setup guide](CRM-SETUP.md#optional-project-distribution). Write down the result you expect for each row *before* running anything.
2. **Preview** up to three permitted rows with both projects. Check that nothing was written yet.
3. **Approve and run.** Compare every email, phone and colour with your notes.
4. **Repeat** the same preview. It should propose no change.
5. **Interrupt.** Start a run with new rows, then turn the extension off and on in `chrome://extensions` while it is running. If the status is "needs reconciliation", use **Check the sheet (reconcile)**; if it is "paused", use **Resume**. Look for duplicate rows.
6. **Switch account.** Connect another Google account. The CRM must pause. Reconnect the first one.
7. **Record** the counts below.

| | Pass | Fail | Blocked | Skipped | Minutes |
|---|---|---|---|---|---|
| CRM rows | | | | | |
| Project worksheets | | | | | |
| Interruption | | | | | |
| Account change | | | | | |

Mark marketing, applications and business research as **Blocked** until their tickets merge. Stop at the first wrong cell, duplicate row or unexpected write, and report it without the contact's details.
