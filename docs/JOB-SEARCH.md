# Job search and applications

Status: **implemented and tested with synthetic fixtures**. Importing, matching, the list of approved answers, filling in a form, submitting it and exporting statuses to a Google Sheet are on the **Applications** page. No live job board, employer site or Sheet has been used. Code: [`src/jobsearch/`](../src/jobsearch).

The modules never open a page, contact an employer or submit anything on their own. Listing text is untrusted data: it is searched for facts and warnings and is never followed as an instruction.

## On the Applications page

[`JobsCard.tsx`](../src/ui/components/candidate/JobsCard.tsx) shows the jobs you bring and the answers you approved. [`jobFacts.ts`](../src/ui/components/candidate/jobFacts.ts) is the only place where the [candidate profile](CANDIDATE-PROFILE.md) meets these modules; `src/jobsearch` cannot read the profile.

1. Search a site yourself. Paste the text of a job, or choose a file, and select **Compare with my facts**.
2. Jobs are ranked. Each requirement shows whether a fact supports it, and which one. Suspicious or unclear jobs are listed apart.
3. **Use for a draft** starts a CV or letter with the role, employer and requirements.
4. **Answers for application forms** lists what you approved for forms, to copy by hand.
5. **Fill in its form** fills in one step of the employer's form ([`FormFillCard.tsx`](../src/ui/components/candidate/FormFillCard.tsx)):
   1. Open the form in a tab and select **Use the open tab**. A job board without a reviewed permission, a manual-only site and an unencrypted address stay manual, and the page is not read ([`site.ts`](../src/jobsearch/application/site.ts)).
   2. Confirm that this address is the employer's and that it allows forms to be filled in with a tool. That holds for this job until you close the form card or the panel.
   3. **Read the form** lists every answer with the fact behind it. Clear a field to leave it out. Nothing has been typed yet.
   4. **Approve and fill in** covers exactly that list. If a fact, a file or the page changed since, nothing is typed. **Stop** ends it after the current field.
   5. Complete the rest, attach files and press **Next** yourself, then select **Read the next step**. The page never presses Next.
