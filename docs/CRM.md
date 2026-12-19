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

1. **Sheet** — the owner pastes their spreadsheet link and picks the worksheet; the header mapping (default: `CRM ID`, `LinkedIn`, `Name`, `Company`, `Role`, `Location`, `Business email`, `Business phone`, `Website`, `ICP tags`, `ICP rationale`, `Source`, `Last verified`, `Review status`) is validated against the header row.
2. **Review queue (#71)** — rows are imported read-only. Profile links are read from the cell's hyperlink (link cells, `HYPERLINK`, rich-text links) or its text, normalized to `https://www.linkedin.com/in/<slug>` (https, lowercase, no tracking parameters or trailing paths) and rejected otherwise. Identity: CRM ID, else the normalized profile. Statuses: pending, reviewed, unavailable, skipped. Outcomes: contact info found, no contact info, profile unavailable (confirmed) — and the inconclusive login wall, rate limited, permission error, temporary error, which keep the contact pending and never count as unavailable.
3. **Capture (#72)** — manual entry or paste, with source, capture date, basis and expiry.
4. **Preview (#73, #76)** — a dry run computes per-field diffs (fill / overwrite / unchanged) and formatting. Duplicates (two rows sharing a CRM ID or profile) and contacts no longer in the sheet are reported and never written.
5. **Approve** — field by field. Replacing a non-empty owner value needs an extra explicit "replace" approval (status and verification-date columns excepted). Formatting needs its own approval.
6. **Write** — bounded batches (default 25 rows, max 100). Before each batch the header row is re-read: any moved, renamed or missing mapped column blocks the run with nothing written (drift detection shared with #14). Each row is re-read: a row changed since the preview is a conflict and skipped. The write intent is persisted before the RAW write; values are read back and each row is marked verified, not applied or conflict.
7. **Formatting** — `repeatCell` background only. Grey `#E0E0E0` on empty contact-information cells (email, phone, website) when the owner confirmed no contact info; red `#F4CCCC` on the profile and status cells when the owner confirmed the profile unavailable/deleted. Never for login walls, rate limits, permission errors or transient failures. Ownership of every colour the extension applied is recorded with the previous colour; a successful re-verification clears only extension-owned colours, restores the previous one, and leaves alone any cell the owner recoloured. Formatting is read back and verified.
8. **Pause / resume** — takes effect between batches.

## Failures and reconciliation

- Google refusals (403 permission, 429, 404, other 4xx) are definite: nothing was written, the run is blocked with a reason, and the owner may resume once fixed.
- Timeouts, network errors and 5xx are uncertain: the run stops with `needs reconciliation`. "Check the sheet" reads the rows back and marks each row verified, not applied (needs a new preview and approval) or conflict. Nothing is resent automatically. The CRM uses a separate Sheets client with transport retries disabled for this reason.
- After a service-worker restart a running sync is never resumed on its own: it becomes paused, or needs reconciliation if a write was in flight.

## Tests

- Unit: [`crm-review-queue`](../tests/unit/crm-review-queue.test.ts), [`crm-capture`](../tests/unit/crm-capture.test.ts), [`crm-plan`](../tests/unit/crm-plan.test.ts), [`crm-icp`](../tests/unit/crm-icp.test.ts), [`crm-formatting`](../tests/unit/crm-formatting.test.ts), [`crm-privacy`](../tests/unit/crm-privacy.test.ts), [`crm-sheets-client`](../tests/unit/crm-sheets-client.test.ts).
- Integration with a fake worksheet: [`crm-sheets.test.ts`](../tests/integration/crm-sheets.test.ts) — duplicates, missing data, moved columns, denied permission (write and read), partial write + restart reconciliation, read-back mismatch, pause/resume, formatting rules and clearing.
- End-to-end with the real extension and the mock Google API: [`crm.spec.ts`](../tests/e2e/crm.spec.ts).

## Known limitations

- Upsert updates existing rows only; contacts are imported from the sheet, so appending new rows and creating a new worksheet are not implemented.
- The mapping is edited as defaults plus the stored schema; the page has no column-by-column mapping editor yet (the `crmConfigure` request accepts any schema). ICP segments are edited as JSON.
- The sensitive-trait denylist is word-based (English) and cannot catch every phrasing.
- A row that moves between preview and write is reported as a conflict rather than followed to its new position.
- Not verified against the live Google Sheets API.
