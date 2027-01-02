# Run panel: start a check without writing JSON

Issue: #370. Code: `src/capabilities/`, `src/background/capabilityRoutes.ts`,
`src/ui/components/run/`. The panel is at the top of the Workflows page.

## For the owner

1. Create a project with its sites in Settings ([projects](PROJECTS.md)).
2. Open the site, then **Workflows → Run a check**. Write a goal, or fill in
   the form. The goal is read by fixed English rules, without a model. It only
   fills in the form, and the panel lists what a run will not do.
3. **Review the plan** shows the project, environment, pages, exclusions,
   limits, what stays on this device and what is sent. Nothing has run yet.
4. **Approve and start in the active tab.** The page open in that tab is
   replaced. Findings appear page by page. You can pause, resume and stop.

**Check several pages at once, in background tabs** is faster for many pages and
leaves your tab alone. The run opens at most 3 tabs for one site (4 for a
project, 5 in all) and closes them. A background tab is not drawn: fonts, videos
and images that load only when visible may not be checked, and nothing is
reported about them. The QA report of an audit names this gap. Choose the active
tab for a page where these matter.

**A picture may take, in seconds** is your own time limit for pictures, in a smoke
check and an audit. There is no default: empty means that pictures are not
timed. It counts from the request of a picture to its end, as this browser on
this computer sees it, so choose what you accept there. A page over the limit is
loaded again without the browser's stored files, 3 loads at most. Only a picture
over the limit in two of them is a problem, so one hiccup of the network is not.
Each load counts towards the page limit of the project. It needs the page in
front, and at least that many seconds per page. See
[time of pictures](QA-RUNTIME-CHECKS.md#time-of-pictures).

After a run, **Review unfinished pages again** prepares a new plan with only
the pages that have no result. It needs its own approval.

## What can run

| Kind | State |
|---|---|
| Quick smoke check | Available: does the page answer, and do its files, images, fonts and videos load. Uses the [runtime check](QA-RUNTIME-CHECKS.md) and stores [findings](QA-FINDINGS.md). Reads only. Saves a [QA report](QA-REPORTS.md) |
| Full UX audit | Available: the smoke check, plus [layout](QA-VISUAL.md) at the current window size and an [accessibility scan](QA-ACCESSIBILITY.md). Reads only. Saves a [QA report](QA-REPORTS.md) |
| Site map and coverage (#348) | Available: finds the pages of the site from the start pages, its sitemap and its visible links, and shows what was opened, what was not and why. See [site coverage](SITE-COVERAGE.md). Reads only. Saves a [QA report](QA-REPORTS.md) |
| CRM review | Available once a worksheet is chosen in the CRM panel: reads it again and prepares the changes. See [below](#crm-review) |
| Job shortlist and drafts | Available once you brought a job for a candidate profile on the Applications page. See [below](#job-shortlist-and-drafts) |
| Retest, business research | Listed as unavailable. They need their own adapters |

Not done here: other window sizes and external writes. Only the site map opens
links that were found on a page.

## The full UX audit

It checks the pages you list, once each. It presses, scrolls and fills in
nothing, so it does **not** cover: phone and tablet sizes,
real key presses, content that appears only after an action, controls below the
visible part being covered by something, user journeys ([#349](QA-JOURNEYS.md))
and wording for an audience (#353). The audience you enter is a label on the
findings; it changes no check.

Pictures are off by default. When you turn them on, the audit takes a masked
picture of the visible part of each page and compares it with the one you
approved. See [Visual checks](QA-VISUAL.md#from-the-panel).

* There is one finding per rule and page. It names up to 5 of the elements.
  A definite failure is a problem, a doubt is "to judge", and what a rule could
  not look at is "not checked". None of the last two counts as passed.
* A page that moves to another address during the check fails, and its results
  are dropped. A site your domain policy blocks is not read. A frame is scanned
  for accessibility only when it belongs to the site and the project allows its
  address.
* When the run ends, also when you stop it, its results become one report on the
  **QA** page, with what was not covered. From there you can export it, draft
  GitHub issues with their own approval, and [retest](QA-RETESTS.md): some
  loading problems can be checked again by the extension, for layout and
  accessibility you enter the result yourself. A run without any
  result saves none. The QA page keeps the last 20 reports.
* A report names the build of the site only when the [retest setup](QA-RETESTS.md#own-reports)
  of the project says where the page shows it. Without a build its findings
  cannot be retested.
* Deleting a project deletes its runs and pictures here, but not its reports. Delete those on
  the QA page.

## CRM review

It does what **Import** and **Preview changes** do in the CRM panel
([CRM workflow](CRM.md)), as one run: it reads the chosen worksheet, and
the project worksheets set up there, through the connected Google account,
refreshes the review queue and prepares the changes. Then **Open the CRM review**
leads to them.

* It takes no tab and opens no page or profile. The plan names the worksheet.
* It **approves nothing and writes nothing to a sheet**. Both stay in the CRM
  panel, with their own rules.
* It covers the whole worksheet, whatever project the run belongs to. The
  project only holds the run and its approval.
* When another worksheet is chosen after the review, the run does not start, or
  stops. It also refuses while a sync you approved is not finished.
* The run keeps numbers, the names of the spreadsheet and the worksheet, and a
  key that names nothing. Contacts stay in the CRM, with its retention.
* Stopping it in the middle can leave a refreshed queue, or a proposal that
  nobody approved. Neither changes a sheet.

## Job shortlist and drafts

It compares the jobs you brought on the Applications page with the verified facts
of one candidate profile, and saves drafts for the best ones
([job search](JOB-SEARCH.md), [candidate profile](CANDIDATE-PROFILE.md)). Then
**Open the jobs** leads to them.

* You choose the profile, the kind and language of the drafts, and how many: 0 to
  10. The jobs and the ranking preferences come from the Applications page.
* It opens no page, fills in no form, **submits nothing** and uses no model. A
  job found elsewhere still has to be brought by you.
* A draft states verified facts only and stays in the candidate profile, where
  you review it. A job with a warning, or that you already applied to, gets none.
  A draft you already have for the same job, kind and language is not replaced.
* When the jobs or the preferences change after the review, the run does not
  start, or stops. Drafts it saved before that stay.
* The run keeps numbers only. The name of the profile is shown in the plan and is
  not kept.

## Registering a feature

Write a `Capability` (`src/capabilities/types.ts`) and add it to the list in
`extension/background/index.ts`. The panel has no other knowledge of it, except
its settings fields. A capability:

* names the project actions it needs, and refuses unknown settings;
* reports whether it is available, asked again at every review and start;
* does one page per call and **only reads**, because a page may be repeated
  after an interruption;
* opens pages through `BrowserController` with the project run, so policy,
  approval, scope, limits and audit apply;
* may set `oneItem` when it cannot know its pages before it starts. It then gets
  all start pages in one call, saves its own progress and goes on from it when
  the call is repeated;
* returns redacted observations only;
* may set `report`: a run that ends is then saved for the QA page, with what
  this kind never covers.

A feature that works on records instead of pages is a `RecordCapability`. Its run
is one item without a tab. It names its `source`, which the owner sees in the
plan; the background compares its key at the start and right before the work, and
checks the approved project plan again, because no page guard sees this run.
`prepare` only prepares, may be repeated, and returns numbers with a label: no
name, address or value of a record. What only the plan may show goes into
`detail`. `open` names the panel where the owner goes on.

An external write needs its own approval contract. The approval of a run never
covers one.

## Rules the background enforces

* The panel sends a plan id, its digest and, for pages, a tab. Feature, settings and pages
  come from what was stored at the review.
* A plan starts at most once. A double click, a second panel or a repeated
  message returns the run that exists.
* A changed project, an expired or used-up plan, a changed account or a closed
  tab stops the whole run. Another refusal blocks only its page. A background
  tab that is closed costs only its page, which is tried again.
* Background tabs belong to the run before they show a page. A new worker closes
  the ones an earlier worker left open. See [read scheduling](READ-SCHEDULING.md).
* Order, retries, waiting times and records come from [item runs](ITEM-RUNS.md).
  A run is held only while it works.
* After a worker restart a run that was working continues with the open pages;
  the interrupted page is read again. A paused run stays paused. After a browser
  restart the project rules end the run, and the reason is shown.
* One worker on the browser. While an agent task, a workflow run or a
  [retest](QA-RETESTS.md) works, **Start** and **Resume** are refused with the
  reason, and nothing is approved or opened. While a run works, those are
  refused in the same way. A paused run, or one that waits for a retry, holds
  nothing, and checks of two projects may work side by side. A run that would
  continue by itself, after a wait or a worker restart, is shown as waiting with
  the reason and looks again every minute.
* An alarm brings the worker back while a run works or waits for a retry.

## What is shown

The view is always built from the stored records, so it is the same after a
restart. Working time leaves out pauses and waits. The remaining time is an
estimate: the mean time of the finished pages, or the setting before the first.

"Since the last run" compares with the last finished run of the same project,
environment and kind, in the same kind of tab. *No longer seen* means the same check ran on every page
where it failed before; otherwise the finding is listed as *not checked again*.

## Storage

Local only. `chrome.storage.local`, key `capabilityRuns`: runs, last settings
per project and kind, and a random name per project for findings. Item records:
database `browser-intelligence-agent-item-runs`. The last 10 ended runs per
project are kept. Runs of a deleted project are deleted when the panel is next
opened.

## Evidence and limits

The job shortlist is tested with synthetic people and jobs: integration and jsdom
tests, and `tests/e2e/capability-job-shortlist.spec.ts` in Chromium.

The CRM review is tested on synthetic contacts only: unit, integration and jsdom
tests, and `tests/e2e/capability-crm-review.spec.ts` in Chromium against a mock
of the Google API, up to an approved write in the CRM panel. No live Google
account was used.

Unit, integration and jsdom tests on synthetic projects, and
`tests/e2e/capability-runs.spec.ts` in Chromium: keyboard only at 320 px, a
page with status 404, a second run compared with the first, a double start, and
a worker stopped in the middle, and an audit of a page with three known
problems up to its report. No live site was used and no screen reader was
tried. A run in the active tab needs that tab in front, because Chrome delays
work in background tabs. For runs in background tabs: a tab closed in the
middle, the limit of 3 tabs, no tab left open, and the same results as in the
open tab in really hidden tabs (`npm run bench:background-audit`).
