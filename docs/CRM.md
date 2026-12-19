# CRM enrichment and ICP segmentation

Status: **implemented and tested with synthetic fixtures and a fake/mock Google Sheets API**. Not live-certified against a real spreadsheet. Epic #70; issues #71–#76. Code: [`src/crm/`](../src/crm), page: [`CrmPage.tsx`](../src/ui/pages/CrmPage.tsx), routes: [`crmRoutes.ts`](../src/background/crmRoutes.ts).

## Purpose

Help the owner keep their own CRM spreadsheet up to date: review each contact's public profile **themselves**, record what they saw, type the professional contact details they are authorized to keep, classify contacts against their own ICP (ideal customer profile), and write approved changes back to the same row.

## LinkedIn is manual-only (provider terms summary)

LinkedIn's terms prohibit scraping, automated access and bulk collection. The repository-wide policy ([SECURITY.md](SECURITY.md#website-restrictions)) already blocks the agent from reading, extracting or clicking on `linkedin.com`. The CRM module adds nothing that touches LinkedIn:

- "Open profile" is a plain `<a target="_blank" rel="noopener noreferrer">` link the owner clicks; the extension does not open, focus, read or script the tab ([`guard.ts`](../src/crm/guard.ts)).
- The extension never clicks or reads "Contact info". The owner types what they see, or pastes text they copied; pasted text only produces suggestions the owner must pick ([`capture.ts`](../src/crm/capture.ts)).
- No bulk harvesting, no access-control bypass, no LinkedIn API calls. CRM network traffic goes only to the Google Sheets API.
- The guard runs at the service boundary: the background builds `CrmService` with the Sheets API base URL, which is checked with `assertCrmApiUrl` (LinkedIn refused as manual-only, any host but `sheets.googleapis.com` refused; the local e2e mock host is accepted only in e2e builds). A failing endpoint disables every CRM network call with `POLICY_BLOCKED`.
- Regression tests: [`crm-privacy.test.ts`](../tests/unit/crm-privacy.test.ts) asserts the guard, the shared policy (extract/snapshot/"Contact info" click blocked for the agent) and a static scan: no CRM source file (`src/crm/*`, `CrmPage.tsx`, `crmRoutes.ts`, the CRM lines of the background entry point) uses browser automation, page access, `fetch`, `window.open`, `location` redirects or `tabs.create/update`, and no file in `src/` or `extension/` opens, updates or redirects a tab to a LinkedIn URL from code. [`crm-leakage.test.ts`](../tests/unit/crm-leakage.test.ts) covers the runtime endpoint guard.

Google Sheets is used through the existing authorized integration (OAuth scope `spreadsheets`), with RAW value writes and no redirects.

## Data processing basis

The owner records a processing basis for every capture (`consent`, `legitimate_interest`, `contract`, `other_documented`) and confirms they are authorized to process the details. The extension records the choice; it does not decide it. Captures without both are refused.

## Minimization

- Only these fields are accepted: name, company, role, professional location, business email, business phone, website. Anything else is refused, not stored.
- Values are validated (email, phone with 7–15 digits, http(s) website without credentials) and normalized; blank stays blank — nothing is guessed.
- ICP segmentation uses only professional criteria (role, industry, seniority, company size, geography, investment focus). A denylist refuses segment labels and keywords about sensitive traits (age, gender, ethnicity, religion, health, sexual orientation, political or union affiliation, family status, nationality). Nothing infers such traits.

## Retention and deletion

- Captures expire after a configurable period (default 90 days, 1–3650) and are purged when the CRM is next opened, or on demand.
- Retention also reaches every copy of an expired capture's values: they are removed from stored sync jobs (plans, new-row plans, approvals, results, write intents), along with the contact's ICP inputs. ICP inputs of contacts no longer queued are dropped, and sync jobs last touched more than the retention period ago are deleted, except a job whose write is still unconfirmed (it must be reconciled first). Retention is not applied while a sync is running; it runs on the next load.
- The owner can delete one contact's local data (queue entry, capture, ICP inputs, formatting ownership, and the contact's plans, approvals, results and write-intent rows in every stored sync job) or all CRM data. Deleting a contact is refused while a sync is running (pause it first), because the running sync would save its copy back. A paused job still resumes at the same place.
- Saving a capture again merges with the earlier one: a field left blank keeps its saved value, a field sent as `null` is removed. The latest save's source, basis, date and expiry apply to the merged record.
- Deleting local data does not change the spreadsheet; the sheet is the owner's own record.

