# Live evidence: Google OAuth validation (#5) and CRM live Sheets test (#76)

Fill-in template for the owner. Copy it **outside the repository** (for example into your evidence folder, `~/bia-smoke-evidence/`), fill it in, review it, then paste the filled copy as a comment: the G rows (and the V rows) on issue #5, the S rows ([CRM live Google Sheets test](#crm-live-google-sheets-test-76), procedure in [LIVE-SHEETS-TEST.md](../LIVE-SHEETS-TEST.md)) on issue #76. Both share the **Run** table. Mock, fake and CI results do not count: this records a real sign-in by the owner with a dedicated test account.

**Never write here:** access or refresh tokens, API keys, client secrets, OAuth client IDs, the extension ID, e-mail addresses, account names, spreadsheet or Drive IDs, sheet URLs, cell contents, screenshots of consent screens that show the account, or local paths. Use the placeholders below. If a field would need any of these, write `withheld`. Exception for the #76 rows: values of the synthetic test table ([`crm-live-test-sheet.tsv`](crm-live-test-sheet.tsv)), such as `ada@example.com` or `C-0003`, are already public and may be quoted.

## Run

| Field | Value |
|---|---|
| Date (UTC, YYYY-MM-DD) | |
| Candidate SHA (`git rev-parse HEAD`) | |
| Settings → About: version / build commit / build date | |
| macOS version / Chrome version | |
| Extension build | unpacked `dist/` from `npm run build` at the candidate SHA |
| Sign-in method (Settings → Google account) | `chrome` (Chrome client) / `webAuthFlow` (Web application client) |
| Google test account | `test-account-A` (dedicated test account; never a personal account) |
| Test spreadsheet | `synthetic-sheet-1` (isolated spreadsheet with synthetic rows only); for #76: `synthetic-crm-sheet` ("BrowserAgent CRM live test (synthetic)", the fixture table only) |
| `npm run smoke:preflight` result | passed / failed (paste only the "Checks" lines; no values are printed) |

## Results

Result is one of `PASS`, `FAIL`, `BLOCKED` (could not be attempted; say why) or `NOT RUN`.