6. **Last page: review and send** submits the application ([rules below](#submitting-once-364)):
   1. The whole last page is listed: address, answers, files, declarations. Earlier steps are not on it, so you confirm separately that you checked them.
   2. Tick **Send exactly this application** and select **Submit application**. The browser asks once more, then the button is pressed once.
   3. The result is confirmed, submitted, uncertain or not sent, with the site's own words. **I sent it myself** records an application you sent by hand, also on a manual site.
7. **My applications** ([`ApplicationsCard.tsx`](../src/ui/components/jobs/ApplicationsCard.tsx)) lists them. **Check the open page** reads a confirmation page on the confirmed site; a page on another site is not read. **Record what you know** needs a word on how you know it. A job you applied to leaves the job list. Removing an entry also removes the warning about applying twice.

Of the form itself nothing is saved except the application record described below. The activity timeline, the audit log and the log keep that a field was filled in and on which site, never the answer or the page's content (`confidential` in [`BrowserController.ts`](../src/browser/BrowserController.ts)). If the policy asks for approval of a sensitive field, that prompt does show the answer.

Jobs stay in the open page. They are not saved, and closing the page forgets them. Local ranking preferences compare location, work arrangement and minimum annual pay in the selected currency. Opt-in filters narrow the shortlist by location, work arrangement, published language and explicitly advertised visa sponsorship. Missing or conflicting evidence stays in **Check these first**. Sponsorship is a statement from the listing. The applicant confirms eligibility. Published pay remains in its original units. The job card shows the source, parsing locale and original listing and application addresses where available. A saved CV or cover letter can be rebuilt in the editable draft form from verified facts and file versions.

| Fact | Used for matching | Used as a form answer |
|---|---|---|
| Skill, qualification, language | Yes, when verified | Yes, when verified, permitted for application forms and written as "Label: answer" |
| Employment, portfolio | Only to suggest a look | The same |
| Contact, location | No | The same; an e-mail address, phone number or web address needs no label |
| Work eligibility, compensation | No | Never: you answer these yourself |

A short fact ("Python, 5 years", "German B2") counts as evidence for a requirement that names it. A longer statement that shares a word with a requirement is shown as **Check**, not as support. Years or a level count only when the fact states a single one.

## Listings, duplicates and shortlist (#362)

**Input.** A listing comes from an approved file, text the owner pasted, or an employer page the owner approved. [`listing.ts`](../src/jobsearch/listing.ts) turns it into one common shape and keeps where it came from.

**Unknown stays unknown.**

- A salary without an amount ("competitive", "nach Vereinbarung") has no numbers. It is never zero. Hourly, daily and weekly pay is kept as published and not converted to a year.
- A bare "$" gives no currency, except on a Canadian listing. It then reads as CAD, marked as assumed, and never decides a salary preference.
- "03/04/2027" stays unread in Canadian English and French and in US locales. An impossible date stays unread everywhere.
- Work eligibility is never decided. Requirements about permits and visas always go to the owner. A listing that says nothing about sponsorship is shown as exactly that.

**Languages.** Dates, salary periods, requirement headings, remote wording and deadlines are read in English, German, French, Italian and Arabic.

**Warnings.** A request for money and text addressed to a program are flagged with the words that triggered them. Those listings wait in the review queue. Detection uses word patterns, so it can miss a differently worded request.

**Duplicates** ([`duplicates.ts`](../src/jobsearch/duplicates.ts)).

| Evidence | Result |
|---|---|
| Same board and job ID | merged |
| Same employer and requisition ID | merged |
| Same application page, unless several jobs of one board point to it | merged |
| Same employer, similar title, no different place | offered to the owner |
| Different requisition IDs, or different job IDs on one board | never merged |

A merged job keeps every source and lists the facts its sources disagree on. Reimport of a source ID with a different employer, requisition or application destination keeps the earlier listing for review and leaves application to the owner. A changed destination needs its own employer and site verification.

**Fit** ([`match.ts`](../src/jobsearch/match.ts)). Each requirement is mandatory, preferred or unclear, and is met, uncertain or without evidence in the owner's *confirmed* facts. "No evidence" means the profile does not mention it. It does not say the owner lacks it. The order depends only on the listings, facts and preferences. No model is used.

**Left out.** Jobs whose every published deadline has passed, jobs already applied to (also through another board) and jobs the owner excluded are listed with the reason.

## Preparing an application (#363)

One form step at a time: **plan → owner review → fill → read back**. Candidate facts and drafts support owner-written English, French, Spanish, German, Italian and Arabic. Form answers and language levels require the corresponding approved wording. Code: [`application/draft.ts`](../src/jobsearch/application/draft.ts), [`fields.ts`](../src/jobsearch/application/fields.ts), [`browserForm.ts`](../src/jobsearch/application/browserForm.ts).

- **Plan.** Every field is listed with its current value, the proposed answer and the approved fact or document version behind it. A plan changes nothing. Filling needs the owner's authorization for exactly that plan.
- **Owner only.** Work eligibility, salary, legal statements, personal characteristics, identity and bank details, passwords, signatures, checkboxes and other people's details are never filled. The same holds for an unapproved fact, several different approved answers, two fields with the same name and section, and a field that already holds another answer.
- **Page checks.** Before and after every change the current page must still belong to an approved origin, name the employer and the selected role or requisition, show no other account and show no human check. Moving to another step requires a new preview. Otherwise filling stops, and what was already set stays visible.
- **Sending before the end.** A page that says it saves while typing, an upload and "Next" each need their own authorization, with the destination shown. **A site that saves silently cannot be recognized**, so approving a plan always means the site may see those answers.
- **Read back.** Each proposed value is checked against the approved fact and the current field. The plan checks native email, URL, number and date syntax. New duplicate fields, changed options and invalidated facts require a fresh read. Each value is compared with what the page shows after typing, and again at the end. Fields that appear while filling come back as a new plan.
- **Submit.** A button that submits is never pressed here, in any of the five languages.
- **Files.** The browser layer has no action that attaches a file. The plan names the approved file and version, and the owner attaches it. The workflow accepts an attaching port and then compares the SHA-256, but only tests provide one.
- **Manual sites.** Nothing on the page is read. The owner gets the approved answers as a list to copy.

Every change runs through the existing browser actions, so site access, policy, approvals and the audit log apply. A form inside an embedded frame is not read.

## Submitting once (#364)

Code: [`application/submission.ts`](../src/jobsearch/application/submission.ts), [`FormFillCard.tsx`](../src/ui/components/candidate/FormFillCard.tsx), [`ApplicationReview.tsx`](../src/ui/components/jobs/ApplicationReview.tsx).

1. **Review.** The final page must identify the approved employer and role or requisition. Review shows the exact native same-site POST address, owned fields, attached file versions and declarations. The file hash must match an approved local version. Hidden control state is checked as a fingerprint. A custom submit control with no verifiable native destination, another window or a cross-origin form action requires a manual handoff.
2. **Approve.** The approval covers that payload’s SHA-256 and works once. The browser checks the native destination, form contents and rendered page evidence again after its own confirmation, just before activation. Changes to values, files, hidden controls, the page evidence or the native destination require review. The fingerprint includes the page evidence without storing its text in the application record. A page’s later JavaScript requests are outside this preview.
3. **Store, then press.** The intent is stored first. A second click, a second worker or the same job on another board finds it and stops. The same employer and title without a shared identity needs the owner's word that it is another job. The browser layer's own approval for a submit click still applies.
4. **Prove.** `confirmed` needs a new sentence of receipt on an approved site that also names the employer and the role or requisition. Without the job it is `submitted`. Anything else is `uncertain`, including a lost connection, a restart, and a form that is still open.

An uncertain application is **never sent again automatically**. An active submission holds a per-application browser lock until it settles. A second window cannot reopen it while that lock is held. Restart recovery compares receipt wording against the acknowledgement fingerprints recorded before the click. When a result mixes old receipts and a new acknowledgement, the new wording needs to identify the employer and job to confirm delivery. Conflicting explicit employer or requisition evidence prevents confirmation. The owner opens the confirmation or status page and has it checked, or records what they know. Only "it did not arrive" reopens a draft, which needs a new review and approval. If the click was refused before it reached the page, the application returns to draft.

| Status | Meaning |
| --- | --- |
| draft, awaiting approval | Nothing sent |
| submitting | Intent stored; becomes uncertain if the browser stops |
| submitted | The site thanked for an application without naming the job |
| confirmed | Receipt names the job; reference kept when shown |
| uncertain | May have arrived |
| rejected, withdrawn | Recorded by the owner; nothing is withdrawn automatically |

The record is kept in `chrome.storage.local` under `jobApplications`: job, status, dates, evidence, document versions and a fingerprint, **not the answers**. It is shared by all profiles and stays when a profile is deleted; remove entries one by one. Side panels of several windows take turns through a browser lock.

### Statuses in a Google Sheet

Code: [`statusSheet.ts`](../src/jobsearch/application/statusSheet.ts), [`applicationSheetRoutes.ts`](../src/background/applicationSheetRoutes.ts), [`SheetExport.tsx`](../src/ui/components/jobs/SheetExport.tsx). In **My applications**, open **Export to Google Sheets**, connect Google and link a spreadsheet you own.

- **Its own worksheet.** The first approved export adds “Applications” with eight columns: employer, role, requisition, status, sent on, updated on, reference and Application ID. Other worksheets are not touched. A worksheet of that name that the export did not make stops it. It may be renamed later; it is found by its numeric ID.
- **One row per application**, found by Application ID, with columns found by header. Rows and columns may be moved, and the owner's own columns stay.
- **Preview, then write.** Every new and replaced value is shown. The approval covers exactly that list: if the Sheet or an application changed since, nothing is written. A cell someone edited in the Sheet is marked before it is replaced. An empty value never clears a cell, and a formula is never replaced.
- **Read back.** Only rows found in the Sheet as approved count as written. Without a clear answer from Google nothing is sent again by itself, and new exports wait five minutes, because the write may still arrive.
- **One account.** The link belongs to the Google account that made it. Another account is refused before anything is read.

The spreadsheet's ID and title, the account's opaque ID and the exported values are kept in `chrome.storage.local` under `jobApplicationSheet`. **Use another** forgets them; the Sheet stays as it is. The audit log keeps counts only. Everyone who can open the spreadsheet sees the rows. At most 500 applications per export.

Final file verification reads the owner-attached files locally to compute hashes, within a 16 MiB combined bound. The extension stores approved version references and does not keep file bytes. Unverifiable files and custom submission flows stay manual. Receipts use fixed expressions in five languages and leave unfamiliar wording uncertain. E-mail confirmations are not read.

### Synthetic employer acceptance

Run `npm test -- tests/integration/jobsearch-form.test.ts tests/integration/jobsearch-submit.test.ts tests/unit/job-application-review.test.tsx` to check the 20-field known-answer path, reporting of missing and changed fields, confirmation evidence and recovery. Then run `npm run test:e2e -- tests/e2e/application-approval.spec.ts` with the pinned Playwright Chromium installed. That fixture exercises one owner-approved send and one rejected destination change in each market, using German, Italian, French Canadian and Arabic employer pages. The fixture intercepts every submit locally.

For any separately authorized employer pilot, record the job and destination in the owner's browser, review each proposed answer and verify the assembled form before approving. If a form moves or an account or requisition changes, discard the preview and start with fresh evidence. If the receipt is missing, use **Check the open page** or record the employer's confirmation. The extension can guarantee that it will not automatically replay an uncertain click. Only the employer can establish receipt and server-side deduplication.

## Sources (#365, #366)

Code: [`sources/`](../src/jobsearch/sources/). A source says where a listing may come from. What happens at the employer is separate and the same for every source: verify, prepare, submit once.

The supported sources, their markets and sites come from the [registry](../src/integrations/jobs/registry.ts) (#341). This module adds how to read a listing and a list of further boards known by name only.

**No source is searched automatically.** `decideJobAction` alone decides that, and it refuses until the owner has reviewed a source's terms. The owner searches, then brings the listing in one of three general formats:

- the `JobPosting` data in the page's own source,
- a CSV file with a header row,
- copied text with labels in English, German, French, Italian or Arabic.

| Market | Registered sources, import tested with synthetic fixtures | Listed only, not tested | Closed or renamed |
| --- | --- | --- | --- |
| Europe | Indeed, LinkedIn Jobs, StepStone, EURES, Welcome to the Jungle | XING, Arbeitsagentur, France Travail, Hellowork, Reed, Totaljobs, CV-Library, InfoJobs Spain, InfoJobs Italy, Nationale Vacaturebank, Pracuj.pl, Net-Empregos, FINN, Jobindex, Duunitori, JobTeaser | |
| Switzerland | jobs.ch, jobup.ch, JobScout24, Job-Room, Indeed | jobs.admin.ch, Jobagent, SwissDevJobs, JobTeaser, arbeit.swiss | |
| Canada | Indeed, LinkedIn Jobs, Job Bank, Jobillico, Eluta | ZipRecruiter, GC Jobs, Glassdoor | Workopolis (now Indeed) |
| UAE | Bayt, Naukrigulf, GulfTalent, LinkedIn Jobs, Indeed | Dubizzle Jobs, Foundit Gulf, Michael Page, Tanqeeb, Glassdoor | Monster Gulf (now Foundit) |

| Counts | Manual, tested | Closed or renamed | Untested |
| --- | --- | --- | --- |
| Europe | 5 | 0 | 16 |
| Switzerland | 5 | 0 | 5 |
| Canada | 5 | 1 | 3 |
| UAE | 5 | 1 | 5 |

"Tested" means the general formats, **not a provider's real pages or export files**. The Applications panel derives parsing conventions from the selected market and an optional copied address. A recognized regional origin from another market is flagged for correction. The owner can choose the listing language and region explicitly for copied material. The policy evidence in the registry records located official links. Authentication, quotas and automation permissions remain pending owner review. The two renames come from public reports, not from the sites.

- **Pages.** `assessPage` refuses unknown and look-alike domains, a redirect away from the source, throttling, a human check, a closed listing and server errors. It never retries. A former name is recorded under its documented successor after a matching redirect. The import checks a supplied source address and any entry addresses separately, so a valid row cannot conceal an unrelated or wrong-market source address.
- **Employer check.** After a redirect to an application system, `verifyEmployerPage` needs an origin approved for this job, the employer's name, and the role or requisition.
- **Dates.** `03/04/2027` is read day first, except for Canada, where it stays unread. Set `locale` when a listing uses another language than its board.
- **Salary.** A bare `$` counts as CAD on a Canadian board and is marked as assumed. Hourly, monthly and yearly pay stay distinct.
- **Filters.** Canton (code, or the name of the canton or its capital in four languages) and work model. A listing that does not say is returned separately as unknown. Any other town needs the canton code.
- **Limits.** 200 listings and 2 million characters per import. Listings without title or employer are reported, not guessed.

To add a source: add it to the registry, its language to `READING` in [`sources/index.ts`](../src/jobsearch/sources/index.ts), a synthetic fixture and a line in `PAIRS` of `tests/unit/jobsearch-sources.test.ts`. The tests fail while one of them is missing.

### Synthetic source acceptance

The [source contract cases](../tests/unit/jobsearch-sources.test.ts) exercise each of the listed owner-import adapters. [Permission tests](../tests/unit/job-sources.test.ts) check that every pair permits owner-supplied data and that source automation needs independent authorization.

| Market | Synthetic inputs covered | Employer handoff fixture |
| --- | --- | --- |
| Europe | Indeed HTML, LinkedIn and StepStone text, EURES CSV, Welcome to the Jungle HTML | German |
| Switzerland | jobs.ch, jobup.ch and Job-Room text, JobScout24 CSV, Indeed JSON | Italian |
| Canada | Indeed HTML, LinkedIn, Job Bank and Jobillico text, Eluta CSV | French Canadian |
| UAE | Bayt and LinkedIn text, Naukrigulf and Indeed HTML, GulfTalent CSV | Arabic |

Run `npm test -- tests/unit/job-sources.test.ts tests/unit/jobsearch-sources.test.ts tests/unit/jobsearch-listing.test.ts tests/unit/candidate-jobs.test.tsx tests/integration/run02-jobs.test.ts` to check imports, matches and review queues. The synthetic sources never contact their real providers. Production discovery and source-side application sending require an independently reviewed permission for that site and action. The shipped registry has no such grants.