## Access controls and local-only settings

- State lives in `chrome.storage.local` under one key (`crm`): never `sync`, never sent anywhere except approved writes to the owner's sheet.
- The spreadsheet ID stays in the background worker; the side panel only sees the spreadsheet and worksheet titles.
- Every error a CRM request returns to the side panel goes through `redactCrmError` ([`redact.ts`](../src/crm/redact.ts)): the code, retry flag and numeric details (HTTP status) are kept; emails, phones, profile links, CRM contact IDs, spreadsheet IDs and secrets are masked in the message and text details; nested details are dropped. Google's free-text error bodies can name a range or a value; none of it reaches the panel.
- Switching to another worksheet clears the review queue, ICP inputs, sync jobs and formatting ownership of the previous one, so nothing previewed, approved or coloured there can be applied to the new worksheet (re-import the queue). Re-selecting the same worksheet keeps everything. A new worksheet created from the page keeps the queue (its contacts become new rows) but not the old jobs or colours. Switching is refused while a write to the current worksheet is unconfirmed (reconcile first) or a sync is running.
- No contact data, spreadsheet IDs or URLs belong in GitHub, fixtures, issues or logs. Tests use synthetic names and `example.test` domains.

## Redacted audit

Every write, formatting change, reconciliation and block is recorded in the audit log as counts and outcomes only (`rows`, `cells`, `result`, failure kind). No values, contact IDs, profile URLs or spreadsheet IDs. [`redact.ts`](../src/crm/redact.ts) also masks emails, phones, profile links and spreadsheet IDs in free text.

## Connecting Google

The CRM reads and writes Google Sheets through the owner's own Google sign-in. **Settings → Google account → Connect Google (step by step)** opens a guided, resumable setup wizard ([`GoogleSetupWizard.tsx`](../src/ui/components/google/GoogleSetupWizard.tsx), state machine in [`wizardModel.ts`](../src/ui/components/google/wizardModel.ts)). The CRM tab shows the Google status and a **Set up Google** button while Google is not set up, not connected or connected without spreadsheet access.

| Step | What happens | Network |
|---|---|---|
| 1. What is requested | Explains the scopes: `spreadsheets` (required for any sheet access) and `drive.metadata.readonly` (only when browsing). The access token stays in `chrome.storage.session` (memory): never on disk, never shown, forgotten when Chrome closes. | none |
| 2. Configure sign-in | Builds with an `oauth2` manifest block (`BIA_GOOGLE_CLIENT_ID`): shows this installation's extension ID for the *Chrome extension* OAuth client. Otherwise: create a *Web application* OAuth client, enable the Google Sheets API (and Drive API to browse), add yourself as a test user while the consent screen is in testing, register the **redirect URI shown by the wizard** (`https://<extension-id>.chromiumapp.org/`, computed at runtime from `chrome.identity.getRedirectURL()`), and paste the client ID (not a secret; stored in `chrome.storage.local`). | none |
| 3. Allow Google access | Requests the optional `identity` permission and Google's API hosts (`sheets.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com`) through Chrome's prompt, inside the click. | none |
| 4. Connect | Interactive sign-in (`googleConnect`, spreadsheets scope only). | Google sign-in |
| 5. Verify access | `googleVerify`: one read-only POST to Google's `tokeninfo` with the token in the body; shows required versus granted scopes. Only scope names and lifetime are kept: the e-mail, audience and user ID in Google's reply are dropped. Unknown extra scopes are counted, never named. | tokeninfo (read-only) |
| 6. Test a spreadsheet (optional) | Opens a test spreadsheet link read-only (`sheetsOpen`) and lists its worksheets. Nothing is written. Use a test spreadsheet with synthetic data. | Sheets read |
| Done | Success state; **Disconnect** revokes the token and shows whether Google confirmed it: *revoked*, *not confirmed* (forgotten locally only; remove the app under Google Account → Security → Third-party access) or *no token*. | revoke |

