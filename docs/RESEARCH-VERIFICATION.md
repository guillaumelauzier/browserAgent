# Project-scoped research verification

Status: **Implemented with fake ports only.** It is not wired into the research engine yet, and it is **not live-certified**: no real Drive folder or spreadsheet was read. Session 03; part of #5. It is used by #37 (delivery receipts), #38 (register gate) and #42 (certification).

Session 02 owns the delivery and register checks: `verifyDelivery`, `recheckReceipt` and `evaluateWaveDeliveries` in `src/research/orchestration/deliveryReceipt.ts`, and `runRegisterGate` in `registerGate.ts`. This layer calls those functions **unchanged**. Around them it adds the boundaries between projects, so a research file is never verified against another project's folders or Master Register.

Code: `src/research/verification/projectProfile.ts`, `projectScope.ts` and `profileStore.ts`. Tests: `tests/unit/verification-project-scope.test.ts`.

## What each project has

| Item | Where it lives |
|---|---|
| Drive research root | `RegistryProject.drive.folderId` (Session 02's registry) |
| Master Register spreadsheet and range | `RegistryProject.drive.registerSpreadsheetId` and `registerRange` |
| Library folders | `RegistryProject.drive.libraryFolderIds` |
| Bound Google account (opaque ID) | profile `accountId` |
| Researcher submission folders | profile `submissionFolders` (researcher ID → folder ID) |
| Worksheet mapping | profile `registerWorksheet` (applied to the registry range), `registerSharing` |
| Delivery verification policy | profile `deliveryPolicy` (`allowSubfolders`, `maxAgeDays`, `minChars`, `expectedSections`, `requireIndependent`/`requireContent`/`requireMarker`, `requiredDeliverables`) |
| Research admission requirements | profile `admission` (`requireReceipt`, `requireRegisterRow`, `admittedStatuses`) |
| Verification receipts | `ReceiptLedger`, kept per project and bounded (2,000 per project) |
| File ID → assignment index | `ReceiptLedger.fileIndex` / `lookupFile`, persisted by `FileIndexStore` (`chrome.storage.local` key `verificationFileIndex`, keyed by project, bounded). This is a lookup hint only: the loop's assignment record in IndexedDB stays the source of truth. On a miss, or an entry whose `revisionKey` differs from the current file, rescan. An entry is never evidence. |
| Authorization boundary | the project's own read-only ports, account check, folder and register guards |

Profiles are kept in a separate local record: one `chrome.storage.local` key, `verificationProfiles`, keyed by project ID. They are never synced, never put in IndexedDB (no schema bump) and never exported in diagnostics. `RegistryDriveMapping` is not changed. Master Register columns stay fixed, as `registerGate.ts` defines them.

## Boundaries

1. **Account.** When a profile has an `accountId`, every request needs the connected account to match it. Otherwise the request is held as `inaccessible` / `auth` (scope `account_mismatch`) before any Drive or Sheets read. The ID is opaque and comes from the Google account identity work, for example a hash of the OpenID `sub`. It is never shown in a message, a log or an export.
2. **Folders.**
   - The researcher's mapped submission folder is the only folder authorized for their assignment. A researcher with no mapping uses the project root.
   - Any other folder is rejected by Session 02 as `unauthorized_folder`. The scope is then:
     - `researcher_folder_mismatch` when the folder is in this project;
     - `cross_project` when it belongs to another project.
3. **Misplaced files.**
   - A file outside every configured project keeps Session 02's `wrong_folder` result (scope `outside_project`). The owner moves it and presses Recheck. Drive stays read-only.
   - A file is classified `cross_project` only when its folder chain reaches **another configured project's** root, submission folder or library folder. Nested projects count: the receipt's ancestry passes through the other project's folder.
4. **Register.**
   - The gate reads only this project's spreadsheet and range. The Sheets port given to `runRegisterGate` refuses any other read.
   - A worksheet that another project also uses is refused without reading it, unless every project sharing it sets `registerSharing: 'project_id_column'`. Then every row must name its project in the `project_id` column.
5. **Receipts.** A receipt of project A is never rechecked, admitted or recorded by project B. This holds even when it is relabelled, because its authorized folder is still A's.
6. **Duplicates.**
   - Within a project, Session 02 reports duplicates: the project's receipts are passed to `verifyDelivery`, and the register gate checks evidence IDs.
   - Across projects, the same Drive file, evidence ID or normalised text found in two projects is reported to both, by `crossProjectDuplicates()`.
   - `waveContext().otherClaimedFiles` feeds `evaluateWaveDeliveries`, so a file that proves another project is a `duplicate_file` gap.
7. **Concurrency.**
   - Requests run one at a time within a project and in parallel across projects. Each project's queue holds at most 64 waiting requests; more are refused as `busy`.
   - The queue never retries. Drive 403 retry and quota backoff belong in each project's port, so one project's backoff does not stall the others.
8. **Configuration.** `checkProjectIsolation(entries, { parentOf? })` is pure. It reports:
   - errors: shared roots, folders or register worksheets, library overlaps, nested roots (when folder parents are known), missing roots and invalid profiles;
   - warnings: a missing register, researchers sharing one submission folder, a submission folder outside its root, and a spreadsheet shared through separate worksheets.

   A verified delivery in a project with an overlap error is not counted (scope `config_conflict`).

Messages never contain folder, file, spreadsheet or account IDs. IDs inside Session 02's messages are replaced with `[id]`. The result objects themselves still carry the file IDs Session 02 returns, and they stay local.

## Interface for Session 02

```ts
const hub = createVerificationHub({
  entries: () => Promise.all(projects.map(async (p) => ({ project: p, profile: await profiles.get(p.id) }))),
  portsFor: (projectId) => ({ drive: driveReadPortFor(projectId), sheets: sheetsReadPortFor(projectId) }),
  currentAccountId: (projectId) => connectedAccountIdFor(projectId), // opaque, from the account identity work
  fileIndex: new FileIndexStore(chromeLocalArea()), // optional persisted file → assignment hint
});
hub.ledger.load(project.id, storedReceipts); // seed from orchestrationState
const v = await hub.verifier(project.id);

const r = await v.verifyDelivery({ waveId, assignment, report, dispatchedAt, baseline });
// r.check: Session 02's DeliveryCheck (message redacted); r.verified: verified AND in scope; r.scope.status
const re = await v.recheckReceipt(receipt);                    // re.check: RecheckResult; re.valid
const gate = await v.runRegisterGate({ waveId, receipts, requireContentVerification: true }); // GateResult & { projectId, scope }
const ctx = v.waveContext();                                     // projectDeliveries, otherClaimedFiles, policy
evaluateWaveDeliveries({ ...waveInput, projectDeliveries: ctx.projectDeliveries, otherClaimedFiles: ctx.otherClaimedFiles, policy: ctx.policy });
const admission = v.admit({ waveId, requiredAssignmentIds, gate });
```

Session 02 will wire `createProjectVerifier` / `createVerificationHub` into the engine after this PR and its own delivery PR merge. Wiring belongs to Session 02, because `src/research/loop/**` is theirs.

## Limits

- Only fake ports were used: in-memory Drive and Sheets with synthetic IDs. No live Drive or Sheets run.
- Of `requiredDeliverables`, only documents are checked, at admission, by name. Sheet deliverables and `minRows` are stored and validated. They are enforced by the sheet deliverable check, which is planned separately.
- The ledger is in memory. Session 02 seeds it from the receipts it already stores.
- Nested-root detection needs known folder parents, for example from a read-only setup probe. Without them, only direct ID overlaps are found.
