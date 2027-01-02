# CRM enrichment and ICP segmentation

Status: **implemented and tested with synthetic fixtures and a fake/mock Google Sheets API**. Not live-certified against a real spreadsheet. Epic #70; issues #71–#76. Code: [`src/crm/`](../src/crm), page: [`CrmPage.tsx`](../src/ui/pages/CrmPage.tsx), routes: [`crmRoutes.ts`](../src/background/crmRoutes.ts).

**Setting up the CRM?** Follow the owner's step-by-step [CRM setup guide](CRM-SETUP.md). The owner-run live test on a synthetic spreadsheet is [LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md) (authorized, not yet executed). This document is the engineering reference.

## Purpose

The owner can review contacts manually or authorize one review of selected worksheet rows. Both paths use the same preview, account checks, approval and verified Sheets sync.

## Selected profile review (#76, draft)

Use this only where you have permission to process the professional information and the provider permits this use. The owner's opt-in cannot grant provider permission. The default agent policy continues to block LinkedIn.

1. Connect the worksheet and check the profile URL, email and phone mapping. For connection exports with First Name, Last Name, Email Address and Phone, the URL column is suggested as the profile. Import the queue.
2. Optionally save one professional ICP segment per project. Role keywords also search the visible professional sections. Company, geography and other structured inputs come from mapped row fields. Check the reported rules before relying on a match. No match means no matching evidence in the available text. It does not establish lack of fit.
3. In **Selected LinkedIn rows**, enter row numbers or ranges such as `2-6, 9`. Inspect the targets, choose your processing basis and confirm the one-time read. **Read and preview** requests host access for the www origin. Chrome can retain that grant. Each batch still needs a new confirmation.
4. Up to three tabs open together, at most 25 selected profiles total. The reader checks the profile link inside the Contact info dialog and waits for stable text and the connection footer. It uses loaded sections only. Any inconclusive read stops the batch before preview, and the message names the row and the reason, never a value. Review affected rows manually. No login automation or alternate lookup is attempted.
5. Check the proposed blank-field fills and per-field colours. Missing email and missing phone are independent. The selected path preserves formulas, links, existing data and custom backgrounds. Conflicting values stop the preview. **Select all empty field fills** selects the displayed fills. Review colours default on for this path. **Approve & write** is a separate action. The normal job readback and reconciliation rules apply.
6. Project results are shown by row. Optional mapped ICP tags and rationale columns receive positive matches on the source worksheet after approval. Optional [project distribution](CRM-SETUP.md#optional-project-distribution) populates up to 100 named assessment tabs in the same workbook. It never creates a tab. No raw profile narrative goes into jobs, logs or model prompts. Previewed contact values are private local CRM job data subject to the existing retention controls.

### What a read can conclude (#359)

Each read ends in one of three ways:

| Read | Meaning | Effect |
|---|---|---|
| Complete | A stable card for exactly this profile, with its footer. Email and phone are each *present* or *confirmed absent*. | Fills blank cells. Only a confirmed absent field turns its own empty cell grey. |
| Not found | An explicit not-found page at exactly this profile's address. | See *Missing profiles* below. |
| Inconclusive | Sign-in page, security check, another profile, timeout, provider error, no site access, a tab you opened during the read, an unsupported language or label, more than one possible card, or a field that is *incomplete*, *inaccessible* (hidden) or *ambiguous*. | Stops the batch before any preview. Nothing is coloured or written. |

**Languages.** English, French and German interface labels are listed in one table (`DIALOG_LABELS` in [selectedProfile.ts](../src/browser/selectedProfile.ts)). A card in another language, with mixed languages or with an unknown section is inconclusive. The labels come from synthetic fixtures and **were not checked on the live site**, so a real card can stop a batch until its label is added.

**Missing profiles.** The page alone is not enough. If you already recorded the contact as *Profile unavailable (confirmed)* in the review queue, the row gets that text in a blank Review status cell, and the cell turns red. A status already in the sheet is kept and only coloured. A formula or a colour of your own in that cell is left alone. If you have not recorded it, the row is reported as possibly missing and nothing is planned for it. Record it in the queue, then select the row again. A missing profile never turns email or phone grey.

**After a stopped batch.** Cards already read completely stay in the extension worker's memory for up to 10 minutes. They are never stored, logged or exported, and Chrome can drop them sooner. They are used only by a new selection you confirm, and only for the same worksheet, row content, contact and processing basis. Otherwise the profile is read again. A finished preview, a worksheet or mapping change, a Google account change and any deletion of CRM data clear them.

**Speed.** The reader reacts to page changes instead of checking at a fixed interval. The limits are 12 s for the page and 9 s for the card. `npm run bench:selected` compares it with the previous reader on synthetic pages in headless Chromium (4-core Xeon 2.80 GHz, 16 runs per case). Not a live measurement:

| Synthetic page | Before p50 / p95 | After p50 / p95 |
|---|---|---|
| Ready at once, both fields | 158 / 167 ms | 159 / 167 ms |
| Ready at once, neither field | 157 / 163 ms | 161 / 167 ms |
| Dialog filled after 500–650 ms | 762 / 913 ms | 733 / 811 ms |
| Link after 300–450 ms, then the same dialog | 1,214 / 1,365 ms | 1,121 / 1,211 ms |

A page that is ready at once is not read faster: the 150 ms stability check is kept.

### Project batch

Each destination is resolved on its own: numeric worksheet ID, header map, qualifying ICP segment and rows (#360). The segment is the one with the tab's name unless the owner names another. The header map is the original layout (table starting in column A or B) or, failing that, the columns named **Source row**, **URL**, **ICP fit** and **Reviewed** anywhere in A to Z, with **Email Address** and **Phone** found by name or placed in the two free columns after **Reviewed**.

The manual CRM preview uses owner-entered captures and the saved destination list. This path opens no professional profile and requires the same explicit write approval. The preview lists the numeric worksheet ID and, per destination, every matched contact with its evidence, the cells to fill or grey, and the contacts that are *not* written: those held back by the owner's recorded assessment, and those whose worksheet row already holds another email or phone. A contact with no destination is listed as unassigned.

Matching uses canonical profile URLs within the first 5,000 data rows. A new match adds source row, canonical URL, positive fit and available contact fields. The source sync commits first. The project stage then writes batches of at most 2,000 requests or 1.5 MB, and never splits one contact over two batches. Before every batch it checks the connected account and reads the source rows, worksheet IDs, headers, rows and formulas again. A manual preview also checks the fingerprint of the mapped professional evidence used to classify the contact. Blank source fields receive a grey proposal only when the owner confirmed the absence. A renamed worksheet is followed by its ID. A replaced worksheet, a moved row or a changed header stops the write. The pending intent is stored before the first batch. Literal stringValue cells and background-only masks keep edits scoped.

After the write each destination is read back and reported as confirmed, not written or holding other values. **Check the sheet** does the same for an uncertain write. It finds contacts by profile URL, so rows sorted in the meantime still count, and it never sends anything. When only part of the write landed, discard the job and preview again: contacts already added are found by URL and only the missing ones are proposed. A project failure leaves verified source edits in place. Pending source value, new-row and formatting intents also require read-only reconciliation before another preview or discard. Expiry or owner deletion removes private evidence even for an unresolved write. If this prevents a full check, the job is blocked and asks the owner to consult worksheet history. A failed local save before dispatch prevents the write. A failed save after dispatch leaves the last durable intent available for reconciliation after restart.

Keep the assessment area dedicated to this table and avoid concurrent sorts and edits. Existing project contacts are never removed or overwritten when fit changes. Project colours are fill-only. If contact details become available later, review any previous grey background manually.

## Marketing recommendations (#361)

In the CRM panel, open **Project marketing** and build a report from the
versioned project ICPs configured in CRM. The report reads the local review
queue and captures. It takes professional categories from the owner's
matching ICP criteria, and uses the existing fit and conflict rules.
Source notes use the recorded capture or review date. The tool excludes
unreviewed, stale, unavailable, opted-out and duplicate contacts. It does
not open profiles, call a model or write to a Sheet.

**Privacy**

- The report shares no contact names, IDs, links, direct contact details, raw
  professional descriptions or organization records. Professional categories
  come from terms configured in that project's rules that matched the
  contact's supplied evidence.
- Below the selected cohort minimum (10 by default, minimum 5), groups are
  hidden. Small exclusion groups, unknown and stale rates, and rule-change
  breakdowns are withheld when they would reveal a subgroup below the minimum.
  The report can also withhold a complementary category to limit inference by
  subtraction. Treat repeated reports with different settings as private.
- Results are generated on demand. The panel has no report upload or contact list export.

**Suggestions.** At least 30 reviewed fits are required before the report can
rank messaging, channel, landing-page and CTA experiments. Suggestions
include a metric, comparison period and a result that would falsify the idea.
The observed sample is the reviewed list. Channel, copy changes and CTA
choices are hypotheses. An earlier owner assessment under changed rules is
excluded from the current fit counts. If there are enough paired records, the
report compares those earlier decisions with the current rule outcomes.

**Synthetic acceptance.** Run `npx vitest run tests/unit/crm-marketing.test.ts
tests/unit/crm-marketing-view.test.ts tests/integration/run02-marketing.test.ts`.
The fixtures check competing projects with overlapping role terms, owner
corrections and prior rule versions, cohorts with sparse and changing evidence,
and matching observed QA evidence. A project can surface a category only
when its own rules match it. Lowering a visible report's cohort threshold
requires a new local report.

**QA evidence.** Link the exact current ICP version to an active project
under Project Settings and finish an approved Full UX audit. The report
shows supported, observed accessibility and layout failures from the
linked project's most recent completed audit when the evidence is no older
than 90 days. The local capability ledger supplies the observations;
imported QA reports cannot supply them. Fix the issue and retest it
before comparing conversion variants. The finding is evidence of website
friction, and the experiment measures the effect of the change.

## Connections export import

Issue #358. Code: [`src/crm/connections/`](../src/crm/connections), card: [`ConnectionsImportCard.tsx`](../src/ui/components/ConnectionsImportCard.tsx). Tested with synthetic files and a fake/mock Google Sheets API only; not live-certified.

The owner downloads the connections CSV from their own account and picks it on the CRM page. The extension fetches nothing: no profile is opened, no model is called, and LinkedIn stays manual. An import adds nothing to the review queue, so it cannot authorize or widen a selected profile review.

1. **Choose the file.** The side panel reads it in chunks. Comma, semicolon and tab files work, with or without a BOM and with notes above the header. English, French and German column names are suggested; any other column is mapped by the owner. A `.zip`, a workbook, text that is not UTF-8, or a file without a profile link or CRM ID column is refused, with a pointer to adding contacts by hand.
2. **Check the mapping, the export date and the processing basis.** The date defaults to the file's last-modified date and is labelled as such until the owner changes it.
3. **Preview.** The rows are compared with the worksheet in memory. Nothing is stored or written.
4. **Approve** new rows, blank-cell fills, or both. Neither is ticked beforehand.
5. **Write.** Approved rows go through the same verified sync as every other CRM write, 500 contacts per job and at most 100 per batch.

Every row read gets exactly one disposition, and the import is refused if the counts do not add up to the rows read:

| Disposition | Meaning |
|---|---|
| New | No worksheet row has this CRM ID or profile link |
| Update | The row exists and has blank cells the export can fill |
| Unchanged | The row exists and there is nothing to write |
| Duplicate | The same contact appeared earlier in the file |
| Question | The file supplies conflicting identities or contact details, the worksheet match is ambiguous, or only the name matches. The full file is checked before any row is offered for approval. For a name match the owner may add the row as another person or leave it out |
| Excluded | The owner skipped or deleted the contact, or removed its row after an earlier import |
| Rejected | Damaged row, or no usable profile link or CRM ID. An unclosed quote costs its own line, not the rest of the file |

**The owner's cells win.** Only blank cells are filled. A cell with any value or formula is kept, and the preview says how many differ from the export. A cell an earlier import filled and the owner emptied stays empty. New rows get `connections export <date>` in the Source column. The import never sets a review status and never adds a colour: a missing email or phone is reported as "not in the export", not as confirmed absent. It removes one colour only: when it fills a cell that BrowserAgent itself had turned grey as missing, the grey is cleared after the value is verified and your earlier colour comes back. A cell you recoloured is left alone. If Google refuses that step the import stops with a reason, the value stays, and Resume tries only the colour again.

**Pause, resume, cancel.** Pause takes effect between batches. After a service-worker restart the import is paused and waits for the owner. An unconfirmed write must be checked against the worksheet first and is never sent again; rows found not applied are listed, and choosing the same file again adds only those. Cancel keeps the rows already written and deletes everything still staged.

**Storage.** Approved rows are staged in a separate IndexedDB database (`browser-intelligence-agent-connections`), because the `crm` key of `chrome.storage.local` is rewritten on every change and shares a 10 MB quota. Each row is deleted once its outcome is known. What remains are totals, line numbers, and which columns were filled, stored under a keyed hash of the contact's identity. Deleting a contact, the retention period, switching the bound account and "delete all CRM data" reach this database too.

**Excluded contacts.** Skipping or deleting a contact keeps a keyed hash (HMAC-SHA-256) of its CRM ID and profile link in the CRM state, so a later import does not bring it back. The exclusion also applies to aliases linked within a credible import record. No name, link or contact detail is kept. The key is stored on the same device, so someone with access to this browser profile could test whether a link they already know is on the list. Reopening the contact or recording an outcome lifts it; deleting all CRM data clears it.

**Limits.** A file and a worksheet of at most 20,000 rows each. The review queue and "Preview changes" still read only the first 5,000 rows. Adding rows re-reads the worksheet around each batch: in the fixture run, 9,600 new contacts took 752 worksheet reads and 96 writes. On the real API, a large first import can hit the read quota; it then stops with a reason and continues on Resume.

Benchmark: `npm run bench:connections` ([results](BENCHMARKS.md#connections-import-benchconnections)).

## Manual review and shared restrictions

The contact review card's **Capture history** shows up to five confirmed saves
with their dates, source, processing basis, and fields saved or removed. It
keeps field names and provenance. The contact's latest values remain in the
capture. Earlier values are never copied into history. Each revision retains
its own expiry, and deleting the contact clears the history. History stays
in the local review card and is omitted from Sheets updates and CSV exports.

The manual path offers a plain owner-opened link and a form. The agent, generic browser commands, table jobs and workflows retain their existing restrictions. Only the dedicated reader in [selectedProfile.ts](../src/browser/selectedProfile.ts) handles the one-time exception.

- The guard runs at the service boundary: the background builds `CrmService` with the Sheets API base URL, which is checked with `assertCrmApiUrl` (LinkedIn refused as manual-only, any host but `sheets.googleapis.com` refused; the local e2e mock host is accepted only in e2e builds). A failing endpoint disables every CRM network call with `POLICY_BLOCKED`: the service's own reads and writes, and the reads the CRM routes make themselves (worksheet list and header row for "Read headers", "Use this worksheet" and "Create worksheet"). All of them go through the CRM's own Sheets client.
- Regression tests: [`crm-privacy.test.ts`](../tests/unit/crm-privacy.test.ts) asserts the guard, the shared policy (extract/snapshot/"Contact info" click blocked for the agent) and a static scan: no CRM source file (`src/crm/*`, `CrmPage.tsx`, `crmRoutes.ts`, the CRM lines of the background entry point) uses browser automation, page access, `fetch`, `window.open`, `location` redirects or `tabs.create/update`. Its repository-wide part only finds literal LinkedIn URLs passed to `tabs.create/update`, `window.open` or `location`; it does not see a URL held in a variable (such as a table row's URL), which is why it did not flag the table job runner. [`crm-leakage.test.ts`](../tests/unit/crm-leakage.test.ts) and [`crm-routes.test.ts`](../tests/unit/crm-routes.test.ts) cover the runtime endpoint guard.

Google Sheets is used through the existing authorized integration (OAuth scope `spreadsheets`), with RAW value writes and no redirects.

## Data processing basis

The owner records a processing basis for every capture (`consent`, `legitimate_interest`, `contract`, `other_documented`) and confirms they are authorized to process the details. The extension records the choice; it does not decide it. Captures without both are refused.

## Minimization

- Only these fields are accepted: name, company, role, professional location, business email, business phone, website. Anything else is refused, not stored.
- Values are validated (email, phone with 7–15 digits, http(s) website without credentials) and normalized; blank stays blank — nothing is guessed.
- ICP segmentation uses only professional criteria (role, industry, seniority, company size, geography, investment focus). A denylist refuses segment labels and keywords about sensitive traits (age, gender, ethnicity, religion, health, sexual orientation, political or union affiliation, family status, nationality). Nothing infers such traits.

## Per-project ICPs (#339)

Next to the segments of #74, the ICP settings can hold one profile per project. Code: [`projectIcp.ts`](../src/crm/projectIcp.ts) (settings, contact fit, owner reviews), [`fitRules.ts`](../src/crm/fitRules.ts) (evaluation), [`sensitive.ts`](../src/crm/sensitive.ts) (refusals), [`jobPreferences.ts`](../src/crm/jobPreferences.ts). Setup and a JSON example: [CRM-SETUP.md](CRM-SETUP.md#per-project-icps).

**Settings version.** `config.taxonomy` has no `version` when it was saved before #339: it holds segments only, loads unchanged and is still decided by `segmentContact`. `"version": 2` adds `projects`. Any other version is refused on save; a stored one keeps its segments and its projects are ignored. [`crm-icp-legacy.test.ts`](../tests/unit/crm-icp-legacy.test.ts) holds results recorded on `main` before the change.

**Result.** Each segment and project gives a contact one status, with a score, the coverage, reason codes, evidence references (`sheet:role`, `capture:role`, `profile:sections`; never a value) and a rule version (engine version plus a hash of the rules, so every edit gives a new one).

| Status | When |
|---|---|
| `conflict` | An `exclude` criterion matched, or two sources disagree on a single-valued attribute (role, company, location, company size, company stage). |
| `unknown` | Less than `thresholds.minCoverage` of the weight has evidence, or the missing evidence could still make it a match. |
| `match` | At least `thresholds.match` (default 1) of the weight matched. |
| `weak` | Even with every missing item in its favour it would not qualify. |

Missing or refused evidence never counts against a contact. An exclusion without evidence does not block a match; it is listed as `EXCLUSION_NOT_CHECKED`. Several projects can match. A segment's `no_match` is shown as `weak`.

**Owner review.** In the review panel, **ICP fit** shows each result, and the owner can set their own assessment. It is stored as a status per contact and project, wins over the rules and stays when the rules change (marked `RULES_CHANGED_SINCE_REVIEW`) until the owner returns to the rules. It is deleted with the contact, the project or segment, a worksheet switch, **Delete all CRM data** and the retention period.

**Use.** Matching projects are added to **ICP tags** and **ICP rationale** behind the usual approval, and count for [project distribution](CRM-SETUP.md#optional-project-distribution) like a segment with the tab's exact name.

**Kept apart.** `PageAudience` describes who a project's pages serve and is never scored. `ContactFit` is one contact's fit. `JobFit` compares a vacancy with the applicant's own preferences; it takes neither a project nor a contact. The audience and the job assessment have no user interface yet.

**Refusals.** Criteria, labels, ids and audience texts are refused when they contain a listed sensitive trait, a listed stand-in for one (graduation or birth year, "native speaker", maiden name, parental leave, …) or a contact value. Attributes come from a fixed list without name, email, phone or link, unknown fields are refused, and a language can be included but not excluded. The same check runs on evidence: only the clean lines of a value are used, and a value with nothing left counts as missing. The list covers terms in ten languages and **is not complete**. Segments that are still exactly as stored keep the shorter English list they were saved under, and their matching does not screen evidence.

**Measured on synthetic data only.** [`crm-icp-corpus.test.ts`](../tests/unit/crm-icp-corpus.test.ts) runs 24 fictional contacts against 4 projects. The labels were written before the evaluator and are not tuned to it. Precision and recall are for `match`; a correction is any result that differs from its label.

| Project | Precision | Recall | Abstentions (labelled `unknown`) | Corrections |
|---|---|---|---|---|
| Invoice automation | 4/6 | 4/6 | 7 (2) | 9 |
| Treasury dashboard | 3/3 | 3/3 | 7 (2) | 5 |
| Gallery website | 2/2 | 2/3 | 3 (3) | 1 |
| Town consultation | 2/2 | 2/3 | 3 (3) | 1 |

The wrong matches come from a negated need ("Not interested in invoice automation") and a title inside another ("assistant to the CFO"). The missed ones come from synonyms or word forms the owner did not list, and from scripts written without spaces. The author of the rules also wrote the labels, and the sample is small: it shows how the rules behave, not how accurate they are on real contacts.

## Retention and deletion

- Captures expire after a configurable period (default 90 days, 1–3650) and are purged when the CRM is next opened, or on demand.
- Retention also reaches every copy of an expired capture's values: they are removed from stored sync jobs (plans, new-row plans, approvals, results, write intents), along with the contact's ICP inputs. ICP inputs of contacts no longer queued are dropped, and sync jobs last touched more than the retention period ago are deleted, except a job whose write is still unconfirmed (it must be reconciled first). Retention is not applied while a sync is running; it runs on the next load.
- The owner can delete one contact's local data (queue entry, capture, ICP inputs, formatting ownership, and the contact's plans, approvals, results and write-intent rows in every stored sync job) or all CRM data. Both are refused while a sync is running (pause it first), because the running sync would save its copy of the job (with cell values) back and keep writing. If a job record disappears while its sync runs anyway, the sync stops before its next write and never stores the job again. A paused job still resumes at the same place.
- Saving a capture again merges with the earlier one: a field left blank keeps its saved value, a field sent as `null` is removed. The latest save's source, basis, date and expiry apply to the merged record.
- Deleting local data does not change the spreadsheet; the sheet is the owner's own record.

## Access controls and local-only settings

- State lives in `chrome.storage.local` under one key (`crm`): never `sync`, never sent anywhere except approved writes to the owner's sheet.
- The spreadsheet ID stays in the background worker's CRM state: the CRM view the panel receives (`crmView` and every CRM response built on it) carries only the spreadsheet and worksheet titles. The panel does hold the link the owner pasted, and the Data-tab `sheetsOpen` result it uses to list worksheets, while the CRM page is open.
- Every error a CRM request returns to the side panel goes through `redactCrmError` ([`redact.ts`](../src/crm/redact.ts)), both a rejected request and the error text of a background run that `crmJobStatus` returns as data: the code, retry flag and numeric details (HTTP status) are kept; emails, phones, profile links, CRM contact IDs, spreadsheet IDs and secrets are masked in the message and text details; nested details are dropped. Google's free-text error bodies can name a range or a value; none of it reaches the panel.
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
2. **Review queue (#71)** — rows are imported read-only. Profile links are read from the cell's hyperlink (link cells, `HYPERLINK`, rich-text links, smart chips, a cell-wide text-format link) or its text. When Google leaves `hyperlink` empty for a `=HYPERLINK("url", "label")` formula, the literal URL of its first argument is used as the last candidate (a computed first argument, such as a cell reference or a concatenation, is not evaluated, and the formula text never becomes the cell value); in a cell with several links (where Google leaves `hyperlink` empty) the first link that is a valid LinkedIn profile is used, normalized to `https://www.linkedin.com/in/<slug>` (https, lowercase, no tracking parameters or trailing paths) and rejected otherwise. Identity: CRM ID, else the normalized profile. Statuses: pending, reviewed, unavailable, skipped. Outcomes: contact info found, no contact info, profile unavailable (confirmed) — and the inconclusive login wall, rate limited, permission error, temporary error, which keep the contact pending and never count as unavailable. Only a conclusive outcome changes a contact's status and the status text written to the sheet: an inconclusive revisit after a confirmed result is kept as a "last visit" note (`lastAttemptOutcome`), so a red (confirmed unavailable) row keeps the text "Profile unavailable (confirmed)". No outcome is preselected, and recording "profile unavailable" takes a separate confirmation step in the panel; the background refuses it without `confirmUnavailable: true`.
3. **Capture (#72)** — manual entry or paste, with source, capture date, basis and expiry. The form opens with the contact's saved details (and their source and basis), so saving again keeps earlier fields unless the owner changes them; the owner confirms authorization again on each save. The source becomes "manual paste" only when a suggestion from pasted text is used. Paste suggestions never offer dates, times or year ranges (`2026-12-19`, `19/12/2026 14:30`, `2019 - 2023`) as phone numbers.
4. **Preview (#73, #76)** — a dry run computes per-field diffs (fill / overwrite / unchanged) and formatting. Duplicates (two rows sharing a CRM ID or profile) are reported and never written. Contacts not in the sheet are reported and, when a mapped CRM ID or profile column can carry their identity, offered as **new rows** with every proposed cell shown (see [New rows](#new-rows-append)).
5. **Approve** — field by field; each new row needs its own "add it" approval. Replacing a non-empty owner value needs an extra explicit "replace" approval (status and verification-date columns excepted). Formatting needs its own approval.
6. **Write** — bounded batches (default 25 rows, max 100). Before each batch the header row is re-read: any moved, renamed or missing mapped column blocks the run with nothing written (drift detection shared with #14). The remedy is a new preview: the message says "Check the column mapping, then Preview again" (Resume would re-check the same header snapshot and block again). Each row is re-read: a row changed since the preview is a conflict and skipped. The write intent is persisted before the RAW write; values are read back and each row is marked verified, not applied or conflict.
7. **Formatting** — `repeatCell` background only. Grey `#E0E0E0` on empty contact-information cells (email, phone, website) when the owner confirmed no contact info; red `#F4CCCC` on the profile and status cells when the owner confirmed the profile unavailable/deleted. Never for login walls, rate limits, permission errors or transient failures. Ownership of every colour the extension applied is recorded with the previous colour; a successful re-verification clears only extension-owned colours, restores the previous one, and leaves alone any cell the owner recoloured. Formatting is read back and verified.
8. **Pause / resume** — takes effect between batches. Approve and Resume start the sync in the background and return once it is running; after Approve or Resume the panel polls `crmJobStatus` (every 0.5 s) until it stops, so Pause is reachable mid-run. A panel reopened while a sync runs follows it again. One sync runs at a time: a new preview, another approval and "Delete all CRM data" are refused while a sync runs, and a second start of a running sync is refused. An error thrown by a background run (for example local storage full) is reported, redacted, through `crmJobStatus`, and the job never stays "running": it is settled as paused, or as needing reconciliation when a write may be in flight. Pause also frees a job left "running" with no run behind it.

### New rows (append)

Implemented in [`sync.ts`](../src/crm/sync.ts) (`runAppendBatch`, `appendPlan`); tested with a fake worksheet only.

- **Approval** — nothing is appended without the owner ticking "add it" for that row. Within an approved row the identity columns (CRM ID, profile URL) are always written; every other field needs its own field approval.
- **Order and placement** — new rows run after every update, in bounded batches (same batch size). Before each batch the header row is re-checked for drift (any change blocks the run, nothing written) and all data rows are re-read: a contact that is now in the sheet is skipped ("Already in the sheet; not added again") and new rows go directly below the last data row read at that moment. If the sheet has more rows than the CRM reads (5,000), appending is blocked rather than risking an overwrite. Missing grid rows are added first with `appendDimension` (empty rows only).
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
- Ranges are addressed by the worksheet's current title. Whole-window reads (preview, import, appends) resolve it from the sheet ID first; the row-level reads of a sync use the last known title and check the `sheetId` in Google's reply, looking the title up again only when Google refuses the range or answers for another sheet. Renaming the worksheet does not break the CRM; a write refused because of a rename that happened meanwhile is sent once more to the new title (a 400 is an all-or-nothing refusal). A deleted worksheet is reported as not found.
- Reads are clamped to the worksheet's grid (`gridProperties`): Google refuses ranges past the last row or column, so cells outside the grid are treated as empty.
- Disconnecting Google forgets the token first, then revokes it; the result says whether Google confirmed the revocation (2xx, or `invalid_token` for a token already unusable). Tokens stay in session storage and never reach logs, errors or the panel (tested).
- After Disconnect nothing signs in to Google again until the owner presses Connect (owner decision 2026-12-20): a `google.disconnected` flag in `chrome.storage.local` (a boolean only) makes every token request fail fast with `AUTH_REQUIRED` "Disconnected: press Connect to use Google again." and no request to Google, across worker and browser restarts. Only a successful interactive Connect (`GoogleAuth.connect`: the Data tab / wizard Connect and the research Drive connect) clears it (fixture tests in `google-account-isolation.test.ts`, not live).
- After a service-worker restart, or when a run throws, a running sync is never resumed on its own: it becomes paused, or needs reconciliation if a write was in flight.
- A contact whose ID changes (a row without a CRM ID gains one, so `li:<slug>` becomes `crm:<id>`) keeps its data at the next import: its capture, formatting ownership records and its entries in stored sync jobs move to the new ID, and its ICP inputs are read again under the new ID. A capture already saved under the new ID is kept instead of the old one. Such an import is refused while a sync runs.

### Sync engine safeguards (#76 hardening)

Tested with the fake worksheet and fake fetch only; not live-certified.

- **Worksheet binding.** Every sync job and every formatting ownership record carries an opaque key of the spreadsheet ID + sheet ID (a hash; the ID itself is not stored with the job, so the panel view still never carries it). A job previewed on one worksheet is never approved, run or resumed on another, even an identical copy: it is cancelled with "The CRM worksheet changed since this preview". A job with an open write intent is not cancelled; it can only be reconciled on its own worksheet. Colours recorded on one worksheet are never cleared on another. Jobs and ownership stored before this change carry no key: such jobs can only be reconciled, and such ownership is never used to clear a colour.
- **Row identity at write time.** The row fingerprint covers displayed values, hyperlink targets and formula markers, and the row's identity keys (CRM ID, link target, profile text) are compared with the preview before the write and again before the formatting request. A link re-pointed to another profile under the same label is a conflict; nothing is written.
- **Formulas.** Grid reads request `userEnteredValue.formulaValue`. A formula cell is never empty, even when it shows blank. A proposed change to a formula cell in a mapped column is **never written**, whatever the approval ("replace existing value" included; status and verification-date columns included): the preview lists it as *formula kept (conflict)* with no checkbox, `approvedChanges` drops it, and a row whose only change is such a formula is reported `conflict` with "A formula in a mapped column was kept …" ([`FORMULA_KEPT`](../src/crm/sync.ts)). It is never greyed as missing contact info, and a row holding only such a formula counts as data, so new rows go below it. A volatile formula (for example `=NOW()`) in a target row makes that row a conflict. (Before #76 round 3 an explicit "replace" approval could replace a formula; that is no longer possible.)
- **Formatting failure after verified values.** Changes written and verified are marked applied and the row fingerprint is updated to what was read back, so resuming after a refused formatting request applies the colours without rewriting values and without reporting our own write as a conflict. An owner edit in the meantime is still a conflict.
- **Owner colour kept across reconcile.** The background before ours is saved with the format intent, so a format write settled by "Check the sheet" still restores the owner's colour on a later clear.
- **Background style field.** Colours are written to `backgroundColorStyle.rgbColor` and to the deprecated `backgroundColor`, with both in the `fields` mask (a clear resets both). Reads take `backgroundColorStyle.rgbColor` first and `backgroundColor` as fallback. A theme colour (`themeColor` without `rgbColor`) is not resolved; it reads as the deprecated field's value. Whether the live API behaves exactly like this still needs the owner-authorized test.

### Worksheet identity, row identity and preservation guarantees (#76)

Tested with fakes only (fake worksheet, and a fake Sheets v4 API behind the real `SheetsClient` and transport in [`crm-identity-preservation.test.ts`](../tests/integration/crm-identity-preservation.test.ts)); **not live-certified**. The owner-run checks are S10–S18A of [LIVE-SHEETS-TEST.md](LIVE-SHEETS-TEST.md).

**Worksheet identity.** The configured worksheet is the pair spreadsheet ID + numeric sheet ID (`gid`); its title is only used to address ranges.

| Change in the sheet | What the CRM does |
|---|---|
| Tab renamed | Followed: reads and writes go to the new title (one metadata lookup by sheet ID after Google refuses the old title). |
| Tab deleted, or deleted and replaced by a new tab with the same title and layout | Refused as *not found*: every grid read checks the `sheetId` in Google's reply, so a look-alike tab is never read or written. A waiting sync blocks with "Could not read the sheet before writing. Nothing was written." Choose the worksheet again. |
| Another spreadsheet configured (even with the same sheet ID and title) | A job previewed on the first is cancelled with "The CRM worksheet changed since this preview" (binding key of spreadsheet ID + sheet ID). |
| Mapped header moved, renamed or removed | The run blocks before any write; Resume blocks again; the remedy is to check the mapping and preview again. |

**Row identity.** A contact is matched by its CRM ID, else its normalized LinkedIn profile URL (https, `www.` host, lowercase slug; no query, fragment, trailing path, port or credentials; company, search and non-LinkedIn links refused), never by row number. Rows sharing an identity are reported as duplicates (`job.duplicates`) and never written or merged. Before each batch the target rows are read again and compared with the preview (values, link targets, formula markers and identity keys): a row edited by the owner, or moved by an insert, delete or sort, is a `conflict` and nothing is written to it or to whatever row now sits at its old position. Pause and resume keep this check: a row moved while paused is a conflict on resume.

**Preservation.**

- Values are written with `valueInputOption: RAW`, one single-cell range per approved field, in the mapped column of the target row only. A value starting with `=` is stored as text, never evaluated. The engine refuses (before any request) a write or a formatting request outside the mapped columns or at or above the header row, so the header, frozen rows above it, unmapped columns and other rows are never written.
- Formulas in mapped columns are never overwritten (see *Formulas* above); formulas elsewhere are never written.
- Value writes do not touch formatting, data validation, notes or protection. A protected range Google refuses is a definite failure (nothing written); a write Google accepted but did not apply reads back differently and is never reported verified.
- The CSV export guards values starting with `=`, `+`, `-` or `@` with a leading `'`.

**Formatting rules.**

| Owner outcome | Colour | Cells |
|---|---|---|
| `no_contact_info` (confirmed: no contact info) | grey `#E0E0E0` | empty email, phone and website cells of the contact's row (a formula is never "empty") |
| `profile_unavailable` (confirmed unavailable or deleted) | red `#F4CCCC` | the profile and review-status cells of the contact's row |
| `contact_info_found` | none; clears BrowserAgent's own earlier colours | — |
| pending (no outcome, or reopened), `login_wall`, `rate_limited`, `permission_error`, `transient_error` | none, and nothing is cleared | — |

Each colour is one `repeatCell` on one cell (`startRowIndex`/`endRowIndex` of the target row, one column), with `fields: userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle`: bold, number formats, borders, conditional formats, data validation and other cells are outside the mask and untouched. A clear only removes a colour BrowserAgent recorded as its own, only if the cell still shows it, and restores the owner's previous colour.

**Row-level reads (#5 PERF, #76).** A batch reads the header row and only its target rows in one request (`SheetsClient.getGridRanges`: several ranges of one worksheet, with the worksheet's `sheetId`, title and grid size in the reply), writes, then reads back only the rows it wrote (and the rows it is about to format). Every written cell is still read back and compared; formatting is read back from the formatted rows only; reconciliation reads only the rows of the open intent. `npm run bench:google` (synthetic, fake fetch, not live): a 500-row CRM with 50 changed rows went from 14 requests (6 metadata, 6 grid, 2 writes; 966 grid rows read) to 6 (4 grid, 2 writes; 102 grid rows read), and 50 rows from 7 to 3. Appends still read the whole data window (5,000 rows, clamped to the worksheet's grid), because placement needs the last data row.

## Tests

- Per-project ICPs: [`crm-project-icp`](../tests/unit/crm-project-icp.test.ts), [`crm-icp-legacy`](../tests/unit/crm-icp-legacy.test.ts), [`crm-icp-corpus`](../tests/unit/crm-icp-corpus.test.ts).
- Unit: [`crm-lifecycle`](../tests/unit/crm-lifecycle.test.ts) (deletion and retention reach jobs and ICP inputs, worksheet switch, capture merge, re-keyed contacts, a job deleted mid-run), [`crm-leakage`](../tests/unit/crm-leakage.test.ts) (synthetic contacts through the whole flow; logs, audit, storage, panel errors and exports scanned; runtime endpoint guard), [`crm-review-queue`](../tests/unit/crm-review-queue.test.ts), [`crm-capture`](../tests/unit/crm-capture.test.ts), [`crm-mapping`](../tests/unit/crm-mapping.test.ts), [`crm-routes`](../tests/unit/crm-routes.test.ts) (background run, pause mid-run, a run that throws, redacted status errors, one sync at a time, unavailable confirmation, mapping validation at worksheet selection, endpoint guard on route reads), [`crm-plan`](../tests/unit/crm-plan.test.ts), [`crm-icp`](../tests/unit/crm-icp.test.ts), [`crm-formatting`](../tests/unit/crm-formatting.test.ts), [`crm-privacy`](../tests/unit/crm-privacy.test.ts), [`crm-sheets-client`](../tests/unit/crm-sheets-client.test.ts) (grid limits, renamed worksheets, diagnostics, read-only retries, `gid`), [`crm-profile-links`](../tests/unit/crm-profile-links.test.ts) and [`crm-grid-read`](../tests/unit/crm-grid-read.test.ts) (multi-link cells, `=HYPERLINK` formula cells), [`google`](../tests/unit/google.test.ts) (revocation, no token in logs).
- Identity, row synchronization, formatting request bodies, preservation and row-level read-back through the real `SheetsClient` over a fake Sheets v4 API: [`crm-identity-preservation.test.ts`](../tests/integration/crm-identity-preservation.test.ts).
- Integration with a fake worksheet: [`crm-sheets.test.ts`](../tests/integration/crm-sheets.test.ts) — duplicates, missing data, moved columns, denied permission (write and read), partial write + restart reconciliation, read-back mismatch, pause/resume, formatting rules and clearing.
- New rows and new worksheets: [`crm-append.test.ts`](../tests/integration/crm-append.test.ts) — append preview and verification, approvals required, crash between write and acknowledgement (no duplicate), uncertain appends, a contact added concurrently, header drift, denied permission, bounded and partial batches, worksheet creation, name collision, uncertain creation and retry.
- End-to-end with the real extension and the mock Google API: [`crm.spec.ts`](../tests/e2e/crm.spec.ts); the Google setup wizard, missing-scope state and diagnostics: [`google-setup.spec.ts`](../tests/e2e/google-setup.spec.ts).
- Connections export import: [`crm-connections-parse`](../tests/unit/crm-connections-parse.test.ts), [`crm-connections`](../tests/integration/crm-connections.test.ts), [`connections-import-card`](../tests/unit/connections-import-card.test.tsx), and end to end [`crm-connections.spec.ts`](../tests/e2e/crm-connections.spec.ts).
- Wizard state machine, error mapping, tokeninfo verification and the revoke outcome: [`google-setup-wizard.test.ts`](../tests/unit/google-setup-wizard.test.ts); diagnostics model and redacted report: [`diagnostics-model.test.ts`](../tests/unit/diagnostics-model.test.ts).

## Known limitations

- Contacts come from the review queue (imported from a worksheet); new rows are offered only for queued contacts that the target sheet does not contain.
- The import, the preview and appends all read the first 5,000 data rows (`MAX_DATA_ROWS`). Contacts and duplicates below that are not seen. A sheet filled to that row blocks appends; one with blank rows there and more data below does not.
- A concurrent edit landing in the target rows between the pre-write read and the write is detected afterwards (conflict), not prevented.
- The mapping editor appears after opening the spreadsheet link (the panel does not keep the spreadsheet ID, so reopening the link is needed to change the mapping of the configured worksheet). ICP segments and projects are still edited as JSON.
- The free-text professional fields (role, company, location) are stored as typed. They are screened for sensitive traits only when used as evidence for a per-project ICP.
- The sensitive-trait lists are word-based and cannot catch every phrasing, language or proxy. They can also refuse a harmless value (a religious publisher's industry), which then counts as missing.
- Project keywords are whole words: negation, inflected forms and unlisted synonyms are not understood, and a keyword inside a sentence without spaces (Chinese, Japanese) is not found.
- A row that moves between preview and write (for example the owner sorts the sheet) is reported as a conflict rather than followed to its new position; nothing is written to the row now at the old position (tested).
- Not verified against the live Google Sheets API (the owner-run [live test](LIVE-SHEETS-TEST.md) is authorized but not yet executed). The API shapes above (multi-link cells, chips, whether `hyperlink` is set for `HYPERLINK` formulas, `backgroundColorStyle`, formula cells, grid limits, error bodies, `Retry-After`, protected-range text, revoke statuses) are modelled from Google's documentation in fakes and the e2e mock only.
