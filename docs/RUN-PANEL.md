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

After a run, **Review unfinished pages again** prepares a new plan with only
the pages that have no result. It needs its own approval.

## What can run

| Kind | State |
|---|---|
| Quick smoke check | Available: does the page answer, and do its files, images, fonts and videos load. Uses the [runtime check](QA-RUNTIME-CHECKS.md) and stores [findings](QA-FINDINGS.md). Reads only |
| Full UX audit, retest, CRM review, job shortlist, business research | Listed as unavailable. They need their own adapters |

Not done here: screen sizes, issue drafts, exports, external writes, opening
links that were found on a page.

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
* returns redacted observations only.

An external write needs its own approval contract. The approval of a run never
covers one.

## Rules the background enforces

* The panel sends a plan id, its digest and a tab. Feature, settings and pages
  come from what was stored at the review.
* A plan starts at most once. A double click, a second panel or a repeated
  message returns the run that exists.
* A changed project, an expired or used-up plan, a changed account or a closed
  tab stops the whole run. Another refusal blocks only its page.
* Order, retries, waiting times and records come from [item runs](ITEM-RUNS.md).
  A run is held only while it works.
* After a worker restart a run that was working continues with the open pages;
  the interrupted page is read again. A paused run stays paused. After a browser
  restart the project rules end the run, and the reason is shown.
* An alarm brings the worker back while a run works or waits for a retry.

## What is shown

The view is always built from the stored records, so it is the same after a
restart. Working time leaves out pauses and waits. The remaining time is an
estimate: the mean time of the finished pages, or the setting before the first.

"Since the last run" compares with the last finished run of the same project,
environment and kind. *No longer seen* means the same check ran on every page
where it failed before; otherwise the finding is listed as *not checked again*.

## Storage

Local only. `chrome.storage.local`, key `capabilityRuns`: runs, last settings
per project and kind, and a random name per project for findings. Item records:
database `browser-intelligence-agent-item-runs`. The last 10 ended runs per
project are kept. Runs of a deleted project are deleted when the panel is next
opened.

## Evidence and limits

Unit, integration and jsdom tests on synthetic projects, and
`tests/e2e/capability-runs.spec.ts` in Chromium: keyboard only at 320 px, a
page with status 404, a second run compared with the first, a double start, and
a worker stopped in the middle. No live site was used and no screen reader was
tried. Chrome delays work in background tabs, so keep the tab in front.
