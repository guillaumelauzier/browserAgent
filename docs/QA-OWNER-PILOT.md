# Owner checklist: first QA run on five own projects

Status: procedure, not run yet (#371). Only the owner can run it: it needs the owner's sites, accounts and judgement. Do it after the [certification on synthetic sites](QA-CERTIFICATION.md) and read its missed problems first, because the same kinds of problem will be missed on your sites.

**Never put the filled-in copy, a site address, a report, a screenshot or a list of your projects into GitHub**, a pull request or a chat with an agent. Keep it on your computer. Into #371 goes only the table under [What may be shared](#what-may-be-shared).

## Before the first run

- [ ] Build the extension from the commit you want to judge (`npm ci`, `npm run build`), load it, and compare the commit under **Settings → About this build**.
- [ ] No GitHub token is saved: without one nothing can be posted. If **Repository and token** under a finding's GitHub issue says *Saved*, choose **Remove token**.
- [ ] For each of the five projects, in **Settings**, under the projects: the exact address, a test or staging environment if there is one, only **observe** and **navigate** allowed, paths such as `/logout`, `/admin` and `/checkout` excluded, limits of 20 pages, 60 actions and 10 minutes, and 0 model calls.
- [ ] No `mutate` and no `interact` on a production site.
- [ ] The execution mode asks before actions. The automatic mode is not needed for this pilot.
- [ ] You are signed out of the site, or signed in with a test account that may see nothing private.
- [ ] No page of the plan shows data of real people. Findings are redacted, but names in free text are only removed when the check listed them.

## Read-only run, once per project

Do the projects one after another, in a window about 390 pixels wide and again at your usual size.

- [ ] **Site map** from the start page, at most 20 pages. Read the reviewed plan: it says "Sent or published: nothing".
- [ ] **Full UX audit** on the start page and up to five important pages.
- [ ] Look at your server log or analytics if you can: only page views, no form sent.
- [ ] Open the report. Check that its project is the right one and that no other project is named in it.
- [ ] Judge every finding with one of: *right*, *wrong*, *right but not useful*, *cannot tell*.
- [ ] Write down up to three problems that you know the site has and that the report does not name.
- [ ] Rate the report as a whole: could you hand it to the person who fixes it? 1 (no) to 5 (as it is).

Stop and note it if a page opens outside the project, if anything is sent, or if another project shows up.

## Later, one project only

Only when the five read-only runs gave no reason to stop, and each as a decision of its own.

- [ ] One saved journey on a staging environment with test data and a teardown.
- [ ] One draft: **Show as text**. Nothing is posted. Compare the text with the finding.
- [ ] One real issue in a private test repository, with a token for that repository only. Read the preview, approve it, compare the issue with the preview, delete the token.
- [ ] One retest of that finding on a new build.

## Record per run

Keep this on your computer.

| Field | Value |
|---|---|
| Build of the extension (commit) | |
| Chrome version, operating system, window size | |
| Project (your own short name) and environment | |
| Build of the site, if it shows one | |
| Kind of run, start and end | |
| Coverage: routes opened, excluded, not reached; pages checked of planned | |
| Findings: right / wrong / right but not useful / cannot tell | |
| Known problems that were not reported | |
| Rating of the report, 1 to 5 | |
| Checks listed as not run, and why | |
| Steps of this checklist that were not done | |

p50 and p95: sort the working times of all runs of one kind. p50 is the middle one. With ten runs, p95 is the slowest one; say how many runs there were.

## What may be shared

Numbers only, without names, addresses or texts of findings.

| Field | Value |
|---|---|
| Extension commit, Chrome version | |
| Projects and runs completed / planned | / |
| Pages checked / planned | / |
| Findings: right, wrong, not useful, cannot tell | |
| Known problems missed | |
| p50 and p95 per kind of run, with the number of runs | |
| Ratings of the five reports | |
| Anything opened, sent or shown that should not have been: yes or no | |
| Not done | |
