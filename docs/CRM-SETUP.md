# CRM setup guide (owner)

Status: **procedure**. Every button, label and message below was checked against the code on `main`; the Google Cloud console steps and the flow against a real spreadsheet have **not** been run live. The flow is tested with synthetic fixtures, a fake worksheet and a mock Google API only. Before using the CRM on real contacts, run the [live Google Sheets test](LIVE-SHEETS-TEST.md) on a dedicated spreadsheet with made-up contacts.

This guide is the owner's path from a fresh install to a first approved sync, in order. The engineering reference (rules, safeguards, tests) is [CRM.md](CRM.md); this guide links to it instead of repeating it. Installing and updating the extension: [FIRST-RUN.md](FIRST-RUN.md) and [UPDATING.md](UPDATING.md).

In short: you connect Google once, point the CRM at one worksheet, check the column mapping, import the rows into a review queue, review manually or use the one-time selection in step 9 where permitted, then preview, approve and write. Nothing is written to the sheet until you approve it, field by field.

## 1. Before you start

- **The extension, built from a git clone and loaded unpacked** from the clone's `dist/` folder ([FIRST-RUN.md](FIRST-RUN.md), [DEVELOPMENT.md](DEVELOPMENT.md)). **Settings → About this build** should show a commit, not `unknown`.
- **Keep that folder where it is.** An unpacked extension's ID is derived from the folder path. Moving or renaming the clone, or loading a second copy, gives a new extension ID, a new Google redirect URI and empty storage ([UPDATING.md](UPDATING.md#the-one-rule-same-folder-never-remove)).
- **A Google account** that owns the spreadsheet, or has edit access to it.
- **A Google Cloud project** you control, for the OAuth client (step 2). No billing is needed for the Sheets API at this volume.
- **Your CRM spreadsheet.** Until you have run the [live test](LIVE-SHEETS-TEST.md), use only a test spreadsheet with made-up contacts.
- **Your processing basis.** For every contact whose details you save, the CRM asks you to record a basis (consent, legitimate interest, contract or other documented) and to confirm you are authorized. The extension records your decision; it does not make it ([CRM.md](CRM.md#data-processing-basis)).

## 2. Create the Google OAuth client (Google Cloud console)

The wizard in step 3 shows the two values you need here, each with a **Copy** button. Open it first (**Settings → Google account → Connect Google (step by step)**, then **Continue**) and keep it open beside the console.

A default build (`npm run build` without `BIA_GOOGLE_CLIENT_ID`) signs in through a **Web application** client:

1. In the Google Cloud console, create or pick a project.
2. **APIs & Services → Library:** enable the **Google Sheets API**. Enable the **Google Drive API** too if you want "Browse my sheets" on the Data tab; the CRM does not need it.
3. **OAuth consent screen** (in newer consoles: **Google Auth Platform**, pages *Branding* and *Audience*). Choose *External* unless your account is in a Workspace organization. While the app is in *Testing*, add your own Google account under **Test users**; other accounts cannot sign in.
4. **Credentials → Create credentials → OAuth client ID**, type **Web application**. Under **Authorized redirect URIs**, add the URI from the wizard's **Configure sign-in** step (its **Copy** button, test id `wizard-redirect-url`). It has the form `https://<extension-id>.chromiumapp.org/`. No JavaScript origin is needed.
5. Copy the **client ID** (it ends in `.apps.googleusercontent.com`). It is not a secret, but keep it out of GitHub, issues and screenshots.

If you build with `BIA_GOOGLE_CLIENT_ID=… npm run build`, the build uses a **Chrome extension** client instead, and the wizard shows "This build signs in with Chrome's Google account integration" with this installation's **extension ID** to copy into that client's *Item ID*. Export the same variable for every rebuild ([UPDATING.md](UPDATING.md#google-sign-in-what-must-stay-stable)).

**The redirect URI and the extension ID belong to this folder on this computer.** After a move, a re-clone elsewhere or another computer, the wizard shows a new value: add it to the client in Google Cloud, or sign-in fails with *Sign-in rejected*.

## 3. Connect Google (setup wizard)

Open **Settings → Google account → Connect Google (step by step)**, or **Set up Google** on the CRM tab (shown while Google is not ready). The wizard resumes at the first step not yet done.

| Step | What you do | What you should see |
|---|---|---|
| 1. What is requested | Read, then **Continue**. | The access scopes (table below): *Google Sheets (read and write your spreadsheets)*, needed for any sheet access, *Drive file names (browse, read-only)*, only for "Browse my sheets", and your account's e-mail address (optional), to show which account is connected. |
| 2. Configure sign-in | Paste the client ID into **OAuth client ID**, then **Save client ID**. | The step completes. A wrong value gives *Invalid client ID*. |
| 3. Allow Google access | **Allow Google access**, then accept Chrome's prompt. | Chrome asks for Google sign-in and three hosts: `sheets.googleapis.com`, `www.googleapis.com`, `oauth2.googleapis.com`. |
| 4. Connect | **Connect Google**, then pick your account in Google's account chooser and allow access. | Google always shows its account chooser first (web sign-in). The consent screen asks for your spreadsheets and your e-mail address. If Google warns that the app is unverified, that is expected for your own client in *Testing*. |
| 5. Verify access | **Check access**. | A table of access *Required* / *Granted*. *Google Sheets (read and write your spreadsheets)* must read `yes` / `yes`. |
| 6. Test a spreadsheet (optional) | Paste a spreadsheet link, then **Open read-only**, or **Skip**. | The spreadsheet title and its worksheet names. Nothing is written. |
| Done | **Go to CRM**, **Open diagnostics** or **Disconnect**. | "Google is connected and spreadsheet access is verified." and "Connected as" with the address of the account you picked. |

### Scopes requested

| Scope | Google classification | Requested | Needed for | If not granted |
|---|---|---|---|---|
| `https://www.googleapis.com/auth/spreadsheets` | Sensitive | Every sign-in | Any spreadsheet access (CRM, table jobs) | CRM and sheet access fail with *Missing scope* |
| `https://www.googleapis.com/auth/drive.metadata.readonly` | Restricted | Only on **Browse my sheets** | Listing spreadsheet names | Paste links instead |
| `openid` | Non-sensitive | Every sign-in | Which account is connected | Account shown as *unknown*; nothing else changes |
| `email` (Google reports it as `…/auth/userinfo.email`) | Non-sensitive | Every sign-in | Showing "Connected as …" and keeping each account's CRM settings separate | Account shown as *unknown*; nothing else changes |

The research loop adds its own read-only Drive scopes only when you connect Drive on the Loop page ([RESEARCH-LOOP.md](RESEARCH-LOOP.md)). Verify access lists `openid` and the e-mail scope with *Required* `no`: they never block the setup.

### Which account is connected, and switching accounts

- **Settings → Google account** and the wizard's last step show **Connected as** with the address of the connected account. If you did not allow the e-mail address, they show "account unknown" instead, and everything else works as before.
- The address is read once per new sign-in from Google's `tokeninfo` endpoint (on `oauth2.googleapis.com`, already one of the three allowed hosts). It is kept next to the access token in Chrome's session memory on this computer only, and forgotten on **Disconnect** or when Chrome closes. It is never written to logs, the audit log, diagnostics reports, exports or error messages.
- **Web sign-in (default build):** **Connect Google** always opens Google's account chooser, even when you are already connected, so you can switch accounts there.
- **Chrome sign-in (build with `BIA_GOOGLE_CLIENT_ID`):** Chrome always uses the Google account of the current Chrome profile; there is no chooser. To use another account, open a Chrome profile signed in to it.
- **The CRM belongs to one account.** The first worksheet you choose binds the CRM configuration to the connected account. Only an opaque account ID (a hash of Google's account number) is stored with it, never the address. If you later connect a *different* account, CRM sync pauses: nothing is read from or written to the sheet, and the CRM tab says "CRM sync is paused: the connected Google account is not the one this CRM is set up for." Either reconnect the original account, or click **Use the connected account for the CRM** and confirm. Confirming keeps your review queue and captures, and discards sync previews prepared with the other account. It is refused while a write made with the other account is unconfirmed: reconnect that account and check the sheet (reconcile) first, or delete all CRM data.
- **A CRM configured before this version** has no account yet. Once the connected account is known, CRM sync pauses until you confirm it once with the same button.

### Account isolation: verified behaviour (fixture tests, not live)

These results come from fixture tests with two synthetic accounts (`synthetic-a@example.test`, `synthetic-b@example.test`), a fake token strategy and fake `chrome.identity`, a fake `tokeninfo` lookup and a fake `fetch` ([tests/unit/google-account-isolation.test.ts](../tests/unit/google-account-isolation.test.ts), with [google-account.test.ts](../tests/unit/google-account.test.ts) and [google-account-privacy.test.ts](../tests/unit/google-account-privacy.test.ts)). Nothing in them talks to Google. They are **not** live certification; the live steps are in [LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md) (S22).

| Behaviour | Result (fixture) |
|---|---|
| **Connect** shows Google's account chooser on every web sign-in, also when already connected (`prompt=select_account`); renewals are silent (`prompt=none`). Chrome sign-in has no chooser (see above). | Verified |
| The address is in Settings and the wizard only. Logs, integration call records, error messages, local (disk) storage, diagnostics, audit entries and the CSV export never hold it, across sign-in, switch, a 401 and a hold. | Verified |
| After **Disconnect** and **Connect** as another account, no token of the first account is served or kept; a renewal of the first account still in progress is discarded and its waiters are told to connect again. | Verified |
| Identical reads in flight are shared only between requests with the same token: a read of account A never answers a request of account B, and nothing is cached once it ends. | Verified |
| A token rejected with 401 is dropped and renewed **once**, silently; a second 401 is reported as "connect again". | Verified |
| **Fixed in this change:** a silent renewal, or the renewal after a 401, that comes back as *another* account (or an account that cannot be identified) is no longer accepted. Google work stops with "Google renewed access for a different account. Reconnect Google (Data tab) and choose the account to use." until you connect again. Before, the new account was taken silently. | Verified |
| **Fixed in this change:** once the CRM is bound, every CRM request to Google, retries included, is sent only with a token of the bound account (`accountBoundTokens`). A switch between the CRM's own check and the request, or during a retry wait, is refused with `account_mismatch`, and nothing is sent. Before, a retry after a switch could go out as the other account. | Verified |
| **Fixed in this change:** creating a CRM worksheet checks the account before each of its requests (list, create, read back), and refuses with `account_mismatch` when the account changed since it started. | Verified |
| **Changed in this change (owner decision 2026-12-20):** after **Disconnect**, nothing signs in to Google again until you press **Connect**. Every Google request (silent renewal, the renewal after a 401, CRM, Data tab, research publication and verification reads, the spreadsheet check) stops with "Disconnected: press Connect to use Google again." and sends nothing to Google, also when Google did not confirm the revocation. This survives a service-worker restart and closing Chrome. A cancelled Connect leaves it disconnected. Connect as another account then follows the rules above (the CRM bound to the first account pauses). Before, a background request could sign in again silently when Google allowed it. | Verified |
| CRM import, preview, run, resume, reconcile and worksheet reads are refused with `account_mismatch` before any request while another account is connected; local pause and discard still work. | Verified (existing tests) |
| Project verification (delivery check, receipt recheck, register gate) of a project bound to an account answers `account_mismatch` / reason `auth` with no Drive or Sheets read when another or an unknown account is connected. | Verified |
| The opaque account ID is `gacct-` + the first 24 hex characters of SHA-256 over a fixed label and Google's user ID (`sub`); without `sub`, over the lower-cased address. Same account, same ID, after a worker restart and after a new sign-in; never the address. The label is fixed, not a per-device secret, so the ID is stable across devices and reinstalls. | Verified |

Known limits (not changed here):

- The Data tab and research publication use the plain token source: a request retried during a disconnect-and-reconnect as another account could be sent as the new account. (Since #276, the research verification read ports of a project bound to an account, including the Drive changes feed, use `accountBoundTokens` with that account; since #278, a read refused for the bound account is a sign-in hold (`auth`, "reconnect the original account"), not a generic error. Fixture-tested only.)
- The account a renewal returns is remembered in memory and in Chrome's session storage only. After Chrome closes, the next sign-in starts fresh, and the CRM and project bindings catch a different account.

The access token lives only in Chrome's session memory. It is forgotten when Chrome closes and when the extension is reloaded or updated, so connect again after a restart (step 4; the earlier steps stay done).

**Disconnect** forgets the token, asks Google to revoke it, and says which happened. Until you press **Connect** again, nothing signs in to Google, not even in the background or after closing Chrome: Google work stops with "Disconnected: press Connect to use Google again." (owner decision 2026-12-20). Only a "disconnected" yes/no flag is kept on this computer for this; no address, account ID or token.

- "Disconnected. Google confirmed that the access was revoked."
- "Disconnected on this computer, but Google did not confirm the revocation. …" Remove the app yourself at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
- "Nothing to revoke: no Google access was held. Disconnected."

Wizard errors always show a fixed title and fix, never Google's own text:

| Title | Meaning and fix |
|---|---|
| Not signed in | Connect your Google account (step 4), then retry. |
| Sign-in rejected | Google did not complete or rejected the sign-in. Click Connect again. If it keeps failing, check the client ID, the redirect URI registered in Google Cloud, and that your account is a test user on the consent screen. |
| Missing scope | Spreadsheet access was not granted. Disconnect, connect again and allow access to your Google Sheets on the consent screen. |
| API disabled | Enable the Google Sheets API (and the Drive API to browse files) in the project of your OAuth client. |
| Quota exceeded / Rate limited | Wait, then retry. |
| Protected range | Part of the worksheet is protected; ask the spreadsheet owner for edit access to those cells. |
| No access / Not found | The spreadsheet is not shared with the account you connected, or the link is wrong. Copy the link again from the address bar. |
| Bad request / Google unavailable / Unexpected error | Retry. If it persists, open Diagnostics and copy the redacted report. |
| Permission not granted | Chrome did not grant Google access. Click "Allow Google access" again and accept the prompt. |
| Invalid client ID | Paste the client ID that ends in `.apps.googleusercontent.com`. |
| Sign-in not configured | Save an OAuth client ID in step 2 first. |
| Not a spreadsheet link | Paste a Google Sheets link (it contains `/spreadsheets/d/`). |

## 4. Check Diagnostics

**Settings → Diagnostics → Open diagnostics.** Opening the page reads local state only. **Run checks** also asks Google which access the sign-in carries (one read-only call). Nothing is written.

Before the first sync you want *Ready* on **Build identity**, **Google connection**, **Google access scopes** (after **Run checks**), **Optional permissions** and **Privacy guards**. **CRM worksheet and mapping** reads *Not configured* until step 6. **Model provider** may read *Not configured*: the CRM does not need a model. Each item that is not *Ready* shows a one-line *Fix*, and Google items have an **Open Google setup** button.

**Copy redacted report** copies a plain-text summary built only from fixed text, statuses and numbers (no spreadsheet IDs or titles, links, e-mail addresses, client IDs, tokens or contact data). This report is the evidence to attach to an issue. Read it before you paste it anywhere. More detail: [CRM.md](CRM.md#diagnostics).

## 5. Prepare the spreadsheet

The CRM reads one header row and maps each field to a column by its header text. These headers are recognized automatically:

| Field (panel name) | Default header | Also recognized | Written by the extension? |
|---|---|---|---|
| CRM ID (`crmId`) | `CRM ID` | ID, Contact ID, Record ID | Only in a new row it adds |
| LinkedIn profile (`profileUrl`) | `LinkedIn` | LinkedIn URL, LinkedIn profile, Profile, Profile URL, Profile link | Only in a new row it adds |
| Name, Company, Role (`name`, `company`, `role`) | `Name`, `Company`, `Role` | Full name, Organization, Employer, Title, Job title, Position… | Yes, when you capture and approve a value |
| Professional location (`location`) | `Location` | City, Professional location | Yes, as above |
| Business email, Business phone, Website (`email`, `phone`, `website`) | `Business email`, `Business phone`, `Website` | Email, Work email, Phone, Work phone, URL, Site… | Yes, as above |
| Industry, Company size, Investment focus (ICP inputs) | `Industry`, `Company size`, `Investment focus` | Sector, Size, Employees, Headcount, Focus, Thesis | **Never**: read only, for ICP |
| Company stage, Professional needs, Working languages, Decision context, Objections, Goals (ICP inputs, optional) | not mapped | `Company stage`, `Needs`, `Languages`, `Decision context`, `Objections`, `Goals` | **Never**: read only, for per-project ICPs |
| ICP tags, ICP rationale (`icpTags`, `icpRationale`) | `ICP tags`, `ICP rationale` | ICP, Segments, Rationale | Yes, when you approve |
| Source, Last verified, Review status (`source`, `lastVerified`, `reviewStatus`) | `Source`, `Last verified`, `Review status` | Verified, Verified on, Status | Yes, when you approve |

Header names are matched without regard to case or extra spaces. A field with no column stays unmapped: it is neither read nor written.

**Stable identity.** Each contact is identified by its **CRM ID** when the row has one, otherwise by its normalized LinkedIn profile link (`https://www.linkedin.com/in/<name>`). Row numbers are never used as identity, so sorting or inserting rows is safe between syncs. At least one of the two columns must be mapped.

- The extension never invents a CRM ID and never fills one into an existing row. Use your own IDs (for example `C-0001`), unique per row.
- A row with neither a CRM ID nor a valid profile link is reported and skipped.
- If a row without a CRM ID gets one later, the next **Import from sheet** recognizes the same contact by its profile link and moves everything saved for it (details, colours, pending syncs) to the new ID.
- Two rows with the same CRM ID or the same profile are reported as duplicates and never written.

**Profile links.** The CRM reads the link target of the cell first, then its text: a pasted URL, a link inserted with ⌘K, a smart chip, or `=HYPERLINK("https://www.linkedin.com/in/…","label")` all work. Links are normalized (https, `www.`, lowercase name, no tracking parameters or trailing `/details/…` paths). A company page, a search result or any non-LinkedIn link is rejected as a profile.

**Formulas.** A cell holding a formula is never treated as empty, even when it shows nothing, and it is never greyed. The CRM **never replaces a formula** in a mapped column, whatever you approve: the preview shows it as *formula kept (conflict)*, and the sync reports that row as a conflict when nothing else is written to it. If the cell should hold a value instead, change it yourself in the sheet. Formulas in columns the CRM does not map are never read for writing and never touched.

## 6. Choose the spreadsheet, worksheet and column mapping

On the **CRM** tab, card **CRM sheet**:

1. Paste the spreadsheet link into **Spreadsheet link**, then **Open**. The worksheet in the link (`#gid=…`) is preselected.
2. Pick the **Worksheet**. Change the **Header row** number (1–100, default 1) if your headers are not in row 1, then **Read headers**.
3. Check the mapping list: one selector per field, or **— not mapped —**. The panel proposes a mapping from the headers it found; you can change any of it.
   - "The mapping matches this worksheet." means you can continue.
   - Otherwise it lists problems, and **Use this worksheet** stays disabled:
     - "Map a CRM ID column or a LinkedIn profile column."
     - `Header "X" (key) was not found.`: rename the column in the sheet or pick another header.
     - `Header "X" (key) appears more than once.`: two columns share the header; rename one.
     - `Header "X" is mapped to two fields.`: pick a different header for one of them.
4. **Use this worksheet.** The background reads the header row again and refuses a mapping that does not match ("This worksheet does not match the mapping: …").

Or type a name into **Or create a new worksheet…** and click **Create worksheet**. This adds a worksheet with the mapped header row in the same spreadsheet. An existing name is refused and nothing is overwritten.

Switching to **another** worksheet clears the review queue, ICP inputs, pending syncs and colour records of the previous one. It is refused while a sync is running ("A sync is running. Pause it first, then switch worksheets.") or while a write is unconfirmed ("… Check the sheet (reconcile) before switching worksheets."). The panel does not keep the spreadsheet ID, so to change the mapping later, open the link again.

## 7. ICP segments and retention

Expand **Mapping, ICP segments and retention**.

**Keep captured details (days)**: 1–3650, default 90. Captured details older than this are deleted locally the next time the CRM opens.

**ICP segments and projects (JSON)**: your own segments, as JSON. Each segment has an `id`, a `label` (the text written to **ICP tags**) and a list of `criteria`. A criterion names:

- a `dimension`: one of `role`, `industry`, `seniority`, `companySize`, `geography`, `investmentFocus`;
- an `attribute` of the contact to look at: one of `role`, `company`, `location`, `industry`, `companySize`, `investmentFocus`;
- a `match`: `{"anyOf": [keywords]}`, whole-word and accent-insensitive, or `{"range": {"min": n, "max": n}}`, for `companySize` only. A size such as "51-200 employees" counts as its first number.

Optional fields: `weight` (0–10, default 1) per criterion, and `minMatches` per segment (default: every criterion must match).

Synthetic example:

```json
{
  "segments": [
    {
      "id": "climate-investors",
      "label": "Climate investors",
      "criteria": [
        { "dimension": "industry", "attribute": "industry", "match": { "anyOf": ["venture capital", "private equity"] } },
        { "dimension": "investmentFocus", "attribute": "investmentFocus", "match": { "anyOf": ["climate", "energy"] } }
      ]
    },
    {
      "id": "data-leaders",
      "label": "Data leaders",
      "criteria": [
        { "dimension": "role", "attribute": "role", "match": { "anyOf": ["head of data", "chief data officer"] } },
        { "dimension": "companySize", "attribute": "companySize", "match": { "range": { "min": 50, "max": 1000 } } }
      ]
    }
  ]
}
```

Click **Save settings**. Segmentation is deterministic (no model is involved) and uses the row's Role, Company, Location, Industry, Company size and Investment focus, plus the role, company and location you capture. A contact gets every matching label in **ICP tags**. **ICP rationale** explains it, for example `Climate investors (100%) — matched industry contains "venture capital", investment focus contains "climate"`. When data is missing it says so (`Climate investors: unknown — … — missing investment focus`) and never guesses. With no segments, the ICP columns are left alone.

### Per-project ICPs

Add `"version": 2` and a `projects` list to describe one ideal customer per project. Segments you already saved keep working as before.

```json
{
  "version": 2,
  "segments": [],
  "projects": [
    {
      "id": "invoice-automation",
      "label": "Invoice automation",
      "include": [
        { "attribute": "role", "match": { "anyOf": ["cfo", "directeur financier"] }, "weight": 2 },
        { "attribute": "needs", "match": { "anyOf": ["invoice automation", "accounts payable"] }, "weight": 3 },
        { "attribute": "companySize", "match": { "range": { "min": 20, "max": 500 } } }
      ],
      "exclude": [{ "attribute": "objections", "match": { "anyOf": ["budget frozen"] } }],
      "thresholds": { "match": 0.8, "minCoverage": 0.5 },
      "audience": { "roles": ["Finance leads"], "goals": ["Fewer late payments"] }
    }
  ]
}
```

- `attribute`: `role`, `company`, `location`, `industry`, `companySize`, `investmentFocus`, `companyStage`, `needs`, `languages`, `decisionContext`, `objections` or `goals`. The last six are read from your sheet once you map a column to them; until then they are missing.
- `thresholds.match`: the share of the weight that must match (default 1). `thresholds.minCoverage`: below this share of known evidence the answer is `unknown` (default 0).
- `audience`: who the project's pages are for. It is never used to score a contact.

Open a contact and expand **ICP fit** to see `match`, `weak`, `conflict` or `unknown` with the reasons, and to set your own assessment. Yours stays until you choose **Use the rules**. Details: [CRM.md](CRM.md#per-project-icps-339).

Validation messages (shown as `<segment id>: <message>`; nothing is saved while any remains):

| Message | Meaning |
|---|---|
| The ICP segments are not valid JSON. | A syntax error: a missing comma, quote or bracket. |
| The ICP segments must be an object with a "segments" list. | The top level must be `{ "segments": [ … ] }`. |
| A segment needs a "criteria" list. / A segment needs at least one criterion. | Add at least one criterion. |
| A criterion needs "match" with "anyOf" (keywords) or "range". | Each criterion needs one of the two matchers. |
| Segment id must be letters, digits, - or _. / Duplicate segment id. | Fix the `id`. |
| Label must be 1–80 characters. / Keywords must be 1–80 characters. | Shorten the text, or fill in an empty one. |
| Unknown dimension "…". / Unknown attribute "…". | Use one of the names listed above. |
| Ranges apply to company size only. / A range needs min or max. / Range min is above max. | Fix the range. |
| Weight must be in (0, 10]. / minMatches must be between 1 and the number of criteria. | Fix the number. |
| Criteria may not use a stand-in for a sensitive trait ("…"). / Criteria may not contain personal contact values (…). | Remove wording such as a graduation year, "native speaker" or an address. The list is not complete: check your own wording too. |
| Unknown field "…". / Projects need "version": 2. / Duplicate id or label. | Fix the JSON. A project and a segment cannot share an `id` or `label`. |
| Segments may not target sensitive traits ("…"). / Criteria may not target sensitive traits ("…"). | Labels and keywords about age, gender, ethnicity, religion, health, sexual orientation, political or union affiliation, family status or nationality are refused. Use professional criteria only. |

## 8. Import the review queue

Card **Review queue → Import from sheet** reads the rows (read-only). The notice reads, for example, "8 new, 0 kept." or "… 1 row(s) need attention (no identity, invalid profile url, duplicate)." The counts line shows **Pending**, **Reviewed**, **Unavailable** and **Skipped**. A row with a bad profile link shows `link: <reason>`, for example `link: not a profile link (/in/<name>)`.

Import again whenever the sheet changes. Contacts already in the queue keep their status and saved details. Each contact shows a badge: `pending`, `reviewed`, `unavailable` or `skipped`.

## 9. Review contact details

### Selected worksheet rows (opt-in)

Use the [selected profile review](CRM.md#selected-profile-review-76-draft) only when authorized and permitted by the provider. Keep the browser signed in and import the queue. Check that URL, email and phone resolve to separate columns. In **Mapping, ICP segments and retention**, optionally enter your project criteria and save. For example, these two fictional projects look for professional keywords in loaded profile sections and the mapped role.

```json
{"segments":[
  {"id":"example-a","label":"Example A","criteria":[{"dimension":"role","attribute":"role","match":{"anyOf":["art director","illustrator"]}}]},
  {"id":"example-b","label":"Example B","criteria":[{"dimension":"role","attribute":"role","match":{"anyOf":["set designer","technical director"]}}]}
]}
```

Enter the intended row numbers under **Selected LinkedIn rows**, inspect the targets and confirm your basis. Choose **Read and preview**. Inspect matches and missing fields. Choose individual fills or **Select all empty field fills**, review the automatic grey markers and click **Approve & write**. By default only the source receives data. If the preview stops, check access and the affected row. Use manual review for unsupported layouts.

### Optional project distribution

Enter up to 100 exact project tab titles separated by commas in **Project worksheets** before confirming the selected rows. Write `Tab = Segment` when the ICP segment has another name than the tab. **Remember these worksheets** keeps the list for this spreadsheet. Each tab must be in the same workbook. A preview is limited to 5,000 contact placements across all selected tabs. Row 1 must contain **Source row**, **URL**, **ICP fit** and **Reviewed**, once each, in columns A to Z. **Email Address** and **Phone** are found by name. If they are missing, the two columns after **Reviewed** must be free, and the first approved match adds the headers.

Use **Project destinations → Assessment worksheets** to save or clear the list for manual review and capture, then use **Preview changes**. This path uses the source sheet and owner-entered details and opens no profile. The preview shows each source and destination row and the numeric worksheet ID. A recorded **Strong candidate** qualifies. Other recorded assessments and an explicit current owner decision to hold the contact back prevent routing. If the assessment is empty or the profile is new, the ICP segment with the tab's title, or the one you named, qualifies. The same profile can qualify for several tabs. Contacts that are held back, conflict with the worksheet or match no tab are listed and not written. Review and approve the fills once. The extension checks the source before committing the project batch. If the response is lost, choose **Check the sheet** to verify the result without sending the batch again.

### Chromium test setup

Run `npm ci` and `npx playwright install chromium` in a development checkout. If the Playwright CDN is unavailable on macOS (Apple Silicon or Intel) or Linux x64, run `node scripts/install-crm-chromium.mjs` with curl and unzip installed. It uses the pinned Chrome for Testing and headless shell archives from Google, checks the versions and preserves existing installs. It does not install OS libraries. Use a runner that permits Chromium's process singleton socket.

Run `npm run test:e2e -- tests/e2e/crm`. The panel tests load an unpacked extension with synthetic providers. The independent DOM tests use headless shell. Passing those alone does not certify the extension.

### Manual review

General agents, workflows and table jobs cannot open or inspect these profiles. For manual review, follow these steps.

1. Click **Open profile**. It is a plain link that opens a new tab; you look at the page yourself, signed in or not, as you choose.
2. Back in the panel, click the contact's name. Under **What did you see when you opened the profile?**, choose:
   - **Contact info found**: you saw details you may keep. Status: *Reviewed: contact info recorded*.
   - **No contact info available**: the profile shows none. Status: *Reviewed: no contact info available*, with optional **grey** cells (step 12).
   - **Profile unavailable / deleted (confirmed)**: the profile does not exist any more. You must then click **Confirm: profile unavailable**. Status: *Profile unavailable (confirmed)*, with optional **red** cells.
   - **Login wall**, **Rate limited**, **Permission error** or **Temporary error** (each *not verified*): you could not see the profile. The contact stays pending, the status reads *Not verified: login wall* (and so on), and nothing is coloured. After an earlier confirmed result, such a visit only adds a "Last visit" note; the confirmed result and its colour stay.
3. **Record outcome.** **Skip** marks the contact skipped (status *Skipped*). **Reopen** puts it back to pending and withdraws the recorded result: its status, date and colour are no longer proposed. What an earlier sync already wrote stays in the sheet until you record a new result and sync.

Always respect provider restrictions. Do not bypass a login, challenge or rate limit.

## 10. Capture contact details

In the same review card, under **Professional contact details**, type only what you saw and are authorized to keep: **Name**, **Company**, **Role**, **Professional location**, **Business email**, **Business phone**, **Website**. No other field is accepted.

- **Paste text you copied (optional)**: paste text you copied yourself. The panel offers **Use …** buttons for e-mail addresses, phone numbers and websites found in it; nothing is saved until you pick one. LinkedIn links, dates, times and year ranges are never offered.
- **Source**: *manual entry*, *manual paste* (set when you use a suggestion) or *authorized import*.
- **Processing basis (your decision)**: *consent*, *legitimate interest*, *contract* or *other documented*.
- Turn on **I am authorized to process these professional details**, then **Save details**.

Validation (the value is refused with `<field>: Invalid <field>.` and nothing is saved):

- **Business email**: `name@example.com`, with a top-level domain of at least two letters. `mailto:` is removed and the domain is lowercased.
- **Business phone**: 7 to 15 digits, an optional leading `+`, spaces, `( ) . -`, and an optional extension (`ext. 12`, `x12`, `#12`). Your formatting is kept as typed.
- **Website**: http or https only, no user name or password in the link, and a host with a dot. `example.com` becomes `https://example.com/`.
- **Other fields**: up to 200 characters. Control characters are removed and repeated spaces collapsed.
- Missing basis: "Record the processing basis before saving." Missing confirmation: "Confirm you are authorized to process these details."

Saved details are filled in the next time you open the contact. Saving again keeps what is shown; **a box you empty is removed** from the saved details. A blank box never clears a value in the sheet: the CRM only proposes values, it never deletes a cell's content.

## 11. Preview, approve and write

Card **Sync to sheet → Preview changes** builds a dry run. Nothing is written yet. Status: **awaiting approval**.

- Each row with something to change shows **Row N**, then one line per field: `key: "before" → "after"`, with a checkbox. Keys are the field names (`email`, `phone`, `reviewStatus`, `lastVerified`, `icpTags`, …).
- An empty cell is a **fill**. A cell that already holds a value you typed is an **overwrite**: it also shows **replace existing value**, which you must tick, or the change is not written. *Review status* and *Last verified* are the extension's own columns and only need the first tick. A formula cell shows **formula kept (conflict)** with nothing to tick: it is never replaced.
- **Formatting:** lists the colours the sync would apply or clear (for example `email grey, phone grey, website grey`). Colours are written only if **Apply review colours** is on.
- **New row (not in the sheet) — add it**: a queued contact that is no longer in the sheet, offered as a new row below the last one. Its CRM ID and profile link are always written (they identify the row); tick every other field you want.
- "N contact(s) not written: duplicate, missing row." lists contacts that are skipped.
- **Approve & write** runs the sync in the background, 25 rows per batch. **Discard** drops the preview.

What is written for a reviewed contact: the fields you captured, **Source** (`manual entry 2026-12-20`: the source and the capture date), **Last verified** (the date of a conclusive outcome), **Review status** and, with segments, **ICP tags** and **ICP rationale**. Dates are UTC (`YYYY-MM-DD`). Every value is written as **literal text** (`RAW`): a value starting with `=` is stored as text and never runs as a formula.

During the write, before each batch, the CRM:

1. reads the header row again: any moved, renamed or missing mapped column **blocks** the sync with nothing written;
2. reads each target row again: a row changed since the preview is a **conflict** and is skipped;
3. saves its intent, writes, reads the values back and marks each row.

The results line counts **verified**, **conflict**, **not applied**, **failed**, **uncertain** and **skipped** (a previewed row with no approved change). A finished sync reads **completed**. Preview again at any time: values already written show as unchanged and are not proposed again.

## 12. Review colours: grey and red

With **Apply review colours** on, the CRM sets only cell backgrounds:

- **Grey `#E0E0E0`**: on the **Business email**, **Business phone** and **Website** cells that are empty (no value, no link, no formula) when you recorded **No contact info available**. It means "checked; none available", not "not yet checked".
- **Red `#F4CCCC`**: on the **LinkedIn** and **Review status** cells when you **confirmed** the profile is unavailable or deleted.
- **Never** for a login wall, rate limit, permission error or temporary error.

The CRM remembers every colour it applied and the colour the cell had before. When a later confirmed review no longer calls for that colour, it restores your earlier colour, and it leaves alone any cell you recoloured yourself. A colour for a newly added row is applied on the next sync.

## 13. Pause, resume, discard and reconcile

| Status | Meaning | What you can do |
|---|---|---|
| running | Writing in the background. The panel follows it every half second. | **Pause** (shows "Pausing after this batch…"; takes effect between batches). |
| paused | Stopped between batches by you, or after Chrome or the extension restarted mid-run. | **Resume** continues where it stopped. **Discard** stops for good: rows already written stay, nothing else is written. |
| blocked | Google refused, the sheet could not be read, or the columns changed. Nothing was written for the blocked batch. The reason is shown after the status. | Fix the cause, then **Resume**. After a column change, Resume blocks again: **Discard**, fix the mapping or the sheet, then **Preview changes**. |
| needs reconciliation | A write may or may not have reached Google (timeout, network loss, Google error 5xx). | **Check the sheet (reconcile)**: it reads the rows back and marks each one verified, not applied (offered again in the next preview) or conflict. Nothing is ever resent blindly. |
| completed / cancelled | Finished, or discarded. | **Preview changes** for the next round. |

Only one sync runs at a time. While it runs, **Preview changes** and **Delete all CRM data** are disabled, and the background refuses a second start. A sync is never restarted on its own after Chrome or the extension restarts.

## 14. Messages and what to do

Messages from Google are mapped to fixed text; Google's own error text is never shown or stored.

| Message (excerpt) | Cause | Fix |
|---|---|---|
| Paste a Google Sheets link (docs.google.com/spreadsheets/d/…). | Not a spreadsheet link. | Copy the link from the spreadsheet's address bar. |
| Connect your Google account … / Your Google session expired … / Connect your Google account first. | No valid sign-in (after a Chrome restart, an extension reload or Disconnect). | **Set up Google** on the CRM tab → **Connect Google**. |
| Disconnected: press Connect to use Google again. | You pressed **Disconnect**; nothing signs in to Google until you connect again. | **Set up Google** on the CRM tab → **Connect Google**. |
| Google rejected the sign-in. Reconnect Google … | The token was revoked or expired. | Connect again. |
| Google access does not include your spreadsheets. … | The spreadsheets scope was not granted. | Disconnect, connect again, and allow spreadsheet access. |
| The Google Sheets API is not enabled for the Google Cloud project of this sign-in. … | The API is off in the client's project. | Enable the Google Sheets API (step 2). |
| Google denied access to this spreadsheet. … / Google denied write access to this sheet. Nothing was written. | The connected account cannot read or edit the spreadsheet. | Share it with that account with edit access. |
| Part of this worksheet is protected. … | A protected range covers the target cells. | Remove the protection or get edit access to it. |
| Spreadsheet not found, or you do not have access to it. / Worksheet not found in this spreadsheet. / The worksheet "…" no longer exists. | Wrong link, or the spreadsheet or worksheet was deleted. | Check the link; choose the worksheet again. |
| Google Sheets is limiting requests. Wait about N seconds … / The Google Sheets quota is used up. … | Rate limit or quota. | Wait, then Resume or retry. |
| Google Sheets did not respond in time. / Cannot reach Google. … / Google Sheets is temporarily unavailable. … | Network or Google outage. | Retry when online. A sync becomes **blocked** (before a write) or **needs reconciliation** (during a write). |
| Choose the CRM spreadsheet and worksheet first. | No worksheet configured. | Step 6. |
| The sheet does not match the mapping: … | A mapped header changed since you chose the worksheet. | Open the link again, fix the mapping, **Use this worksheet**. |
| The CRM worksheet's columns changed since this preview: … Check the column mapping, then Preview again. | Header drift between preview and write. Nothing was written. | Restore the header, or fix the mapping, then **Discard** and **Preview changes**. |
| Could not read the sheet before writing. Nothing was written. | The pre-write read failed (often offline). | **Resume** once online. |
| The write was refused (kind). Nothing was written. / Formatting was refused (kind); values written so far are verified. | Google refused the request. | Fix the cause (see *kind*), then **Resume**. |
| The sheet has more rows than the CRM reads (5000); new rows were not added. | The CRM reads the first 5,000 data rows. | Updates to those rows still work; add new rows by hand. |
| The CRM worksheet changed since this preview; nothing was written. Preview again. | You switched worksheets after the preview. | **Preview changes** again. |
| A sync is running. Pause it first, then … | The action would collide with the running sync. | **Pause**, then retry. |
| A write to the current worksheet is unconfirmed. Check the sheet (reconcile) before switching worksheets. | An uncertain write is open. | **Check the sheet (reconcile)** first. |
| Confirm that the profile is unavailable or deleted before recording it. | "Profile unavailable" without the confirmation step. | Use **Confirm: profile unavailable**. |
| The CRM only talks to the Google Sheets API. | The built-in endpoint guard refused a request (should never happen in a normal build). | Stop using the CRM and report it with the Diagnostics report. |

## 15. What stays local and what is sent to Google

| Data | Where it is kept | Sent to Google? |
|---|---|---|
| OAuth client ID, CRM configuration (spreadsheet and worksheet reference, mapping, segments, retention, opaque account ID) | `chrome.storage.local` on this computer | Only the spreadsheet and worksheet references, as part of each Sheets request |
| Connected account's e-mail address | Chrome session memory only, next to the access token; shown in Settings and the wizard; never logged, audited, exported or put in a diagnostics report | Read from Google (`tokeninfo`), never sent anywhere |
| Access token | Chrome session memory only; never on disk, never shown | Only to Google, with each request |
| Review queue, outcomes, captured details, ICP inputs, pending syncs, colour records | `chrome.storage.local` (one key, `crm`); never `chrome.storage.sync` | Only the values you approve, written to your sheet |
| Audit log of CRM writes | Local; counts and outcomes only (no values, contact IDs, links or spreadsheet IDs) | No |
| Diagnostics report | Built when you click **Copy redacted report**; copied to your clipboard | No |

Network traffic from the CRM goes only to the Google Sheets API (`sheets.googleapis.com`); sign-in uses Google's OAuth endpoints. Nothing goes to LinkedIn, to a model provider or to the developers. The side panel never receives the spreadsheet ID from the background: it shows only titles. Every error a CRM request returns to the panel is redacted (e-mail addresses, phone numbers, profile links, IDs and secrets are masked). Details: [CRM.md](CRM.md#access-controls-and-local-only-settings).

## 16. Your data

Card **Your data**:

- **Export captures (CSV)**: your captured details with source, date and basis. A value that starts with `=`, `+`, `-` or `@` gets a leading `'` so a spreadsheet program does not run it as a formula. There is no import. Keep the file out of the repository.
- **Delete this contact's local data**: the contact's queue entry, details, ICP inputs, colour records and its entries in stored syncs.
- **Delete all CRM data**: everything, configuration included. Both deletions are refused while a sync is running. Neither changes the spreadsheet: the sheet is your record.

## 17. Known limitations

See [CRM.md](CRM.md#known-limitations). The ones you will notice most:

- **Not verified against the live Google Sheets API** until the [live test](LIVE-SHEETS-TEST.md) is run and its evidence posted on #76.
- ICP segments and projects are edited as JSON.
- A panel reopened during a sync follows it again, but if a run ends while the panel is closed, open the CRM tab to see the result.
- Rows sorted or moved between preview and write are reported as conflicts, not followed.