| # | Step | Expected | Observed (no secrets) | Result |
|---|---|---|---|---|
| G1 | Connect Google from the extension (**Settings → Google account → Connect Google (step by step)**, or Data tab → **Connect Google**) | Google's consent screen opens for the extension's OAuth client; no error in the panel | | |
| G2 | Scopes on the consent screen | Only: "See, edit, create and delete all your Google Sheets spreadsheets" (`spreadsheets`). Drive file names (`drive.metadata.readonly`), "files this app created" (`drive.file`) or read-only Drive (`drive.readonly`) appear **only** when you use Browse, Publish or research verification. No full Drive (`drive`), Gmail or other scope | | |
| G3 | Scopes after consent (Google Account → Security → Your connections to third-party apps & services → the extension's entry) | Same list as G2; nothing broader | | |
| G4 | Read-only open of `synthetic-sheet-1` (paste its link in **Data**, pick the worksheet, press **Preview** only; do **not** start a job or sync) | Worksheet names and header row load; nothing is written (the sheet's version history shows no new edit) | | |
| G5 | Disconnect (wizard → **Disconnect**, or Data tab → **Disconnect**) | The extension forgets the token and asks Google to revoke it. The wizard shows whether Google confirmed it ("Disconnected. Google confirmed that the access was revoked." or "… did not confirm …"); the Data tab shows only "Not connected". G7 is the independent check | | |
| G6 | Access after revoke (Preview `synthetic-sheet-1` again without reconnecting) | The extension asks you to connect Google again; no data loads | | |
| G7 | Google Account → third-party connections after revoke | The extension's entry is gone, or lists no remaining access | | |
| G8 | Re-consent (Connect Google again) | The consent screen is shown again with the same scopes as G2; after consent, G4 works again | | |
| G9 | Decline consent once (Connect Google, then **Cancel** on the consent screen) | The panel shows a clear "sign-in cancelled / not connected" state; nothing is stored | | |
| G10 | Smoke harness, Google stage (optional; needs short-lived test tokens, see docs/REAL-SERVICE-CERTIFICATION.md) | `google-scopes-publish`, `google-drive-read-ok`, `google-revoked-token`, `google-scope-insufficient` records are `PASS` | case id → result only | |

## CRM live Google Sheets test (#76)

Procedure, expected values and evidence rules: [LIVE-SHEETS-TEST.md](../LIVE-SHEETS-TEST.md). `<D>` is the UTC date of the test day. Quote only values from the synthetic table.

| # | Step | Expected (short; full text in the runbook) | Observed (no secrets) | Result |
|---|---|---|---|---|
| S1 | `npm run smoke:preflight` | Every *Checks* line `OK`; gate closed; exit 0 | *Checks* lines only | |
| S2 | Settings → About this build | Build commit = candidate SHA, no `-dirty` | | |
| S3 | Create `synthetic-crm-sheet` and import the fixture | 17 headers, 8 contacts; B7 and I8 are `HYPERLINK` formulas; sizes not turned into dates | | |
| S4 | Wizard steps 1–6 | Consent asks for spreadsheets only; Verify: Sheets required yes / granted yes; test open lists the worksheet; no edit in version history | | |
| S5 | Diagnostics → Run checks → Copy redacted report | Google items *Ready*; CRM worksheet *Not configured*; report holds no link, ID, e-mail or title | paste report (artifact 1) | |
| S6 | CRM → Open → Use this worksheet | "The mapping matches this worksheet."; worksheet selected | | |
| S7 | ICP segments: two refused, example accepted | `women-founders: Segments may not target sensitive traits ("women").`; `a: A segment needs a "criteria" list.`; example saved | | |
| S8 | Import from sheet | "8 new, 0 kept."; Fay's link from the `HYPERLINK` target | | |
| S9 | Outcomes and details; three validation messages | Pending 1 · Reviewed 6 · Unavailable 1 · Skipped 0; `email: Invalid email.` and the basis and authorization messages | | |
| S10 | Preview changes | Exactly the runbook's table; row 3 needs "replace existing value"; row 8's website shows "formula kept (conflict)" with no checkbox; row 4 grey ×3, row 5 red ×2 | | |
| S11 | Approve & write (no replacements, colours on) | completed; 8 verified | | |
| S12 | Cell-by-cell check | Runbook table matches; G4/H4/I4 `#E0E0E0`; B5/Q5 `#F4CCCC`; F9 literal `=1+2 RAW check`; I8 still a formula | | |
| S13 | Import and preview again | "0 new, 8 kept."; only row 3 (declined replacement) and row 8 (formula kept); no new row | | |
| S14 | `C-0005` typed in A6, import, preview | "0 new, 8 kept."; Eli keeps "details captured"; nothing new for row 6 | | |
| S15 | Edit D3 between preview and approval | 2 conflict (row 3 edited; row 8 formula kept); G3 still `ben@example.org` | | |
| S16 | Rename O1 between preview and approval | blocked with the header-change reason; Resume blocks again; nothing written | | |
| S17 | Wi-Fi off at Approve, then Resume | blocked "Could not read the sheet before writing. Nothing was written." (or needs reconciliation → reconcile); then 1 verified · 1 conflict; G3 = `ben.new@example.org`; I8 still a formula | | |
| S18 | Delete row 7, preview, add it | "1 contact(s) not written: missing row."; 1 verified · 1 conflict (Gus's formula); new row 9 = C-0006, link, Fay Example, `Not verified: login wall`; no second row after re-preview | | |
| S18A | Renamed tab, grey and red on Hal, login wall, replaced tab | written through the renamed tab; I9 `#E0E0E0`, then B9/Q9 `#F4CCCC` and I9 cleared; login wall: no change; owner bold, fill and rule kept; look-alike copy refused, nothing written | | |
| S19 | Export captures (CSV) | 6 lines; `'=1+2 RAW check` and `'+1 212 555 0101`; file deleted | | |
| S20 | Diagnostics after the syncs | CRM items *Ready*; report holds no link, ID, e-mail or title | paste report (artifact 2) | |
| S21 | Disconnect; CRM import; Google Account permissions | Revoke confirmed (or "not confirmed", then removed by hand); CRM asks to connect; app gone from Google Account | | |
| S22.1 | Optional: Connect while connected, pick the second test account | Chooser shown although connected; Connected as shows the second account | chooser shown while connected: yes/no | |
| S22.2 | CRM tab with the second account connected | "CRM sync is paused: the connected Google account is not the one this CRM is set up for."; Import, Preview and Resume refused; no new edit in version history | CRM paused: yes/no; no edit while paused: yes/no | |
| S22.3 | Connect the first account again, Import from sheet | Import works; nothing discarded | works again on first account: yes/no | |
| S22.4 | Disconnect; Import and Preview; quit Chrome (⌘Q), reopen, repeat; then Connect | Each refused with "Disconnected: press Connect to use Google again."; Connected as empty; no silent sign-in before or after the restart; no edit; works after Connect | no sign-in after Disconnect, before and after restart: yes/no | |
| S-Pause | Pause between batches | `NOT RUN (single batch)`: not feasible with 8 rows | | NOT RUN |

Cleanup done (Delete all CRM data, spreadsheet deleted and removed from Trash, permissions checked, exports deleted): yes / no

## Research verification (#5, #37, #38): account-bound reads and Drive checks

Procedure: [REAL-SERVICE-CERTIFICATION V1–V3](../REAL-SERVICE-CERTIFICATION.md#account-bound-verification-and-drive-checks-live-steps). Test project, test Drive folder and test register only. Status words, counts, seconds and yes/no only.

| # | Step | Expected (short) | Observed (no secrets) | Result |
|---|---|---|---|---|
| V1 | One pass per check (Stage A on the test project) | Each delivery verified with text; Drive check line `full` on the first check | | |
| V2 | Changes feed as a hint (4 idle checks, then one new document; then Verify Drive) | `hint` on idle checks, `full` at the latest on the 5th; the new document verified only after its content is read; never marked missing or timed out by a hint | modes per check; seconds upload → verified | |
| V3 | Wrong-account hold (project bound to test account A, connect B; then A, Recheck) | Sign-in hold with the "reconnect the original account" message; nothing verified, missing or timed out; verifies after reconnecting A | hold shown: yes/no; reconnect message: yes/no; verifies after reconnect: yes/no | |

## Notes

- Limitations or deviations (for example: Chrome client not configured, so only the Web client was tested):
- Follow-up issues opened for any `FAIL` (one issue per failing step, with only the fields above):
- Reviewer (who checked that this copy holds no secrets):

Status of this record: owner-run live evidence. It certifies only the steps marked `PASS`, for the candidate SHA and date above.