The wizard resumes at the first step not yet done: configuration, permission and connection are read from the extension's real state; only two progress flags (explanation read, test done) are kept in `chrome.storage.local` (`ui.googleSetupWizard`). A new browser session must verify again.

Every failure maps to a fixed, actionable message keyed by the stable diagnostic kinds of [`oauthVerification.ts`](../src/integrations/google-sheets/oauthVerification.ts): not signed in, sign-in rejected, missing scope, API disabled, quota, rate limit, protected range, no access, not found, bad request, unavailable, plus wizard-only kinds (permission not granted, invalid client ID, not configured, not a spreadsheet link). Google's raw error text is never shown.

### Diagnostics

**Settings → Diagnostics** ([`DiagnosticsPage.tsx`](../src/ui/pages/DiagnosticsPage.tsx), model in [`diagnosticsModel.ts`](../src/ui/components/diagnostics/diagnosticsModel.ts)) is a read-only readiness checklist. Each item is *Ready*, *Needs action*, *Not configured* or *Error*, with a one-line fix: build identity, Google connection, Google access scopes, optional permissions, CRM worksheet and mapping, CRM sync jobs (running, paused, needing reconciliation, blocked), model provider (presence only: never its URL or key), storage usage (`chrome.storage.local` bytes and the browser storage estimate) and privacy guards (a self-test of the LinkedIn manual-only guard and the CRM endpoint guard with synthetic URLs, plus the external-model sharing settings).

Opening the page reads local state only. **Run checks** also runs the tokeninfo verification above; nothing else touches the network and nothing is written. **Copy redacted report** copies plain text built only from fixed text, enums and numbers, then scrubbed for URLs, e-mail addresses, client IDs, long IDs, tokens and phone numbers: no spreadsheet IDs or titles, links, e-mail addresses, tokens or contact data ([`diagnostics-model.test.ts`](../tests/unit/diagnostics-model.test.ts) feeds synthetic canaries through it).

Build identity shows the version, commit and build date compiled in by the build-info module ([`buildInfo.ts`](../src/shared/buildInfo.ts)), the same values as Settings → About this build. A build made without git (no commit) reads *Needs action* and says how to rebuild.

These flows are tested against the mock Google API only ([`google-setup.spec.ts`](../tests/e2e/google-setup.spec.ts)); a live sign-in on a real Google account has not been recorded.

## Workflow

