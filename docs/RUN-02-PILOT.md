# RUN-02: workflow verification and owner pilot

Status of [#373](https://github.com/guillaumelauzier/browserAgent/issues/373): do the CRM, marketing, application and business workflows give exact results from launch to readback, including when the worker restarts during a write? Everything here is synthetic. **No live run has been made, and mock results are not live certification.**

## What runs today

```bash
npx vitest run tests/integration/run02
npm run build:e2e && npx playwright test tests/e2e/run02-restart.spec.ts
```

| Acceptance item | Status (module rows: `main` @ `ec0aaad5`) | Evidence or blocker |
|---|---|---|
| 17 selected rows: every value and grey cell exact | Pass (fake sheet) | `run02-crm-restart.test.ts` |
| Five project worksheets exact in one approved run, holds and unassigned contacts named | Pass (fake sheet) | `run02-crm-restart.test.ts` |
| Second run writes nothing | Pass | Same test |
| Worker stopped during a value, colour or project write, with the write applied or lost | Pass, 8 of 8 cases | Read back first, never resent, no cell written twice |
| Different Google account after the restart | Pass | Nothing read or written until the first account is back |
| Old approval or finished run replayed | Pass | Refused |
| No personal data in the CRM audit trail | Pass | Same test |
| Missing-profile red marking, slow and localized dialogs (en, fr, de) | Pass (synthetic pages, fake sheet) | `run02-profile-review.test.ts`; the labels were not checked on the live site |
| Network export import: one disposition per row, exact cells, second import writes nothing | Pass (synthetic file, fake sheet) | `run02-connections-import.test.ts` |
| Aggregate marketing plan per project, no personal data | Pass (synthetic cohort) | `run02-marketing.test.ts`; 17 contacts are too few for a plan, and the report says so |
| 20 market/source pairs: nothing automatic, LinkedIn always blocked, a copied listing imports | Pass | `run02-jobs.test.ts` |
| Applications: approved and received are the same, never twice, also after a restart | Pass, 12 of 12 cases (simulated employer) | Same test |
| Company website, register check and review list | Pass, 6 of 6 cases (synthetic site and register) | `run02-business.test.ts` |
| Partner and competitor sheets, worker stopped during the write | Pass, 4 of 4 cases (fake sheet) | Same test |
| CRM review started from the run panel in the installed extension, worker stopped while the worksheet is read and during a value, colour or project write | Pass, 6 of 6 cases (mock Google) | `tests/e2e/run02-restart.spec.ts`; every cell exact, none written twice, a second run finds nothing to fill |
| Job shortlist started from the run panel, worker stopped during the run and while an approved application is sent | Pass (synthetic form) | Same spec; one draft, one application, its result confirmed later by reading. The moment of the stop during the shortlist is not controlled |
| Business research started from the run panel | Blocked | #370 and #506: the [run panel](RUN-PANEL.md) cannot start it yet |

The marketing and business rows test the modules only. The marketing plan is read in the CRM panel and writes nothing. Nothing passes the result of a CRM review to it: the test does that itself.

The blocked item is a `todo` test, so each run counts it separately from passes. Throughput has not been measured: a fake sheet answers instantly, so its timing says nothing about real use.

The panel test found one defect, now fixed: in Chrome 161 a worksheet read cut off by a stopped worker could keep the next worker's same read waiting until it gave up. Sheets requests no longer use the browser's cache.

## Using the fixtures

The expected results in `tests/fixtures/run02/` were written from the ticket text, not from the code. If a test and its table disagree, settle which one matches the ticket before changing either; do not regenerate the table from the output.

## Known gaps

Unconfirmed values, appends, colours and project writes require **Check the sheet (reconcile)** before the background accepts another preview or discard. The recovery path is verified with synthetic interruptions. The pilot on a dedicated Google workbook still requires owner execution.

Before applications can be started from the extension, something has to set a job's mode from the source rules (#341). Today the caller chooses `assisted` or `manual`, and the submission code trusts it.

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

Mark business research as **Blocked** until it can be started in the extension. Stop at the first wrong cell, duplicate row or unexpected write, and report it without the contact's details.

## Supplemental run-panel restart check

`tests/e2e/capability-runs.spec.ts` runs a smoke check and a full UX audit for
two separate loopback projects, then stops the extension worker while both
are running. It verifies both plans finish, the item results remain under
their own project and the configured pages are attributed exactly. This
exercises the installed-extension capability scheduler.
