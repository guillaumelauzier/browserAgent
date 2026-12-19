# CRM enrichment and ICP segmentation

Status: **implemented and tested with synthetic fixtures and a fake/mock Google Sheets API**. Not live-certified against a real spreadsheet. Epic #70; issues #71–#76. Code: [`src/crm/`](../src/crm), page: [`CrmPage.tsx`](../src/ui/pages/CrmPage.tsx), routes: [`crmRoutes.ts`](../src/background/crmRoutes.ts).

## Purpose

Help the owner keep their own CRM spreadsheet up to date: review each contact's public profile **themselves**, record what they saw, type the professional contact details they are authorized to keep, classify contacts against their own ICP (ideal customer profile), and write approved changes back to the same row.

## LinkedIn is manual-only (provider terms summary)

LinkedIn's terms prohibit scraping, automated access and bulk collection. The repository-wide policy ([SECURITY.md](SECURITY.md#website-restrictions)) already blocks the agent from reading, extracting or clicking on `linkedin.com`. The CRM module adds nothing that touches LinkedIn:

- "Open profile" is a plain `<a target="_blank" rel="noopener noreferrer">` link the owner clicks; the extension does not open, focus, read or script the tab ([`guard.ts`](../src/crm/guard.ts)).
- The extension never clicks or reads "Contact info". The owner types what they see, or pastes text they copied; pasted text only produces suggestions the owner must pick ([`capture.ts`](../src/crm/capture.ts)).
- No bulk harvesting, no access-control bypass, no LinkedIn API calls. CRM network traffic goes only to the Google Sheets API.
- Regression tests: [`crm-privacy.test.ts`](../tests/unit/crm-privacy.test.ts) asserts the guard, the shared policy (extract/snapshot/"Contact info" click blocked for the agent) and that no CRM source file uses browser automation, page access or `fetch`.

Google Sheets is used through the existing authorized integration (OAuth scope `spreadsheets`), with RAW value writes and no redirects.

## Data processing basis

The owner records a processing basis for every capture (`consent`, `legitimate_interest`, `contract`, `other_documented`) and confirms they are authorized to process the details. The extension records the choice; it does not decide it. Captures without both are refused.

## Minimization

- Only these fields are accepted: name, company, role, professional location, business email, business phone, website. Anything else is refused, not stored.
- Values are validated (email, phone with 7–15 digits, http(s) website without credentials) and normalized; blank stays blank — nothing is guessed.
- ICP segmentation uses only professional criteria (role, industry, seniority, company size, geography, investment focus). A denylist refuses segment labels and keywords about sensitive traits (age, gender, ethnicity, religion, health, sexual orientation, political or union affiliation, family status, nationality). Nothing infers such traits.

## Retention and deletion

- Captures expire after a configurable period (default 90 days, 1–3650) and are purged when the CRM is next opened, or on demand.
- The owner can delete one contact's local data (queue entry, capture, ICP inputs, formatting ownership) or all CRM data.
- Deleting local data does not change the spreadsheet; the sheet is the owner's own record.

## Access controls and local-only settings

- State lives in `chrome.storage.local` under one key (`crm`): never `sync`, never sent anywhere except approved writes to the owner's sheet.
- The spreadsheet ID stays in the background worker; the side panel only sees the spreadsheet and worksheet titles.
- No contact data, spreadsheet IDs or URLs belong in GitHub, fixtures, issues or logs. Tests use synthetic names and `example.test` domains.

## Redacted audit

Every write, formatting change, reconciliation and block is recorded in the audit log as counts and outcomes only (`rows`, `cells`, `result`, failure kind). No values, contact IDs, profile URLs or spreadsheet IDs. [`redact.ts`](../src/crm/redact.ts) also masks emails, phones, profile links and spreadsheet IDs in free text.

## Workflow