1. **Sheet** — the owner pastes their spreadsheet link and picks an existing worksheet (the worksheet in the link's `#gid=` is preselected), or creates a new one (see [New worksheet](#new-worksheet)). Choosing a worksheet reads its header row (read-only, at most 52 columns and never past the sheet's width) at the header row the owner sets (default 1, editable 1–100). The panel shows a column-by-column **mapping editor**: each field keeps its current header when the sheet has it once, else takes a header with a common name for it (for example `Sector` → industry, `Job title` → role); anything else stays unmapped (neither read nor written). The default mapping is `CRM ID`, `LinkedIn`, `Name`, `Company`, `Role`, `Location`, `Business email`, `Business phone`, `Website`, the ICP inputs `Industry`, `Company size`, `Investment focus` (read only), `ICP tags`, `ICP rationale`, `Source`, `Last verified`, `Review status`. The mapping is validated against that header row before the worksheet can be used: the panel blocks "Use this worksheet" while problems remain, and the background (`crmConfigure` with a sheet) re-reads the header row and refuses a mapping that does not resolve, saving nothing.
2. **Review queue (#71)** — rows are imported read-only. Profile links are read from the cell's hyperlink (link cells, `HYPERLINK`, rich-text links, smart chips, a cell-wide text-format link) or its text; in a cell with several links (where Google leaves `hyperlink` empty) the first link that is a valid LinkedIn profile is used, normalized to `https://www.linkedin.com/in/<slug>` (https, lowercase, no tracking parameters or trailing paths) and rejected otherwise. Identity: CRM ID, else the normalized profile. Statuses: pending, reviewed, unavailable, skipped. Outcomes: contact info found, no contact info, profile unavailable (confirmed) — and the inconclusive login wall, rate limited, permission error, temporary error, which keep the contact pending and never count as unavailable. Only a conclusive outcome changes a contact's status and the status text written to the sheet: an inconclusive revisit after a confirmed result is kept as a "last visit" note (`lastAttemptOutcome`), so a red (confirmed unavailable) row keeps the text "Profile unavailable (confirmed)". No outcome is preselected, and recording "profile unavailable" takes a separate confirmation step in the panel; the background refuses it without `confirmUnavailable: true`.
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
- Timeouts, network errors and 5xx are uncertain: the run stops with `needs reconciliation`. "Check the sheet" reads the rows back and marks each row verified, not applied (needs a new preview and approval) or conflict. Nothing is resent automatically. The CRM uses a separate Sheets client whose writes are never retried at the transport level; only idempotent reads (GET) are retried, at most twice, on network errors, 429 and 5xx, waiting out a `Retry-After` of up to 30 s (a longer one is reported instead).
- Google errors become a stable diagnostic (`details.kind`) with a fixed message; Google's free text (which can name sheets or ranges) is never shown or logged, only its status and kind: not signed in, sign-in rejected, missing spreadsheet scope, Sheets API not enabled, quota used up, rate limited (with the `Retry-After` wait), protected range, no access, not found, rejected request, temporarily unavailable. A protected range or a disabled API counts as a refusal (no access); a 403 quota or rate limit counts as "rate limited".
- Ranges are addressed by the worksheet's current title, resolved from its sheet ID before each read, so renaming the worksheet does not break the CRM; a write refused because of a rename that happened meanwhile is sent once more to the new title (a 400 is an all-or-nothing refusal). A deleted worksheet is reported as not found.
- Reads are clamped to the worksheet's grid (`gridProperties`): Google refuses ranges past the last row or column, so cells outside the grid are treated as empty.
- Disconnecting Google forgets the token first, then revokes it; the result says whether Google confirmed the revocation (2xx, or `invalid_token` for a token already unusable). Tokens stay in session storage and never reach logs, errors or the panel (tested).
- After a service-worker restart a running sync is never resumed on its own: it becomes paused, or needs reconciliation if a write was in flight.

### Sync engine safeguards (#76 hardening)

Tested with the fake worksheet and fake fetch only; not live-certified.

- **Worksheet binding.** Every sync job and every formatting ownership record carries an opaque key of the spreadsheet ID + sheet ID (a hash; the ID itself is not stored with the job, so the panel view still never carries it). A job previewed on one worksheet is never approved, run or resumed on another, even an identical copy: it is cancelled with "The CRM worksheet changed since this preview". A job with an open write intent is not cancelled; it can only be reconciled on its own worksheet. Colours recorded on one worksheet are never cleared on another. Jobs and ownership stored before this change carry no key: such jobs can only be reconciled, and such ownership is never used to clear a colour.
- **Row identity at write time.** The row fingerprint covers displayed values, hyperlink targets and formula markers, and the row's identity keys (CRM ID, link target, profile text) are compared with the preview before the write and again before the formatting request. A link re-pointed to another profile under the same label is a conflict; nothing is written.
- **Formulas.** Grid reads request `userEnteredValue.formulaValue`. A formula cell is never empty, even when it shows blank: replacing it is an `overwrite` that needs the explicit "replace" approval in every column (status and verification-date columns included), it is never greyed as missing contact info, and a row holding only such a formula counts as data, so new rows go below it. A volatile formula (for example `=NOW()`) in a target row makes that row a conflict.
- **Formatting failure after verified values.** Changes written and verified are marked applied and the row fingerprint is updated to what was read back, so resuming after a refused formatting request applies the colours without rewriting values and without reporting our own write as a conflict. An owner edit in the meantime is still a conflict.
- **Owner colour kept across reconcile.** The background before ours is saved with the format intent, so a format write settled by "Check the sheet" still restores the owner's colour on a later clear.
- **Background style field.** Colours are written to `backgroundColorStyle.rgbColor` and to the deprecated `backgroundColor`, with both in the `fields` mask (a clear resets both). Reads take `backgroundColorStyle.rgbColor` first and `backgroundColor` as fallback. A theme colour (`themeColor` without `rgbColor`) is not resolved; it reads as the deprecated field's value. Whether the live API behaves exactly like this still needs the owner-authorized test.

## Tests

- Unit: [`crm-lifecycle`](../tests/unit/crm-lifecycle.test.ts) (deletion and retention reach jobs and ICP inputs, worksheet switch, capture merge), [`crm-leakage`](../tests/unit/crm-leakage.test.ts) (synthetic contacts through the whole flow; logs, audit, storage, panel errors and exports scanned; runtime endpoint guard), [`crm-review-queue`](../tests/unit/crm-review-queue.test.ts), [`crm-capture`](../tests/unit/crm-capture.test.ts), [`crm-mapping`](../tests/unit/crm-mapping.test.ts), [`crm-routes`](../tests/unit/crm-routes.test.ts) (background run, pause mid-run, unavailable confirmation, mapping validation at worksheet selection), [`crm-plan`](../tests/unit/crm-plan.test.ts), [`crm-icp`](../tests/unit/crm-icp.test.ts), [`crm-formatting`](../tests/unit/crm-formatting.test.ts), [`crm-privacy`](../tests/unit/crm-privacy.test.ts), [`crm-sheets-client`](../tests/unit/crm-sheets-client.test.ts) (grid limits, renamed worksheets, diagnostics, read-only retries, `gid`), [`crm-profile-links`](../tests/unit/crm-profile-links.test.ts) (multi-link cells), [`google`](../tests/unit/google.test.ts) (revocation, no token in logs).
- Integration with a fake worksheet: [`crm-sheets.test.ts`](../tests/integration/crm-sheets.test.ts) — duplicates, missing data, moved columns, denied permission (write and read), partial write + restart reconciliation, read-back mismatch, pause/resume, formatting rules and clearing.
- New rows and new worksheets: [`crm-append.test.ts`](../tests/integration/crm-append.test.ts) — append preview and verification, approvals required, crash between write and acknowledgement (no duplicate), uncertain appends, a contact added concurrently, header drift, denied permission, bounded and partial batches, worksheet creation, name collision, uncertain creation and retry.
- End-to-end with the real extension and the mock Google API: [`crm.spec.ts`](../tests/e2e/crm.spec.ts); the Google setup wizard, missing-scope state and diagnostics: [`google-setup.spec.ts`](../tests/e2e/google-setup.spec.ts).
- Wizard state machine, error mapping, tokeninfo verification and the revoke outcome: [`google-setup-wizard.test.ts`](../tests/unit/google-setup-wizard.test.ts); diagnostics model and redacted report: [`diagnostics-model.test.ts`](../tests/unit/diagnostics-model.test.ts).

## Known limitations

- Contacts come from the review queue (imported from a worksheet); new rows are offered only for queued contacts that the target sheet does not contain.
- Appending reads at most 2,000 data rows; larger sheets block appends (updates are unaffected).
- A concurrent edit landing in the target rows between the pre-write read and the write is detected afterwards (conflict), not prevented.
- The mapping editor appears after opening the spreadsheet link (the panel does not keep the spreadsheet ID, so reopening the link is needed to change the mapping of the configured worksheet). ICP segments are still edited as JSON.
- If a background run throws (rather than blocking), the job may stay "running" until the service worker restarts and recovery marks it paused; the error is shown in the panel.
- The sensitive-trait denylist is word-based (English) and cannot catch every phrasing.
- A row that moves between preview and write is reported as a conflict rather than followed to its new position.
- Not verified against the live Google Sheets API. The API shapes above (multi-link cells, chips, `backgroundColorStyle`, formula cells, grid limits, error bodies, `Retry-After`, protected-range text, revoke statuses) are modelled from Google's documentation in fakes and the e2e mock only.
