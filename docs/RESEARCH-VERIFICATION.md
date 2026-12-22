# Project-scoped research verification

Status: **Implemented and wired** (#228: `src/background/verificationComposition.ts`, used by linked loops in `extension/background/index.ts`). Tested with fake ports, and end to end against mock pages, Drive and Sheets (`tests/e2e/research-pool-wave.spec.ts`). It is **not live-certified**: no real Drive folder or spreadsheet was read. Session 03; part of #5. It is used by #37 (delivery receipts), #38 (register gate) and #42 (certification).

Session 02 owns the delivery and register checks: `verifyDelivery`, `recheckReceipt` and `evaluateWaveDeliveries` in `src/research/orchestration/deliveryReceipt.ts`, and `runRegisterGate` in `registerGate.ts`. This layer calls those functions **unchanged**. Around them it adds the boundaries between projects, so a research file is never verified against another project's folders or Master Register.

Code: `src/research/verification/projectProfile.ts`, `projectScope.ts` and `profileStore.ts`. Tests: `tests/unit/verification-project-scope.test.ts` and `tests/unit/verification-hub-api.test.ts`.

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
   - A worksheet that another project also uses is refused without reading it, unless every project sharing it sets `registerSharing: 'project_id_column'`. Then every row must name its project in the `project_id` column. The owner sets it per project in **Researcher pools** (`src/research/verification/registerSharing.ts`); it is off by default. The receipts message asks the coordinator to fill `project_id` when the register has that column.
5. **Receipts.** A receipt of project A is never rechecked, admitted or recorded by project B. This holds even when it is relabelled, because its authorized folder is still A's.
6. **Duplicates.**
   - Within a project, Session 02 reports duplicates: the project's receipts are passed to `verifyDelivery`, and the register gate checks evidence IDs.
   - Across projects, the same Drive file, evidence ID or normalised text found in two projects is found by `crossProjectDuplicates()`: the later delivery is held for the owner (a linked research loop withdraws its receipt), and the earlier one stands.
   - `waveContext().otherClaimedFiles` feeds `evaluateWaveDeliveries`, so a file that proves another project is a `duplicate_file` gap.
7. **Concurrency.**
   - Requests run one at a time within a project and in parallel across projects. Each project's queue holds at most 64 waiting requests; more are refused as `busy`.
   - The queue never retries. Drive 403 retry and quota backoff belong in each project's port, so one project's backoff does not stall the others.
8. **Configuration.** `checkProjectIsolation(entries, { parentOf? })` is pure. It reports:
   - errors: shared roots, folders or register worksheets, library overlaps, nested roots (when folder parents are known), missing roots and invalid profiles;
   - warnings: a missing register, researchers sharing one submission folder, a submission folder outside its root, and a spreadsheet shared through separate worksheets.

   A verified delivery in a project with an overlap error is not counted (scope `config_conflict`). In particular, **projects sharing a Drive root are held as a configuration conflict (fail closed)**: Session 02's verdict is kept as it is, but `verified` stays false and no receipt is recorded until the configuration is fixed.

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

### Delivery check with the loop's claimed files

`verifyDelivery` takes an optional `claimedFileIds`: the loop's claimed-files list (file IDs already counted for other assignments, here or in another loop). The hub passes them to Session 02's `verifyDelivery` exactly as the loop's direct call does, as receipts with an empty assignment ID. This project's ledger receipts come after them. Existing calls without `claimedFileIds` stay valid.

```ts
const r = await v.verifyDelivery({ waveId, assignment, report, dispatchedAt, baseline, minChars, claimedFileIds: claimed });
```

For the same inputs, `r.check` equals the direct `verifyDelivery` result, and the hub's `runRegisterGate` result (open, problems, snapshot) equals the direct `runRegisterGate` result. The only differences are IDs in messages, which are replaced with `[id]`. The project must be configured as the loop configures it: the assignment folder is the project root (no submission-folder mapping for the researcher), and the delivery policy adds no `minChars` or `expectedSections` the call does not pass. `tests/unit/verification-hub-api.test.ts` checks this for these cases:

- delivery: verified (reported, or found by folder search), missing, wrong folder, stale, changing, duplicate (claimed file), reported file not found, denied, evidence missing;
- register: open, missing row, stale status, history removed, library row outside the library, unreadable register.

The hub only **adds** holds on top: `cross_project`, `config_conflict`, `account_mismatch` (held as `auth` before any read), a cross-project duplicate, a withdrawn receipt and admission. A receipt already in the ledger can only add a `duplicate`. So Session 02 can drop its duplicate direct call without weakening the gate.

### Withdrawing a receipt

`hub.withdraw(receiptId(receipt))`, or `hub.ledger.withdraw(id)` without the index save, withdraws one receipt. The ID covers project, wave, assignment, file, revision and verification time. It contains a file ID, so it is a local key only: never put it in a message, a log or an export.

- **Local only.** There is no Drive or Sheets request. The project's persisted file index (`FileIndexStore`) is saved again; a failed save is ignored.
- **Idempotent.** Withdrawing twice, or withdrawing an unknown ID, changes nothing and returns `false`.
- **What it removes.** The receipt leaves the project's receipts, `crossProjectDuplicates()`, `waveContext()` (`projectDeliveries`, `otherClaimedFiles`), the ledger's duplicate guard in `verifyDelivery` and the file index (`fileIndex`, `lookupFile`).
- **Never evidence again.**
  - `admit` no longer counts it.
  - `recheckReceipt` refuses it without a Drive read.
  - `runRegisterGate` stays closed while it is passed in (`unverified_receipt`).
  - A later `record` or `load` (re-seed) of the same receipt is ignored.
  - A new verification of the assignment makes a new receipt, which counts.
- **In memory.** The ledger remembers the last 10,000 withdrawn IDs. Session 02's stored assignment record stays the source of truth: drop the receipt there too, or a re-seed after a restart can bring it back.

### Admission is local

`verifier.admit({ waveId, requiredAssignmentIds, gate })` is synchronous and reads no Google data: no Drive, no Sheets and no account lookup. It uses only the ledger, the profile and the `gate` result passed in. A failed admission is never an error. It returns `ok: false` with each hold in `held`, each with a `reason` (`no_receipt`, `no_register_row`, `register_closed`, `status_not_admitted`, `expired`, `deliverable_missing`) and an ID-free message. A missing `gate` holds as `register_closed` when the profile requires a register row.

Session 02 will wire `createProjectVerifier` / `createVerificationHub` into the engine after this PR and its own delivery PR merge. Wiring belongs to Session 02, because `src/research/loop/**` is theirs.

## Drive changes feed (hint)

Status: **implemented and wired into the loop for linked pools (Session 02); tested with a fake feed, a scripted plan and fake fetch only. Not live-certified.** Session 03, part of #174 and #5. Code: `src/research/verification/changeHints.ts`, `src/integrations/google-drive/changesFeed.ts` and `DriveClient.changesFeed`; loop wiring in `src/background/verificationComposition.ts` (`planCheck`, `beginPass`) and `verifyPending` in `src/research/loop/ResearchLoopEngine.ts`. Tests: `tests/unit/verification-change-hints.test.ts`, `tests/unit/background-verification-composition.test.ts`, `tests/integration/research-loop-change-hints.test.ts` and scenario (d2) of `npm run bench:google`.

### Decision

The owner decided (2026-12-19) that the feed is a **hint only**:
- It chooses which researcher folders to list and which assignments to run through verification on this check. Nothing else.
- It never verifies, never marks a delivery missing, never writes a receipt and never replaces the content read-back. The plan it returns has no verdict field. Assignments it does not name are simply not checked on that tick, and must not be marked missing because of it.
- A full listing of every watched folder (every open assignment) runs:
  - on the first check of a project (no stored token);
  - on every 5th check (4 hint checks, then a full one);
  - when the connected account differs from the one the token was taken with;
  - when Drive rejects the token (400, 404 or 410), on any other feed error, or on a reply without a continuation token;
  - when the feed is longer than 10 pages of 1,000 changes;
  - when the Drive port has no feed (for example the in-memory fakes).

Verification itself is unchanged: the caller runs Session 02's `verifyDelivery` / `recheckReceipt` (through the project verifier) on the assignments the plan names. Those calls read the file's metadata and content back from Google as before.

### Scopes

`changes.getStartPageToken` and `changes.list` accept, among others, `drive.readonly` and `drive.metadata.readonly`. The research Drive client already uses `drive.readonly` (`SCOPES.driveReadonly` in `GoogleAuth.ts`, the scope #199 wires for verification). **No new or broader scope is requested**, and no host permission changes: the feed is on `www.googleapis.com/drive/v3`, like every other Drive read. With `drive.file` alone the feed would only show files the extension created, so it is not useful for researcher deliveries. A test checks that the client asks for `drive.readonly` only.

`changes.watch` (push notifications) is not used: it needs a public HTTPS receiver, and BrowserAgent is local-only.

### Requests

| Request | Parameters |
|---|---|
| `GET drive/v3/changes/startPageToken` | `supportsAllDrives=true`, `fields=startPageToken` |
| `GET drive/v3/changes` | `pageToken`, `pageSize=1000` (Drive's maximum), `includeRemoved=true`, `restrictToMyDrive=false`, `spaces=drive`, `supportsAllDrives=true`, `includeItemsFromAllDrives=true`, `fields=nextPageToken,newStartPageToken,changes(changeType,fileId,removed,time,file(id,parents,trashed,mimeType,modifiedTime,version))` |

`restrictToMyDrive` stays `false`, so deliveries shared into the owner's Drive without being added to My Drive still appear. Files are filtered by parent folder instead.

### How a check works

1. `planChangeCheck({ projectId, accountId, assignments, fileIndex }, { port, store })`. `assignments` are this project's open assignments with their watched folders (`watchedAssignments(project, profile, open)` gives the researcher's mapped submission folder, else the project root). `fileIndex` is this project's file index (`FileIndexStore.load`).
2. In hint mode, every feed page is read until `newStartPageToken`. A change is matched to this project only:
   - when its file is in the project's file index (edited, moved, trashed or removed), its assignment is rechecked;
   - when one of its parents is a watched folder, that folder and its assignments are checked (a trashed file too).
   - Anything else is ignored: changes outside every project, changes of another project, removed files that were never indexed, and shared-drive entries.
3. The caller verifies what the plan names, then calls `plan.commit()`. Only then are the new token and the check counter stored. Without a commit (failed verification, worker stopped), the same changes are read again next time. A commit is dropped when the project's token changed meanwhile.
4. In full mode, a fresh start token is taken **before** the caller lists, so a file added during the listing is seen on the next check. If that request fails, the stored token is removed and the next check is a full listing again.

### In the research loop (linked pools)

- Each delivery check of a linked loop (`verifyPending`) and each register gate is **one verification pass**: the hub reads the project through ports bound to a new `VerificationRun`, so a parent folder's metadata is read once per pass. The memo is dropped when the pass ends; nothing is kept between passes or shared with another project.
- A delivery check with at least one due pool assignment first asks `planCheck`. The plan covers every open pool assignment of the project (watched folder: the researcher's submission folder, else the project root).
  - **Full**: every due assignment is checked, as before.
  - **Hint**: an assignment the plan names is checked now, even inside its backoff. A due assignment it does not name is **not checked on this pass**. That is not counted as a check: no attempt is added and the publication timeout is not decided on it (only a check that read Drive can time out). It is looked at again by the next full check, at the latest every 5th check.
- No plan (no token store, an unknown or invalid project, a full queue, a feed error, or an account this project may not use): every due assignment is checked, as before. The account check is the verifier's own `accountOk()`, so the feed is never read under the wrong account.
- A project whose profile is bound to a Google account is read only through ports whose every token comes from that account (`accountBoundTokens`, #253; one Drive and one Sheets client per account). This covers delivery checks, register gates and the changes feed. If the connected account changes between the account check and a request, the request gets no token and nothing is sent. Projects without a bound account use the shared read-only ports.
- The owner's **Verify Drive** (`verifyNow`) checks every open assignment and neither reads nor advances the feed.
- `plan.commit()` runs only when the pass finished. A pass that stopped early (Drive not reachable or not authorised) keeps the old token, so the same changes are read again.
- The pool card shows the last check's plan as counts only: `full` with its reason, or `hint` with checked / left for later and how many changes touched the project, plus folder reads saved by the pass memo.

### Storage and isolation

- Tokens are kept per project in `chrome.storage.local` under `verificationChangeTokens` (schema 1, at most 500 projects), next to `verificationFileIndex`. Each entry holds the token, the opaque account ID it was taken with, the hint-check counter and a time. It holds no file, folder or e-mail data.
- Never synced, never in IndexedDB, never in diagnostics or exports. It is listed in the private-data inventory (`src/research/orchestration/privacy.ts`).
- A token is never shared across projects: each project stores and advances its own. A change in project B never triggers a check in project A, because A matches only its own folders and index.
- A token is never used for another account: a different (or newly unknown) account ID means a full listing and a new token. `ChangeTokenStore.clear()` forgets every token, for sign-out or an account switch.
- An entry that does not validate is dropped on read, which gives a full listing.

### Request counts (synthetic)

**Synthetic, Linux container, fake fetch: not a live measurement.** Scenario (d2) of `npm run bench:google`: 3 projects × 16 researchers, 30 old files per folder, projects checked one after another. Budgets are in `tests/perf/budgets/google-integrations.json`.

| Check | Requests | By kind |
|---|---|---|
| Today, without the feed: one poll tick, nothing delivered (scenario d) | 48 | list 48 |
| First check (full) | 51 | changes 3, list 48 |
| Idle hint check | 3 | changes 3 |
| Hint check, one researcher delivered | 6 | changes 3, list 1, meta 1, export 1 |
| 6th check (every 5th, full), one delivered | 53 | changes 3, list 48, meta 1, export 1 |
| Idle 5-check cycle (1 full + 4 hint) | 63 | changes 15, list 48 |
| Same 5 checks without the feed | 240 | list 240 |

When projects check at the same moment, `DriveClient`'s in-flight GET sharing can join their identical feed reads (same URL and same OAuth token, so never across accounts). The bench runs projects in sequence so that the counts above are the hint's own.

### Limits and open questions

- Unlinked loops and exact mode do not use the feed: they keep their own checks.
- Subfolders: only direct parents are matched. With `allowSubfolders`, a delivery inside a nested subfolder is found by the next full listing (at most 4 checks later), or earlier when its file is indexed.
- A file moved out of a watched folder is matched only through the file index (Drive does not report the old parent).
- The feed is per user, so every project reads the same user-wide changes. Busy accounts with more than 10,000 changes between checks fall back to a full listing.
- Live questions for the owner's runbook (research note §6.6): how quickly a new file appears in `changes.list`, and whether shared-drive deliveries appear with `includeItemsFromAllDrives=true` without a `driveId`. Nothing here was run against Google.

## Limits

- Only fake ports were used: in-memory Drive and Sheets with synthetic IDs. No live Drive or Sheets run.
- Of `requiredDeliverables`, only documents are checked, at admission, by name. Sheet deliverables and `minRows` are stored and validated. They are enforced by the sheet deliverable check, which is planned separately.
- The ledger is in memory. Session 02 seeds it from the receipts it already stores.
- Nested-root detection needs known folder parents, for example from a read-only setup probe. Without them, only direct ID overlaps are found.

## Gate fault matrix (fixture tests, not live)

Adversarial tests for delivery receipts (#37) and the master register gate (#38). Each fault runs through Session 02's base modules (`verifyDelivery`, `recheckReceipt`, `evaluateWaveDeliveries`, `runRegisterGate`) and, where the hub adds a boundary, through the project-scoped hub. They use fake read-only Drive and Sheets ports with synthetic IDs (`tests/gateFaultFixtures.ts`). **These are fixture results. No real Drive folder or spreadsheet was read, so nothing here is live-certified.**

Files: `tests/unit/gate-faults-receipts.test.ts` (R), `tests/unit/gate-faults-register.test.ts` (G) and `tests/unit/gate-faults-property.test.ts` (P).

"Hold" means the gate stays closed. On every hold, `nextAllowed` (the loop's rule: the wave's deliveries pass **and** the register gate is open, plus hub admission when used) is false, so "Next" is not sent.

### Delivery receipts (#37)

| Fault | Expected verdict | Test (file › name) |
|---|---|---|
| Document unchanged since the pre-dispatch baseline | `rejected` / `stale`; hub: not verified, nothing recorded | R › rejects a document unchanged since the pre-dispatch baseline |
| Document last changed before dispatch; receipt revision predates dispatch | `rejected` / `stale`; wave gap `stale_receipt` | R › rejects a document last changed before dispatch… |
| File moved after its receipt (within the project or out of it) | recheck `moved`; hub `valid: false` | R › recheck reports a file moved out of its verified folder chain |
| Reported file in the wrong folder | `rejected` / `wrong_folder`; hub scope `outside_project`, or `cross_project` in another project's root | R › rejects a reported file outside the authorized folder… |
| Assignment names another project's folder | `rejected` / `unauthorized_folder`; hub `cross_project` | R › rejects an assignment naming another project's folder… |
| File in a subfolder while the policy forbids subfolders | base `verified`; hub `verified: false`, `subfolder_not_allowed`, no receipt; recheck reports a policy problem | R › a file in a subfolder verifies in the base module but is held by the hub… |
| Trashed file, file in a trashed folder | `rejected` / `trashed`; recheck `trashed` | R › rejects a trashed file and a file in a trashed folder… |
| Empty, whitespace-only or too-short text; project `minChars` | `rejected` / `empty` | R › rejects … as empty; honours the project minChars policy through the hub |
| Missing expected sections (call or project policy); heading words only inside a sentence | `rejected` / `sections_missing` | R › rejects missing expected sections |
| Marker absent | `rejected` / `marker_missing` | R › rejects a document without its marker |
| Evidence ID absent, or present only inside a longer ID (`EV-10`, `XEV-1`) | `rejected` / `evidence_missing` | R › rejects absent evidence IDs… |
| Evidence ID duplicated in one assignment; one evidence ID claimed by two receipts | Exactly one row needed (two rows: `duplicate`); two receipts: gate `conflict` | R › a duplicated evidence ID still needs exactly one register row… |
| One file claimed by two assignments (ledger or the loop's `claimedFileIds`) | `rejected` / `duplicate` | R › one file claimed by two assignments of the same project… |
| One file or evidence ID in two projects | `crossProjectDuplicates` reported to both; wave gap `duplicate_file` | R › one file across projects… |
| Identical text in two files of one project | wave gap `duplicate_content` | R › identical text delivered as two files… |
| New revision after the receipt | Different text: `changed`. Identical text: `valid`. Metadata-only receipt: `changed` | R › a new revision with different text is "changed"… |
| File replaced (old one trashed, a new one with the same name) | recheck `trashed`; the new file does not satisfy the old receipt | R › a replacement file… |
| Access failure: auth, 403, 404 (folder), network, text read 403 | `inaccessible` / `auth`, `denied`, `not_found`, `error`, `denied`; never verified | R › inaccessible mapping (verify) |
| A 404 on the reported file | Falls back to the folder search; the document is verified only if found there by name | R › a 404 on the reported file falls back… |
| Access failure on recheck: auth, 403, 404, network | recheck `inaccessible` / `auth`, `denied`, `not_found`, `error` | R › recheck maps a … failure |
| Bound account mismatch | hub `inaccessible` / `auth`, `account_mismatch`, zero Drive calls | R › a bound account mismatch… |
| Project A's receipt presented to project B (also relabelled) | B's recheck refuses it without a read. `record` and `load` throw. Not admitted. Wave gap `mismatched_receipt` | R › project A's receipt presented to project B… |
| Withdrawn receipt re-seeded (`load`, `record`) | Ignored. Recheck refuses it without a read. Gate `unverified_receipt`. Not admitted. A new verification counts again | R › a withdrawn receipt re-seeded… |

### Master register gate (#38)

| Fault | Expected verdict | Test (file › name) |
|---|---|---|
| None (control) | open; base and hub agree | G › opens on exact rows (control) |
| Missing row | hold `missing` | G › missing row |
| Duplicate rows (same ID, other case, other wave) | hold `duplicate` | G › duplicate rows |
| A row for this wave that no receipt backs | hold `conflict` | G › conflicting evidence IDs |
| Row with the wrong assignment or the wrong file | hold `conflict` | G › row pointing to the wrong assignment or the wrong file |
| Stale row: updated before delivery, not integrated, another wave, no timestamp | hold `stale` | G › stale row… |
| File edited after verification (the register records an older revision) | hold `unverified_receipt` (recheck) | G › a receipt whose file was edited after verification… |
| Register unreadable: auth, 403, 404, network | hold `access_denied`, empty snapshot | G › register read failure … |
| No register configured | hold `schema`, nothing read | G › no register configured |
| Schema drift: renamed, missing or duplicated fixed column; empty sheet; invalid evidence ID | hold `schema` | G › schema drift |
| Worksheet that does not match the registry range | hub refuses the profile (`invalid_profile`), nothing read | G › a register worksheet that does not match… |
| Extra columns, header case and spacing, blank rows | tolerated (open) | G › extra columns… are tolerated |
| Earlier rows with old timestamps or progressed status | open: history is never required to be rewritten | G › earlier rows are never required to be rewritten |
| History removed or rewritten | hold `history_removed` | G › removed or rewritten history |
| Read-only use | Sheets: only `getValues`. Drive: only `fileMeta`, `listFolder`, `readText`. Input values are not mutated | G › the gate only reads |
| Worksheet shared without `project_id_column` | hub `cross_project`, nothing read | G › a worksheet shared without project_id_column… |
| Shared with `project_id_column` | Other project's rows are ignored. A row without `project_id`: base open, hub hold `schema`. Rows with only the other `project_id`: hold `missing` | G › shared with project_id_column…; a row carrying only another project_id… |
| Library rows with no library folder configured | ignored (open), no extra ancestry reads | G › library rows are not checked when no library folder is configured |
| Library row outside the configured library; file moved into the library | hold `library_missing`; open | G › library rows |
| Another project's receipt, or one relabelled as this project's, passed to the hub gate | hold `unverified_receipt`, and its file is **never** read with this project's port | G › another project's receipt, or one relabelled… |

### Property test

P › *240 seeded random fault combinations*. The seed is fixed, so failures reproduce. The test combines 21 faults with 4 benign variations:

- Faults: file edited, moved or trashed; Drive auth or network failure; metadata-only receipt; another project's receipt; dropped receipt; the row faults above; renamed or missing column; register auth or network failure; removed history.
- Benign variations: a new revision with the same text, an extra column, blank rows, kept history.

Both the base gate and the hub gate must be open **exactly** when no fault is present. Every open gate must meet all of these:

- each receipt is `drive_api` and content-checked;
- verification read at least one text per receipt;
- the gate re-read each receipt's file (`fileMeta`);
- the register was read once.

Each fault is exercised at least 5 times, and at least 30 runs pass. A second test checks that a metadata-only receipt (no content read) never opens a content-mandatory gate.

### Base gate: foreign receipts and `project_id` variants (#38)

Two gaps in `runRegisterGate` / `evaluateRegisterGate` themselves, tested in `tests/unit/register-gate-foreign-scope.test.ts`:

- **Another project's receipt** is refused without re-reading its file in Drive. Before, the base gate re-read the file and then refused the receipt. The verdict is unchanged: the gate stays closed.
- **A row whose `project_id` differs from this project's only by letter case** holds the gate as `schema`, naming the row. Project IDs are lower-case, so such a cell is a typing error. Before, the row was ignored as another project's, which could hide a duplicate or conflicting row and let the gate open.

A receipt of another *wave* of the same project is still re-read, and still refused. The library check still reads the files that this project's own register rows name.

### Defect found and fixed (Session 03)

The hub's `runRegisterGate` passed every receipt it was given to `runRegisterGate` with this project's Drive port. So a receipt of another project, or one relabelled with this project's ID but pointing at another project's folder, had its file read with this project's account. The relabelled receipt was not flagged by Session 02's project check either.

The fix is in `projectScope.ts` and affects only out-of-scope receipts:

- the Drive port given to the gate refuses those files, unless one of this project's own receipts names the same file;
- each such receipt adds an `unverified_receipt` hold.

The gate result for in-scope receipts is unchanged, and `tests/unit/verification-hub-api.test.ts` still passes.

## Exact-mode wave gate (#37, #38)

The exact loop reads the delivered document through the Drive port and checks its file ID, freshness, destination and minimum content length. For a linked project it also checks the configured account, researcher folder and required text sections. Picking a document by hand uses the same checks. Before issuing `Next`, the loop repeats the Drive checks and compares the current text with the verified content fingerprint, when one is recorded.

When a verified document no longer passes this check, the reason is stored on its assignment (`LoopExactAssignment.documentProblem`) and "Next" waits. A read that failed records nothing about the document. The owner may accept the current version or choose a replacement until "Next" is typed (`ExactOwnerAction` `pick`): the same Drive checks run on it, documents of other assignments and projects stay claimed, and its new content fingerprint is the one compared before "Next". Nothing is accepted automatically; a restored document clears the problem.

An exact-mode register uses a `file_id` column containing a literal Drive file ID or an accepted Drive document link. Each current and previously verified document must have exactly one matching row. If the register includes a `status` column, the row must be integrated. The extension reads the register and leaves existing rows intact. The structured loop additionally validates its evidence, assignment, wave and timestamp columns using its existing receipt schema.

All dispatch modes wait for the gates before sending `Next`. Existing prefetch turns and replies remain eligible for recovery after the gate opens, using their saved send state. Coverage uses synthetic Drive, Sheets and conversation state. Live Google and provider behavior still require the owner’s live checks.