1. **Sheet** — the owner pastes their spreadsheet link and picks an existing worksheet (the worksheet in the link's `#gid=` is preselected), or creates a new one (see [New worksheet](#new-worksheet)). Choosing a worksheet reads its header row (read-only, at most 52 columns and never past the sheet's width) at the header row the owner sets (default 1, editable 1–100). The panel shows a column-by-column **mapping editor**: each field keeps its current header when the sheet has it once, else takes a header with a common name for it (for example `Sector` → industry, `Job title` → role); anything else stays unmapped (neither read nor written). The default mapping is `CRM ID`, `LinkedIn`, `Name`, `Company`, `Role`, `Location`, `Business email`, `Business phone`, `Website`, the ICP inputs `Industry`, `Company size`, `Investment focus` (read only), `ICP tags`, `ICP rationale`, `Source`, `Last verified`, `Review status`. The mapping is validated against that header row before the worksheet can be used: the panel blocks "Use this worksheet" while problems remain, and the background (`crmConfigure` with a sheet) re-reads the header row and refuses a mapping that does not resolve, saving nothing.
2. **Review queue (#71)** — rows are imported read-only. Profile links are read from the cell's hyperlink (link cells, `HYPERLINK`, rich-text links) or its text, normalized to `https://www.linkedin.com/in/<slug>` (https, lowercase, no tracking parameters or trailing paths) and rejected otherwise. Identity: CRM ID, else the normalized profile. Statuses: pending, reviewed, unavailable, skipped. Outcomes: contact info found, no contact info, profile unavailable (confirmed) — and the inconclusive login wall, rate limited, permission error, temporary error, which keep the contact pending and never count as unavailable. Only a conclusive outcome changes a contact's status and the status text written to the sheet: an inconclusive revisit after a confirmed result is kept as a "last visit" note (`lastAttemptOutcome`), so a red (confirmed unavailable) row keeps the text "Profile unavailable (confirmed)". No outcome is preselected, and recording "profile unavailable" takes a separate confirmation step in the panel; the background refuses it without `confirmUnavailable: true`.
3. **Capture (#72)** — manual entry or paste, with source, capture date, basis and expiry. The form opens with the contact's saved details (and their source and basis), so saving again keeps earlier fields unless the owner changes them; the owner confirms authorization again on each save. The source becomes "manual paste" only when a suggestion from pasted text is used. Paste suggestions never offer dates, times or year ranges (`2026-12-19`, `19/12/2026 14:30`, `2019 - 2023`) as phone numbers.
4. **Preview (#73, #76)** — a dry run computes per-field diffs (fill / overwrite / unchanged) and formatting. Duplicates (two rows sharing a CRM ID or profile) are reported and never written. Contacts not in the sheet are reported and, when a mapped CRM ID or profile column can carry their identity, offered as **new rows** with every proposed cell shown (see [New rows](#new-rows-append)).
5. **Approve** — field by field; each new row needs its own "add it" approval. Replacing a non-empty owner value needs an extra explicit "replace" approval (status and verification-date columns excepted). Formatting needs its own approval.
6. **Write** — bounded batches (default 25 rows, max 100). Before each batch the header row is re-read: any moved, renamed or missing mapped column blocks the run with nothing written (drift detection shared with #14). Each row is re-read: a row changed since the preview is a conflict and skipped. The write intent is persisted before the RAW write; values are read back and each row is marked verified, not applied or conflict.
7. **Formatting** — `repeatCell` background only. Grey `#E0E0E0` on empty contact-information cells (email, phone, website) when the owner confirmed no contact info; red `#F4CCCC` on the profile and status cells when the owner confirmed the profile unavailable/deleted. Never for login walls, rate limits, permission errors or transient failures. Ownership of every colour the extension applied is recorded with the previous colour; a successful re-verification clears only extension-owned colours, restores the previous one, and leaves alone any cell the owner recoloured. Formatting is read back and verified.
8. **Pause / resume** — takes effect between batches. Approve and Resume start the sync in the background and return once it is running; the panel then polls `crmJobStatus` (every 0.5 s) until it stops, so Pause is reachable mid-run. An error thrown by a background run is reported through `crmJobStatus` and shown; a second start of a running sync is refused.

### New rows (append)

Implemented in [`sync.ts`](../src/crm/sync.ts) (`runAppendBatch`, `appendPlan`); tested with a fake worksheet only.

- **Approval** — nothing is appended without the owner ticking "add it" for that row. Within an approved row the identity columns (CRM ID, profile URL) are always written; every other field needs its own field approval.
- **Order and placement** — new rows run after every update, in bounded batches (same batch size). Before each batch the header row is re-checked for drift (any change blocks the run, nothing written) and all data rows are re-read: a contact that is now in the sheet is skipped ("Already in the sheet; not added again") and new rows go directly below the last data row read at that moment. If the sheet has more rows than the CRM reads (2,000), appending is blocked rather than risking an overwrite. Missing grid rows are added first with `appendDimension` (empty rows only).
- **Writes** — the intent, with each row's number and identity keys, is persisted before the write; values are written RAW (literal text, never evaluated as a formula — the same guard as every CRM write).
- **Idempotency marker** — the identity value written in the row (CRM ID, else normalized profile URL). Verification and reconciliation find each new row by that marker, not by row number: found with the expected values → verified; not found and the target row still empty → not applied (shown again in the next preview); anything else → conflict. Nothing is ever resent, and because the next preview finds a verified row through its marker, an uncertain or crashed append can never produce a second row. A contact whose identity cannot be written to a mapped column is not offered as a new row.
- **Formatting** for a new row is applied on a later sync, once the row exists.

### New worksheet

Implemented in [`worksheet.ts`](../src/crm/worksheet.ts); tested with a fake spreadsheet only.

- The owner either picks an existing worksheet or types a name for a new one in the same spreadsheet. A name already in use (case-insensitive) is refused; nothing is overwritten.
- One atomic `spreadsheets:batchUpdate` adds the sheet (`addSheet`, with a sheet ID chosen locally) and writes the mapped header row as literal strings (`updateCells` `stringValue`). Google applies both or neither.
- The intent (spreadsheet, chosen sheet ID, title, headers) is saved before the request. The result is verified by reading the sheet list and the header row back; only then does the new worksheet become the CRM worksheet.
- After an uncertain answer or a restart, the next "Create worksheet" first checks the saved intent by sheet ID: if the sheet exists it is adopted, otherwise the intent is marked not created. The request is never sent twice.
- Contacts already in the review queue then appear as new rows in the next preview.

## Failures and reconciliation

- Google refusals (403 permission, 429, 404, other 4xx) are definite: nothing was written, the run is blocked with a reason, and the owner may resume once fixed.
- Timeouts, network errors and 5xx are uncertain: the run stops with `needs reconciliation`. "Check the sheet" reads the rows back and marks each row verified, not applied (needs a new preview and approval) or conflict. Nothing is resent automatically. The CRM uses a separate Sheets client with transport retries disabled for this reason.
- After a service-worker restart a running sync is never resumed on its own: it becomes paused, or needs reconciliation if a write was in flight.

## Tests

- Unit: [`crm-review-queue`](../tests/unit/crm-review-queue.test.ts), [`crm-capture`](../tests/unit/crm-capture.test.ts), [`crm-mapping`](../tests/unit/crm-mapping.test.ts), [`crm-routes`](../tests/unit/crm-routes.test.ts) (background run, pause mid-run, unavailable confirmation, mapping validation at worksheet selection), [`crm-plan`](../tests/unit/crm-plan.test.ts), [`crm-icp`](../tests/unit/crm-icp.test.ts), [`crm-formatting`](../tests/unit/crm-formatting.test.ts), [`crm-privacy`](../tests/unit/crm-privacy.test.ts), [`crm-sheets-client`](../tests/unit/crm-sheets-client.test.ts).
- Integration with a fake worksheet: [`crm-sheets.test.ts`](../tests/integration/crm-sheets.test.ts) — duplicates, missing data, moved columns, denied permission (write and read), partial write + restart reconciliation, read-back mismatch, pause/resume, formatting rules and clearing.
- New rows and new worksheets: [`crm-append.test.ts`](../tests/integration/crm-append.test.ts) — append preview and verification, approvals required, crash between write and acknowledgement (no duplicate), uncertain appends, a contact added concurrently, header drift, denied permission, bounded and partial batches, worksheet creation, name collision, uncertain creation and retry.
- End-to-end with the real extension and the mock Google API: [`crm.spec.ts`](../tests/e2e/crm.spec.ts).

## Known limitations

- Contacts come from the review queue (imported from a worksheet); new rows are offered only for queued contacts that the target sheet does not contain.
- Appending reads at most 2,000 data rows; larger sheets block appends (updates are unaffected).
- A concurrent edit landing in the target rows between the pre-write read and the write is detected afterwards (conflict), not prevented.
- The mapping editor appears after opening the spreadsheet link (the panel does not keep the spreadsheet ID, so reopening the link is needed to change the mapping of the configured worksheet). ICP segments are still edited as JSON.
- If a background run throws (rather than blocking), the job may stay "running" until the service worker restarts and recovery marks it paused; the error is shown in the panel.
- The sensitive-trait denylist is word-based (English) and cannot catch every phrasing.
- A row that moves between preview and write is reported as a conflict rather than followed to its new position.
- Not verified against the live Google Sheets API.
