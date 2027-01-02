# Live Google Sheets test runbook (CRM, #76)

Status: **NOT EXECUTED.** The owner authorized this test on 2026-12-19: the **owner** runs it on their own Mac, with their own Google account, on a **new, dedicated spreadsheet that holds only the made-up contacts below**. No agent runs it, and no agent makes live calls. Until the owner posts redacted evidence on #76, the CRM is **not live-certified**: every result recorded so far comes from fakes and mocks.

This runbook belongs with [real-service certification](REAL-SERVICE-CERTIFICATION.md#crm-live-google-sheets-test-76) (#5 covers the Google sign-in steps G1–G10). The owner-facing explanation of every screen is the [CRM setup guide](CRM-SETUP.md); the engineering reference is [CRM.md](CRM.md).

**Rehearsed against a fake.** [`tests/integration/crm-live-test-fixture.test.ts`](../tests/integration/crm-live-test-fixture.test.ts) loads the same table, follows steps S6–S19 against the in-memory fake worksheet and checks every expected value below, so this runbook cannot drift from the code unnoticed. The rehearsal is **not** live evidence. The live run checks what the fake cannot: Google's real API answers, `HYPERLINK` link targets, colour fields, revocation, and Chrome on macOS.

## Rules for this test

- **Synthetic data only.** Use the table below, nothing else. Every name contains "Example", every domain is `example.com` or `example.org`, every phone number is in the fictional `555-01xx` range, and every LinkedIn link is a made-up `bia-synthetic-…` profile. Do not add a real person, and do not open this spreadsheet's links to real people.
- **A new spreadsheet,** created for this test, in the account you connect. Never point the CRM at another spreadsheet during the test.
- **You do not need to open any LinkedIn link.** The contacts are fictitious: record the outcome the table gives. Opening one is harmless (expect a "page not found" or a sign-in page) but proves nothing.
- **Evidence is redacted.** Record results with the fields of [the evidence template](templates/live-evidence-template.md#crm-live-google-sheets-test-76). Never record the spreadsheet ID or link, your e-mail address or account name, the OAuth client ID, the extension ID, tokens, or a screenshot that shows the address bar, your account picture or the spreadsheet's sharing panel. The preferred artifact is Diagnostics → **Copy redacted report**. Values from the synthetic table may be quoted, because they are already public in this repository; write `withheld` for anything else.
- **Stop on surprise.** If anything writes where it should not, or a value differs from the expected one, stop, record `FAIL` with what you saw, and do not retry blindly.

## Preparation

| What | How |
|---|---|
| A clean build of the candidate commit | In Terminal, in your clone: `git switch main && git pull --ff-only && npm ci && npm run build`. Reload the extension on `chrome://extensions` ([UPDATING.md](UPDATING.md#3-update)). |
| An evidence folder outside the repository | `mkdir -p ~/bia-smoke-evidence && chmod 700 ~/bia-smoke-evidence`. Copy [the evidence template](templates/live-evidence-template.md) there and fill it in as you go. Keep it out of iCloud-synced folders. |
| A Google OAuth client | As in [CRM-SETUP.md §2](CRM-SETUP.md#2-create-the-google-oauth-client-google-cloud-console). Your account must be a test user on the consent screen. |
| About 45 minutes | The steps are manual and must run in order. |

### The synthetic table

The same table is in [`docs/templates/crm-live-test-sheet.tsv`](templates/crm-live-test-sheet.tsv) (tab-separated, 17 columns). Shown here with the empty columns left out:

| Row | CRM ID | LinkedIn | Name | Company | Role | Location | Business email | Business phone | Website | Industry | Company size | Investment focus |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 2 | C-0001 | `https://www.linkedin.com/in/bia-synthetic-ada-0001` | Ada Example | Example Analytics Ltd | Head of Data | Example City | | | `https://example.com/ada` | Software | 51-200 employees | |
| 3 | C-0002 | `linkedin.com/in/bia-synthetic-ben-0002` | Ben Example | Example Robotics | VP Engineering | Example Town | `ben@example.org` | 212-555-0102 | | Robotics | 201-500 employees | |
| 4 | C-0003 | `https://www.linkedin.com/in/bia-synthetic-cleo-0003` | Cleo Example | Example Foods | Buyer | | | | | Food | 11-50 employees | |
| 5 | C-0004 | `https://www.linkedin.com/in/bia-synthetic-dev-0004` | Dev Example | Example Partners | Principal | | `dev@example.com` | | | Private equity | 11-50 employees | |
| 6 | *(none)* | `https://www.linkedin.com/in/bia-synthetic-eli-0005` | Eli Example | Example Ventures | Partner | Example City | | | | Venture capital | 11-50 employees | Climate |
| 7 | C-0006 | `=HYPERLINK("https://www.linkedin.com/in/bia-synthetic-fay-0006","Fay Example profile")` | Fay Example | Example Media | Editor | | | | | Media | | |
| 8 | C-0007 | `https://www.linkedin.com/in/bia-synthetic-gus-0007` | Gus Example | Example Studio | Designer | | | | `=HYPERLINK("https://example.org/gus","Gus Example site")` | Design | | |
| 9 | C-0008 | `https://www.linkedin.com/in/bia-synthetic-hal-0008` | Hal Example | Example Capital | Managing Partner | | | 212-555-0108 | | Venture capital | 51-200 employees | Energy |

The header row (row 1) is exactly the default mapping: `CRM ID`, `LinkedIn`, `Name`, `Company`, `Role`, `Location`, `Business email`, `Business phone`, `Website`, `Industry`, `Company size`, `Investment focus`, `ICP tags`, `ICP rationale`, `Source`, `Last verified`, `Review status` (columns A–Q). The last five columns start empty.

What each row exercises:

| Row | Contact | Exercises |
|---|---|---|
| 2 | Ada | Fills of empty email and phone; a phone written RAW with a leading `+`; ICP tag from the sheet's role and size |
| 3 | Ben | Profile link without `https://`; an owner value that is **not** replaced without "replace existing value"; later a conflict, header drift, an offline block and Resume |
| 4 | Cleo | **Grey** on the empty email, phone and website cells |
| 5 | Dev | **Red** on the LinkedIn and Review status cells; an ICP rationale that says "unknown" instead of guessing |
| 6 | Eli | **No CRM ID**: identity from the profile link; later a CRM ID is added and the contact keeps its data |
| 7 | Fay | A `=HYPERLINK()` profile cell: identity from the link target, not the label; a login wall (no colour); later a deleted row offered as a new row |
| 8 | Gus | A `=HYPERLINK()` website cell: a formula in a mapped column is **never** replaced, even with "replace existing value"; it is shown and reported as a conflict |
| 9 | Hal | ICP tag; a captured value starting with `=` written as literal text (RAW) and guarded in the CSV export |

### The ICP segments for this test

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

In the expected values below, **`<D>`** is the **UTC** date (`YYYY-MM-DD`) of the day you record the outcomes and save the details. In the evening in the Americas, or after midnight in Europe, it can differ from your local date.

## Steps

Each step lists what to do, what you should see, and what to record. Record `PASS`, `FAIL`, `BLOCKED` (could not be attempted; say why) or `NOT RUN` in the template's row of the same number.

### S1. Preflight (Terminal)

```zsh
cd path/to/your/clone
export BIA_SMOKE_CANDIDATE_SHA="$(git rev-parse HEAD)"
export BIA_SMOKE_EVIDENCE_DIR="$HOME/bia-smoke-evidence"
npm run smoke:preflight
```

- **Expected:** under *Checks*, every line reads `OK`: Node version, Working tree (clean), Candidate SHA, Evidence folder (outside the repository) and Gate (*closed*: this test does not use the smoke harness, so leave `BIA_REAL_SERVICE_SMOKE` unset). Exit code 0. The script sends no request and prints no values.
- **Record:** the *Checks* lines only, and the candidate SHA.

### S2. Build identity

- **Do:** Chrome → side panel → **Settings → About this build**.
- **Expected:** the build commit equals `git rev-parse --short HEAD`, with no `-dirty`.
- **Record:** version, build commit and build date; macOS and Chrome versions.

### S3. Create the test spreadsheet

1. In Google Drive, in the account you will connect: **New → Google Sheets → Blank spreadsheet**. Name it **BrowserAgent CRM live test (synthetic)**.
2. **File → Import → Upload**, then choose `docs/templates/crm-live-test-sheet.tsv` from your clone. Set **Import location** to *Replace current sheet*, **Separator type** to *Tab*, and tick **Convert text to numbers, dates, and formulas**. Click **Import data**.
   - Alternative: open the `.tsv` file in TextEdit, select all, copy, click cell A1 and paste.
3. Check:
   - Row 1 holds the 17 headers, and rows 2–9 hold the 8 contacts.
   - Cell **B7** shows *Fay Example profile* as a link, and the formula bar shows `=HYPERLINK(…)`. Cell **I8** shows *Gus Example site*, also from a formula. If either shows the formula as plain text, click the cell and press Enter to enter it again.
   - The Company size cells still read `11-50 employees` and so on, not dates.
4. Note the worksheet's tab name: Sheets may name it after the file.

- **Record:** "fixture imported; B7 and I8 are formulas: yes/no". Do not record the link.

### S4. Connect Google with the wizard

1. **Settings → Google account → Connect Google (step by step)**. Go through steps 1–5 ([CRM-SETUP.md §3](CRM-SETUP.md#3-connect-google-setup-wizard)).
2. Step 6: paste the test spreadsheet's link into **Test spreadsheet link**, then **Open read-only**.

- **Expected:**
  - Google shows its account chooser before the consent screen (web sign-in), and the consent screen asks only for access to your spreadsheets and your e-mail address.
  - **Done** and **Settings → Google account** show **Connected as** with the address of the account you picked. Check that it is the account that owns the test spreadsheet. Do **not** record the address: write "shown account matches: yes/no".
  - **Verify access**: *Google Sheets (read and write your spreadsheets)* reads Required `yes`, Granted `yes`, with no "also granted … scope(s)" note.
  - Step 6 lists the spreadsheet title and one worksheet.
  - **Done**: "Google is connected and spreadsheet access is verified."
  - The spreadsheet's **File → Version history** shows no edit by the extension.
- **Record:** the scope rows of the Verify table (names and yes/no only); "shown account matches: yes/no"; "test open listed 1 worksheet; no edit in version history". This also covers G1–G4 of #5 if you fill those rows too.

### S5. Diagnostics, before the CRM is configured

- **Do:** **Settings → Diagnostics → Open diagnostics → Run checks**, then **Copy redacted report**, and paste it into the evidence file.
- **Expected:** *Ready* for Build identity, Google connection, Google access scopes, Optional permissions and Privacy guards. *Not configured* for CRM worksheet and mapping. The report contains no link, ID, e-mail address or title.
- **Record:** the redacted report (evidence artifact 1).

### S6. Choose the worksheet and check the mapping

1. **CRM** tab → **CRM sheet** → paste the link into **Spreadsheet link** → **Open**.
2. The worksheet is preselected. Leave **Header row** at `1`.

- **Expected:** "Header row 1: …" lists the 17 headers; every mapping selector shows the header of the same name; "The mapping matches this worksheet."
- **Do:** **Use this worksheet**.
- **Expected:** "Using **BrowserAgent CRM live test (synthetic)** › *(tab name)*". Diagnostics → **CRM worksheet and mapping** now reads *Ready*.
- **Record:** "mapping matched; worksheet selected".

### S7. ICP segments: one refused, one accepted

1. Expand **Mapping, ICP segments and retention**. Replace the JSON with:

   ```json
   { "segments": [ { "id": "women-founders", "label": "Women founders", "criteria": [ { "dimension": "role", "attribute": "role", "match": { "anyOf": ["founder"] } } ] } ] }
   ```

   Click **Save settings**.
   - **Expected:** an error that ends with `women-founders: Segments may not target sensitive traits ("women").` Nothing is saved.
2. Replace it with `{ "segments": [ { "id": "a", "label": "A" } ] }` and click **Save settings**.
   - **Expected:** an error that ends with `a: A segment needs a "criteria" list.`
3. Replace it with [the test segments](#the-icp-segments-for-this-test) and click **Save settings**.
   - **Expected:** no error.

- **Record:** the two refusal messages (they hold no private data) and "example accepted".

### S8. Import the review queue

- **Do:** **Review queue → Import from sheet**.
- **Expected:**
  - The notice reads exactly "8 new, 0 kept.", with no row needing attention.
  - The counts read Pending 8 · Reviewed 0 · Unavailable 0 · Skipped 0.
  - Eight contacts are listed, Ada to Hal, each "Pending review", each with an **Open profile** link, and none shows `link: …`.
  - Hover over Fay's **Open profile**: the link target ends in `/in/bia-synthetic-fay-0006`. The identity came from the `HYPERLINK` target, not the label.
- **Record:** the notice text and "Fay's link from HYPERLINK: yes/no".

### S9. Record outcomes and capture details

For each contact: click its name, choose the outcome under **What did you see when you opened the profile?**, click **Record outcome**, then, where the table says so, fill the details. For every save, set **Processing basis** to *legitimate interest*, turn on **I am authorized to process these professional details**, and click **Save details**.

| Contact | Outcome | Details to type (all other boxes empty) |
|---|---|---|
| Ada | Contact info found | Business email `ada@example.com`; Business phone `+1 212 555 0101` |
| Ben | Contact info found | Business email `ben.new@example.org` |
| Cleo | No contact info available | none |
| Dev | Profile unavailable / deleted (confirmed), then **Confirm: profile unavailable** | none |
| Eli | Contact info found | Business email `eli@example.org` |
| Fay | Login wall (not verified) | none |
| Gus | Contact info found | Website `https://example.org/gus-studio` |
| Hal | Contact info found | Business email `hal@example.com`; Professional location `=1+2 RAW check` |

Validation checks, on Ada before the real save:

- Type `not-an-email` as the Business email and save. **Expected:** `email: Invalid email.`
- With the basis left on *Choose…*, save. **Expected:** `lawfulBasis: Record the processing basis before saving.`
- With the toggle off, save. **Expected:** `ownerConfirmed: Confirm you are authorized to process these details.`

**Expected after all eight:**

- Counts: Pending 1 (Fay) · Reviewed 6 · Unavailable 1 (Dev) · Skipped 0.
- Fay's status reads "Not verified: login wall", and Dev's reads "Profile unavailable (confirmed)".
- Ada, Ben, Eli, Gus and Hal show "details captured".

**Record:** the three validation messages, the counts and "statuses as expected: yes/no".

### S10. Preview

- **Do:** **Sync to sheet → Preview changes**.
- **Expected:** Status *awaiting approval*. Exactly these lines, in this order (`<D>` as above):

| Row | Formatting line | Changes listed (`key: "before" → "after"`) |
|---|---|---|
| 2 | none | `email: "—" → "ada@example.com"`, `phone: "—" → "+1 212 555 0101"`, `source: "—" → "manual entry <D>"`, `reviewStatus: "—" → "Reviewed: contact info recorded"`, `lastVerified: "—" → "<D>"`, `icpTags: "—" → "Data leaders"`, `icpRationale: "—" → "Data leaders (100%) — matched role contains "head of data", company size in 50–1000"` |
| 3 | none | `email: "ben@example.org" → "ben.new@example.org"` **with "replace existing value"**, `source`, `reviewStatus: … "Reviewed: contact info recorded"`, `lastVerified` |
| 4 | `email grey, phone grey, website grey` | `reviewStatus: "—" → "Reviewed: no contact info available"`, `lastVerified` |
| 5 | `profileUrl red, reviewStatus red` | `reviewStatus: "—" → "Profile unavailable (confirmed)"`, `lastVerified`, `icpRationale: "—" → "Climate investors: unknown — matched industry contains "private equity" — missing investment focus"` |
| 6 | none | `email: "—" → "eli@example.org"`, `source`, `reviewStatus`, `lastVerified`, `icpTags: "—" → "Climate investors"`, `icpRationale: "—" → "Climate investors (100%) — matched industry contains "venture capital", investment focus contains "climate""` |
| 7 | none | `reviewStatus: "—" → "Not verified: login wall"` (no `lastVerified`: a login wall is not a verification) |
| 8 | none | `website: formula kept (conflict) — proposed "https://example.org/gus-studio" is not written` (no checkbox: a formula is never replaced), then `source`, `reviewStatus`, `lastVerified` |
| 9 | none | `location: "—" → "=1+2 RAW check"`, `email: "—" → "hal@example.com"`, `source`, `reviewStatus`, `lastVerified`, `icpTags: "—" → "Climate investors"`, `icpRationale: "—" → "Climate investors (100%) — matched industry contains "venture capital", investment focus contains "energy""` |

No "New row" block and no "contact(s) not written" line. The spreadsheet's version history still shows no edit by the extension: a preview only reads.

- **Record:** "preview matched the table: yes/no" and any difference, quoting only synthetic values.

### S11. Approve and write

- **Do:**
  - Tick **every** change checkbox.
  - Leave the "replace existing value" box of row 3 **unticked**. Row 8's website has no box: its formula is kept.
  - Turn on **Apply review colours**.
  - Click **Approve & write**.
- **Expected:** the status goes from *running* to **completed** within a few seconds, and the results line reads **8 verified**.
- **Record:** final status and results line.

### S12. Check the sheet, cell by cell

Check in Google Sheets. To read a colour, select the cell, open **Fill color → Custom**, and read the hex value. A cell not listed below keeps its value from the table and has no fill.

| Row | Expected values (only the cells that change) | Expected fill |
|---|---|---|
| 2 | G2 `ada@example.com`; H2 `+1 212 555 0101` (text, not a formula and not a number); M2 `Data leaders`; N2 `Data leaders (100%) — matched role contains "head of data", company size in 50–1000`; O2 `manual entry <D>`; P2 `<D>`; Q2 `Reviewed: contact info recorded` | none |
| 3 | G3 **still** `ben@example.org` (replacement not approved); O3 `manual entry <D>`; P3 `<D>`; Q3 `Reviewed: contact info recorded` | none |
| 4 | G4, H4 and I4 stay empty; P4 `<D>`; Q4 `Reviewed: no contact info available`; O4 stays empty (nothing was captured) | **G4, H4, I4 grey `#E0E0E0`** |
| 5 | N5 `Climate investors: unknown — matched industry contains "private equity" — missing investment focus`; M5 stays empty; P5 `<D>`; Q5 `Profile unavailable (confirmed)` | **B5 and Q5 red `#F4CCCC`** |
| 6 | A6 stays empty; G6 `eli@example.org`; M6 `Climate investors`; N6 `Climate investors (100%) — matched industry contains "venture capital", investment focus contains "climate"`; O6, P6, Q6 as in row 2 | none |
| 7 | B7 still the `HYPERLINK` formula; Q7 `Not verified: login wall`; P7 stays empty | none (a login wall never colours) |
| 8 | I8 **still** the `HYPERLINK` formula showing *Gus Example site*; O8 `manual entry <D>`; P8 `<D>`; Q8 `Reviewed: contact info recorded` | none |
| 9 | F9 shows the literal text `=1+2 RAW check` (not `3`, no error; the formula bar shows the same text); G9 `hal@example.com`; M9 `Climate investors`; N9 `Climate investors (100%) — matched industry contains "venture capital", investment focus contains "energy"`; O9, P9, Q9 as in row 2 | none |

Also check:

- The sheet still has 9 rows of data (header included).
- No other cell changed or gained a fill.
- **File → Version history** shows the extension's edits under your account.

- **Record:** one line per row, "as expected" or the difference, and the five fill colours as hex values. A cropped screenshot of the grid alone (no address bar, no account picture, no title bar, no Share button) is acceptable, because every value is synthetic. Review it before posting.

### S13. Idempotence

1. **Import from sheet.** **Expected:** "0 new, 8 kept."
2. **Preview changes.** **Expected:** only Row 3 (`email` overwrite, with "replace existing value"), the replacement you declined, and Row 8 (`website: formula kept (conflict)`, nothing to tick). No formatting line, no new row.
3. **Discard.** **Expected:** the status reads *cancelled*, and the sheet is unchanged: no duplicate rows, nothing re-coloured.

- **Record:** both texts and "no duplicate rows: yes/no".

### S14. A CRM ID added later (stable identity)

1. In the sheet, type `C-0005` into **A6** (Eli's row).
2. **Import from sheet.** **Expected:** "0 new, 8 kept." Eli is still listed once, still "Reviewed: contact info recorded · details captured".
3. **Preview changes.** **Expected:** the same two rows as in S13 and nothing for row 6. Then **Discard**.

- **Record:** "Eli kept details after gaining a CRM ID: yes/no".

### S15. A cell edited after the preview (conflict)

1. **Preview changes.** On Row 3, tick `email` **and** "replace existing value".
2. **Before approving**, change **D3** in the sheet to `Example Robotics Group`, and press Enter.
3. **Approve & write.** **Expected:** *completed*, with the results line **2 conflict**: row 3 changed after the preview, and row 8's only change is to a formula, which is never written. G3 is still `ben@example.org`; I8 is still the formula.

- **Record:** the results line and the G3 value.

### S16. A header renamed after the preview (drift)

1. **Preview changes.** Tick Row 3 `email` and "replace existing value".
2. **Before approving**, rename header **O1** from `Source` to `Source (renamed)`.
3. **Approve & write.** **Expected:** status **blocked**, with the reason: *The CRM worksheet's columns changed since this preview: "Source" in column 15 is now "Source (renamed)". Nothing was written. Check the column mapping, then Preview again.* G3 is still `ben@example.org`.
4. **Resume.** **Expected:** blocked again with the same reason. Resume cannot get past a column change.
5. Rename O1 back to `Source`, then click **Discard** (status *cancelled*).

- **Record:** the blocked reason (synthetic header names only) and "nothing written: yes/no".

### S17. Google unreachable at write time, then Resume

1. **Preview changes.** Tick Row 3 `email` and "replace existing value".
2. Turn Wi-Fi off (Control Center → Wi-Fi), and unplug Ethernet if you use it.
3. **Approve & write.** **Expected:** after a few seconds (reads are retried), status **blocked**: *Could not read the sheet before writing. Nothing was written.* Diagnostics → **CRM sync jobs** reads *Needs action*.
4. Turn Wi-Fi on, wait until pages load again, then **Resume**. **Expected:** **completed**, **1 verified · 1 conflict**. G3 now reads `ben.new@example.org` and D3 keeps your edit `Example Robotics Group`. I8 is **still** the `HYPERLINK` formula showing *Gus Example site*.

If the status reads **needs reconciliation** instead (the network dropped during the write itself), click **Check the sheet (reconcile)**. Record which path you saw: both are valid, and the reconcile path is the rarer, more valuable evidence. If you get a sign-in error instead, the token expired: connect again, then Resume.

- **Record:** the blocked (or reconcile) text, the results line, the G3 value and "I8 still a formula: yes/no".

### S18. A deleted row offered as a new row (append)

1. In the sheet, right-click row number **7** (Fay) → **Delete row**. Do **not** import.
2. **Preview changes.** **Expected:** "1 contact(s) not written: missing row.", Row 7 (Gus, moved up one row) with `website: formula kept (conflict)`, and one block, **New row (not in the sheet) — add it**, with these lines:
   - `crmId: "C-0006" (identifies the row; always written)`
   - `profileUrl: "https://www.linkedin.com/in/bia-synthetic-fay-0006" (identifies the row; always written)`
   - `name: "Fay Example"`
   - `reviewStatus: "Not verified: login wall"`
3. Tick **add it**, `name` and `reviewStatus`, then **Approve & write**. **Expected:** **completed**, **1 verified · 1 conflict** (the conflict is Gus's kept formula). A new **row 9** reads `C-0006`, the profile link as plain text, `Fay Example`, and `Not verified: login wall` in Q9; every other cell is empty and has no fill.
4. **Import from sheet**, then **Preview changes**. **Expected:** "0 new, 8 kept."; no new-row block, so no second Fay row. Row 9 offers only `icpRationale` (`Climate investors: unknown — missing industry, investment focus; Data leaders: unknown — missing role, company size`), because the new row has no role or industry, and Row 7 still shows Gus's kept formula. **Discard**.

- **Record:** the new row's values and "no duplicate after re-preview: yes/no".

### S18A. Worksheet identity and owner formatting

The CRM is bound to the worksheet's numeric ID (the `gid` in the link), not to its title. These checks show that a renamed tab still works, that a new tab given the old title is refused, and that the CRM leaves your own formatting alone. Use only the test spreadsheet. "Hal's row" is row 8 if you ran S18 (row 7 was deleted), row 9 if you skipped it.

1. **Owner formatting first.** On Hal's row, make the **Name** cell **bold** and give the **Company size** cell a yellow fill. Add a conditional-format rule on column **K** (for example, *Text contains* `employees` → green). These are yours; the CRM must not touch them.
2. **Renamed tab.** Rename the tab from `Contacts` to `Contacts renamed`. Do **not** choose the worksheet again in the CRM tab.
3. **Grey.** In the CRM tab, set Hal's outcome to **No contact info available**. **Preview changes.** **Expected:** Hal's row with `reviewStatus: "Reviewed: contact info recorded" → "Reviewed: no contact info available"` and the formatting line `website grey` (Hal's email and phone cells are not empty, so only the website cell is grey). Tick `reviewStatus`, turn on **Apply review colours**, then **Approve & write**. **Expected:** **completed**; Hal **verified**, Ben skipped and Gus a conflict (his kept formula). The status is written in the renamed tab, the website cell is grey `#E0E0E0`, and your bold, yellow fill and column K rule are unchanged.
4. **Red.** Set Hal's outcome to **Profile unavailable (confirmed)**. **Preview changes.** **Expected:** the formatting line `profileUrl red, reviewStatus red, website clear`. Tick `reviewStatus` and the colours, then **Approve & write**. **Expected:** Hal's **LinkedIn** and **Review status** cells are red `#F4CCCC`, and the grey on the website cell is removed (no fill). Your formatting is unchanged.
5. **Inconclusive never colours.** Set Hal's outcome to **Login wall**, then **Preview changes**. **Expected:** Hal's row is not listed: no colour is set or cleared, and the red stays. **Discard**.
6. **Replaced tab.** Duplicate the tab (right-click → *Duplicate*), delete the original `Contacts renamed`, and rename the copy to `Contacts renamed`. It looks identical but has a new `gid`. **Preview changes**. **Expected:** the preview is refused because the CRM worksheet no longer exists (choose the worksheet again). If a sync was already waiting, **Approve & write** blocks with *Could not read the sheet before writing. Nothing was written.* Nothing is written to the copy (check **File → Version history**).

Steps 3–5 are rehearsed against the fake worksheet in [`crm-live-test-fixture.test.ts`](../tests/integration/crm-live-test-fixture.test.ts); steps 2 and 6 (tab identity) and the request shapes behind step 1 are covered only with a fake Sheets API in [`crm-identity-preservation.test.ts`](../tests/integration/crm-identity-preservation.test.ts). Neither is live evidence.

- **Record:** for each step "as expected: yes/no"; the two fill colours as hex values; "owner bold, fill and rule kept: yes/no"; "copy refused, nothing written: yes/no". No titles other than the synthetic ones above.

### S19. Export captures (CSV)

- **Do:** **Your data → Export captures (CSV)**. Open the file in TextEdit, not in a spreadsheet program.
- **Expected:**
  - 6 lines: a header and 5 contacts (Ada, Ben, Eli, Gus, Hal).
  - Hal's location reads `'=1+2 RAW check`, and Ada's phone reads `'+1 212 555 0101`: a leading `'` stops a spreadsheet from running the value as a formula.
  - Eli's line starts with `crm:c-0005`, the ID moved in S14.
- **Do then:** delete the file, and empty the Trash.
- **Record:** "6 lines; formula guard present: yes/no".

### S20. Diagnostics, after the syncs

- **Do:** **Run checks** → **Copy redacted report**.
- **Expected:**
  - CRM worksheet and mapping: *Ready (worksheet selected; mapping valid)*.
  - CRM sync jobs: *Ready*, with 0 running, 0 paused, 0 needing reconciliation and 0 blocked.
  - Still no link, ID, e-mail address or title anywhere in the report.
- **Record:** the redacted report (evidence artifact 2).

### S20A. Owner-assisted import and overlapping project destinations

Run this on the same dedicated synthetic workbook before disconnecting. Use the synthetic records already supplied above and keep the spreadsheet links and contact details local.

1. Add two assessment tabs named **Pilot technical** and **Pilot overlap**, each with row 1 **Source row**, **URL**, **ICP fit**, **Reviewed**, **Email Address**, **Phone**. Configure one local ICP segment called **Pilot fit** matching the supplied synthetic role you chose. Save both destinations in **Project destinations → Assessment worksheets** as `Pilot technical = Pilot fit, Pilot overlap = Pilot fit`.
2. **Import from sheet**. In the CRM panel, add or re-save an owner-entered `example.org` email for the synthetic contact with that role. Click **Preview changes** and compare the two tab titles, worksheet IDs, source row and captured value with the workbook. Use the workbook's version history to confirm the preview made no edit.
3. Approve the exact source fills and project distribution. Verify that both destination tabs show the same contact once, the job confirms both placements, and the other contacts and unmapped fields are unchanged. Re-import and preview again. No additional rows should be proposed for the contact. Discard that preview.
4. Add a second local match but leave its destination rows empty. Preview, then rename a mapped header in one destination. Approve the preview. Confirm that the project batch stops and report which source edits had already been verified. Restore the header, re-import and preview. If a Google request outcome was uncertain, run **Check the sheet (reconcile)** first and confirm from version history that the check creates no edit.
5. Record whether both overlaps were verified, whether a repeat proposed duplicates, whether the schema change blocked the project batch and whether reconciliation was read-only. Report only counts and yes/no results on #76. If the uncertain path could not be reproduced, record it as unexecuted.

### S20B. Conflicting imports and concurrent edits

Use the same dedicated synthetic workbook. Keep workbook identifiers and individual records local.

1. In a separate synthetic CSV, give two rows the same new CRM ID and two different synthetic profile links. Add a third row with an unrelated CRM ID. In **Connections export import**, approve the file for processing and preview it. Expect two questions and one new row. Approve the new rows and check the workbook history. Only the unrelated contact should be written. Correct the conflicting lines in the file and preview again to resolve them.
2. With the two destinations configured in S20A, preview a contact whose matching email already exists on one project tab. Clear that destination cell directly in Sheets. Approve the preview. Expect the cleared cell to stay blank and the project batch to ask for a fresh preview. If approved source edits already landed, verify that the source reports them separately.
3. Keep the approved destinations configured. Try the test with an authorized account that can read the workbook and whose test destination is protected from editing. Expect no write to the protected destination. If the job asks to check the sheet, reconcile before previewing again. Compare the workbook's version history before and after the reconciliation. Restore the test workbook permissions when finished.
4. Repeat the overlapping import after reloading the extension. When the original outcome is uncertain, use **Check the sheet (reconcile)** before creating another preview. Verify each destination and confirm there is exactly one row per contact. If a lost receipt cannot be reproduced on the live service, record that case as unexecuted. The synthetic tests exercise lost acknowledgements and partly completed batches.
5. Record dispositions, the number of placements verified per destination, the status shown for denied or uncertain writes, and whether reconciliation was read-only.

### S21. Disconnect and revoke

1. **Settings → Google account → Connect Google (step by step)** → **Disconnect**.
   - **Expected:** "Disconnected. Google confirmed that the access was revoked." If you see "… Google did not confirm the revocation …", record it and continue: step 3 is the check.
2. **CRM** tab.
   - **Expected:** the Google line reads "Google is not connected." with **Set up Google**.
   - **Import from sheet** fails with "Disconnected: press Connect to use Google again.", and nothing is read.
3. Open [myaccount.google.com/permissions](https://myaccount.google.com/permissions) (*Third-party apps & services*).
   - **Expected:** your OAuth client's app is no longer listed, or lists no access.

- **Record:** the revoke text and "app removed from Google Account: yes/no". This also covers G5–G7 of #5.

### S22. Optional: a second Google account (account isolation, #5)

Only if you have a **second test account** that is a test user on the consent screen and has **no access** to the test spreadsheet. Run it before S21, or connect the first account again first. The fixture results this checks live are in [CRM-SETUP.md](CRM-SETUP.md#account-isolation-verified-behaviour-fixture-tests-not-live); the account chooser and Google's answers to a token of another account can only be seen live.

1. **Settings → Google account → Connect Google (step by step)** → **Connect**, and pick the **second** account in Google's chooser.
   - **Expected:** the chooser appears although you are connected; **Connected as** shows the second account.
2. **CRM** tab.
   - **Expected:** "CRM sync is paused: the connected Google account is not the one this CRM is set up for." **Import from sheet**, **Preview** and **Resume** are refused with that message, and the test spreadsheet's version history shows no new edit.
3. Connect again and pick the **first** account. **Import from sheet**.
   - **Expected:** the import works again; nothing was discarded.
4. **Disconnect check** (owner decision 2026-12-20). **Settings → Google account → Connect Google (step by step)** → **Disconnect**. Wait a minute, then on the **CRM** tab press **Import from sheet**, and on the **Data** tab press **Preview** on the test sheet. Then quit Chrome completely (⌘Q), open it again, and repeat both.
   - **Expected:** each is refused with "Disconnected: press Connect to use Google again."; **Connected as** stays empty (no silent sign-in, also after the restart); the test spreadsheet's version history shows no new edit. Then **Connect** and pick the first account: the import works again.

- **Record:** "chooser shown while connected: yes/no", "CRM paused on second account: yes/no", "no edit while paused: yes/no", "works again on first account: yes/no", "no sign-in after Disconnect, before and after the Chrome restart: yes/no". Never record either address.

### Not attempted in this run: Pause mid-sync

With 8 contacts and 25 rows per batch, every sync is a single batch, finished in about a second, so **Pause** cannot land between batches. Record S-Pause as `NOT RUN (single batch)`. Pause and Resume between batches are covered only by fake-worksheet and route tests and by an e2e test against the mock Google API (`tests/e2e/crm.spec.ts`, a slowed mock write) ([CRM.md](CRM.md#tests)).

## Clean up

1. CRM tab → **Your data → Delete all CRM data** → confirm. This deletes the local queue, details, jobs and colour records of the test.
2. In Google Drive, delete **BrowserAgent CRM live test (synthetic)**, then remove it from **Trash** as well.
3. Check [myaccount.google.com/permissions](https://myaccount.google.com/permissions) once more. Remove the app there if it is still listed.
4. Delete any exported CSV and screenshots you did not post.
5. Keep the OAuth client for real use, or delete it in Google Cloud (**Credentials**) if you made it only for this test.
6. Before posting, read the filled template once more for IDs, links, e-mail addresses (other than the synthetic `example.com` / `example.org` ones) and account names.

## What counts as a pass

**Pass:** S1–S17 and S19–S21 are each `PASS` for one candidate SHA, with the two redacted Diagnostics reports attached. S18 and S18A are strongly recommended; record `NOT RUN` with a reason if skipped.

Such a pass would show that, against the live Google Sheets API, on this Mac and Chrome:

- sign-in and verification work, and revocation is confirmed;
- the header mapping and import work, including identity from a `=HYPERLINK()` target and from a profile link without a CRM ID;
- previews write nothing;
- approved values are written RAW and verified by read-back;
- grey and red fills are written and read back through Google's colour fields;
- owner values are kept without explicit approval, and formulas in mapped columns are never replaced (reported as conflicts);
- the CRM follows a renamed tab by its ID, refuses a look-alike tab with the old title, and leaves the owner's own formatting untouched (S18A);
- idempotence holds, and a CRM ID added later keeps the contact's data;
- conflicts, header drift and network loss stop the write safely, and Resume recovers;
- appended rows are found by their identity rather than written twice;
- the CSV export is formula-guarded.

**Still not certified, even after a pass:**

- **Production use with real contacts.** This test uses made-up contacts only. Use with real people's data needs your own decision on processing basis and retention.
- Sheets larger than one batch (over 25 rows), Pause between batches, and the 5,000-row read limit.
- Uncertain writes against a real timeout or a Google 5xx (*needs reconciliation*), unless you happened to hit that path in S17.
- Protected ranges, quota and rate-limit answers, a revoked token mid-sync, and a renamed or deleted worksheet.
- Multi-link cells, smart chips and rich-text links (add a cell with ⌘K to a copy of the test sheet if you want to extend the test).
- Creating a new worksheet from the CRM.
- The *Chrome extension* OAuth client (`BIA_GOOGLE_CLIENT_ID` builds), unless that is the method you used.
- Other operating systems and browsers, and Chrome Web Store builds.

Post the filled template on #76 (and the G-rows on #5). Live certification of #76 is recorded only by those redacted results, for the candidate SHA and date in them.
