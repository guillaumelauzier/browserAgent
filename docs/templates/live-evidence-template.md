# Live evidence: Google OAuth validation (#5)

Fill-in template for the owner. Copy it **outside the repository** (for example into your evidence folder, `~/bia-smoke-evidence/`), fill it in, review it, then paste the filled copy as a comment on issue #5. Mock, fake and CI results do not count: this records a real sign-in by the owner with a dedicated test account.

**Never write here:** access or refresh tokens, API keys, client secrets, OAuth client IDs, the extension ID, e-mail addresses, account names, spreadsheet or Drive IDs, sheet URLs, cell contents, screenshots of consent screens that show the account, or local paths. Use the placeholders below. If a field would need any of these, write `withheld`.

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
| Test spreadsheet | `synthetic-sheet-1` (isolated spreadsheet with synthetic rows only) |
| `npm run smoke:preflight` result | passed / failed (paste only the "Checks" lines; no values are printed) |

## Results

Result is one of `PASS`, `FAIL`, `BLOCKED` (could not be attempted; say why) or `NOT RUN`.

| # | Step | Expected | Observed (no secrets) | Result |
|---|---|---|---|---|
| G1 | Connect Google from the extension (Data tab → **Connect Google**, or the connection wizard once available) | Google's consent screen opens for the extension's OAuth client; no error in the panel | | |
| G2 | Scopes on the consent screen | Only: "See, edit, create and delete all your Google Sheets spreadsheets" (`spreadsheets`). Drive file names (`drive.metadata.readonly`), "files this app created" (`drive.file`) or read-only Drive (`drive.readonly`) appear **only** when you use Browse, Publish or research verification. No full Drive (`drive`), Gmail or other scope | | |
| G3 | Scopes after consent (Google Account → Security → Your connections to third-party apps & services → the extension's entry) | Same list as G2; nothing broader | | |
| G4 | Read-only open of `synthetic-sheet-1` (paste its link in **Data**, pick the worksheet, press **Preview** only; do **not** start a job or sync) | Worksheet names and header row load; nothing is written (the sheet's version history shows no new edit) | | |
| G5 | Disconnect (Data tab → **Disconnect**) | Panel shows "Not connected". The extension forgets the token and asks Google to revoke it; the panel does not yet show whether Google confirmed the revoke, so G7 is the check | | |
| G6 | Access after revoke (Preview `synthetic-sheet-1` again without reconnecting) | The extension asks you to connect Google again; no data loads | | |
| G7 | Google Account → third-party connections after revoke | The extension's entry is gone, or lists no remaining access | | |
| G8 | Re-consent (Connect Google again) | The consent screen is shown again with the same scopes as G2; after consent, G4 works again | | |
| G9 | Decline consent once (Connect Google, then **Cancel** on the consent screen) | The panel shows a clear "sign-in cancelled / not connected" state; nothing is stored | | |
| G10 | Smoke harness, Google stage (optional; needs short-lived test tokens, see docs/REAL-SERVICE-CERTIFICATION.md) | `google-scopes-publish`, `google-drive-read-ok`, `google-revoked-token`, `google-scope-insufficient` records are `PASS` | case id → result only | |

## Notes

- Limitations or deviations (for example: Chrome client not configured, so only the Web client was tested):
- Follow-up issues opened for any `FAIL` (one issue per failing step, with only the fields above):
- Reviewer (who checked that this copy holds no secrets):

Status of this record: owner-run live evidence. It certifies only the steps marked `PASS`, for the candidate SHA and date above.
