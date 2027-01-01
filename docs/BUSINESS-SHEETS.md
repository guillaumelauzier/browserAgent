# Partner and competitor worksheets

Status: Implemented as functions (#369), tested on 100 synthetic companies and an in-memory worksheet only. The Business workbench provides market comparisons and exact, owner-approved synchronization for dedicated worksheets. Verification uses synthetic companies and a mock Sheets service. Builds on [business records](BUSINESS-RECORDS.md) and reuses the CRM's worksheet transport unchanged.

| Module | What it does |
|---|---|
| [views.ts](../src/business/sheets/views.ts) | Turns records and classifications into rows of two views |
| [plan.ts](../src/business/sheets/plan.ts) | Compares a view with its worksheet and proposes changes |
| [apply.ts](../src/business/sheets/apply.ts) | Writes the approved changes, reads them back, settles unclear writes |
| [changes.ts](../src/business/sheets/changes.ts) | Reports what changed about a company and which evidence is too old |

## Rows

A company can be in both views, each with its own reason, confidence, evidence and state (`Proposed` or `Confirmed by reviewer`).

- **Key.** `reg:` with jurisdiction, register and number when the record has a complete registration. Otherwise `domain:`, which is provisional.
- **From provisional to registered.** When the registration becomes known, the row gets its new key as a separate change that needs approval. If several companies share the domain, nothing is written until a person sorts out the provisional row.
- **Not placed.** Companies without registration or domain, records with the same key, and classifications whose evidence is not in the record. They are listed.
- **Verification.** "Confirmed by register" needs a current register entry for both legal name and registration. Otherwise the cell says "Unknown" with the reason, or "Sources disagree".
- **Not active.** When the newest entry of the company's own registration is dissolved, in liquidation or suspended, the cell says so ("Dissolved, per register") instead of "Confirmed by register". An old entry still counts until a newer one replaces it. Doubts about the identity stay in the cell: "Sources disagree; Dissolved, per register". This states what the register says and is not a judgement about the company.
- **Never included.** Reviews of a company (KYB) and checks of individuals.

`Reviewer status` and `Follow-up` belong to the owner and are never written.

## The proposed diff

Rows are found by key and columns by header, so moving either does no harm. A renamed, missing or repeated header stops the plan. These are held back and listed:

- cells the owner wrote or changed. The tool knows its own values from the last confirmed write;
- cells with a formula;
- keys that appear twice in the sheet, and rows that match no record.

An empty new value never clears a cell. A row where only the source date moved on is counted, not written.

## Writing

An approval names the account, spreadsheet, worksheet, view, plan fingerprint and changes. If any of them differs, nothing is written.

1. Read the sheet again for each batch of 50 rows. Skip a row that is no longer what the person saw.
2. Save the intent, then write literal values.
3. Read back and compare every written cell.

A write without a clear answer can still arrive. Its intent stays and blocks new writes for five minutes, or until `reconcile` finds the values in the sheet. Nothing is sent again automatically.

## Limits

- The caller has to store the intent and the confirmed cells durably, and pass the current account. That wiring waits for #345 and #370.
- Between the check and the write, somebody else can still edit the same row. Google Sheets offers no conditional write.
- Worksheets with more than about 5,000 rows are refused.
- Without the store of confirmed cells, every differing cell counts as the owner's and is held back.
- A read-back compares text. A sheet whose formatting changes the text would report `uncertain`.

## Build and export a venture directory

1. In **Business**, select a venture and capture its companies' products, industries and markets. Enter the venture's own products, target country codes, relevant industries and partner capabilities in **Market map**. Exact normalized product overlap plus a shared observed market proposes a direct competitor. Overlap without market evidence proposes an adjacent competitor. A desired capability proposes a possible partner, with stronger support when a relevant industry or market also appears. The table shows the cited evidence and confidence. Conflicting identity and non-active registration evidence hold back proposals.
2. Review each role independently. A company can appear in both views. The owner confirms the evidence behind each role. A changed brief or changed evidence needs a fresh review. Refreshing an identical observation does not invalidate the previous decision. The market map also shows prior values and new evidence over the last 30 days and which sources are stale.
3. Connect the intended Google account in Settings. Create one dedicated worksheet for each view in a spreadsheet you are allowed to edit. Paste the displayed header row in cell A1, then copy the link for that tab with its `gid`. Use a grid of at most 5,001 rows and 26 columns per worksheet. Linking reads the grid and verifies the account and numeric worksheet. It creates no worksheets and writes nothing.
4. Review the exact changes and held rows. Confirm the preview and choose **Write and verify directory**. The status shows the readback result. Manual cells, formulas, duplicate keys and ambiguous rekeys are held. Formula-bearing headlines and keys are not treated as source columns or identity. The extension scans through blank rows in the bounded grid and writes approved literal strings using numeric worksheet identifiers.
5. After an interrupted write select **Reconcile by readback** before changing the binding or attempting another preview. Readback never repeats the write. A subsequent write always needs a new exact preview and approval.

The local `businessDirectories` record holds Google account and worksheet bindings, the venture brief, role decisions and approved cell ownership and pending intent. Directory rows contain business fields and source provenance. Separate KYB reviews and references for checks of individuals are excluded. The extension cannot provide transactional compare-and-swap against a simultaneous third-party Google Sheet edit. Recheck a failed or uncertain write before reviewing another plan.

### Owner-run validation

Create a private spreadsheet with dedicated test worksheets and use fictional company records or approved non-sensitive entries. Insert a manual note, a formula and a row after a blank area. Preview both views and verify that only the exact proposed changes are applied. From a different connected account confirm the extension refuses readback of the previous account's binding. With a dedicated test worksheet, disconnect after approving one synthetic row and reconcile before repeating any write. Compare readback in Sheets against the visible exact preview and record test outcomes without publishing links or company data. Live validation is pending.
