# Listing open tabs with a filter, without the model

**Status: Implemented.** Synthetic tests only (unit, integration and Chromium e2e). Not live-certified: the owner's live regression below has not been rerun on a build with this change.

You can ask for a list of tabs, narrowed to one site, one project or one window. **Only tabs the task owns can be listed: the tab it started on and the tabs it opened** ([SECURITY.md](SECURITY.md), [PR 285](https://github.com/guillaumelauzier/browserAgent/pull/285)). A filter narrows that list and never adds to it. Another open tab on the same site, or a project's tab the task does not own, is not listed, and the answer says so.

The agent reads the browser's own tab records and filters them in code. No page is opened or read, nothing is switched, closed or navigated, and no model is called.

## Live regression that led to this

Live regression on build `051d18d0963e`, reported by the owner on 2026-12-20:

> List all open browser tabs belonging to 127.0.0.1:4173, including their tab IDs, titles and URLs. Do not switch, close or navigate any tabs.

It ran in 21 ms with zero model calls, but returned all nine open tabs, including unrelated private conversation URLs. It left out the Chrome tab IDs and still marked the objective met. The read path listed every tab and ignored "belonging to 127.0.0.1:4173". It also had no tab IDs, and a completed read counted as "met" whatever the request said.

## What you can ask

| Filter | Example phrasings |
|---|---|
| Origin (host and port) | "List all open tabs belonging to 127.0.0.1:4173" · "List the tabs on http://localhost:5173" |
| Hostname, any port | "List the tabs on example.test" · "List the tabs on 127.0.0.1" |
| Port | "List the tabs on port 4173" |
| Several origins | "List the tabs on example.test or 127.0.0.1:4173" |
| Configured project (#66) | "List the tabs of the Alpha project" · "List tabs for project "Big Data"" |
| Window | "List the tabs in this window" · "List the tabs in window 12" |
| Tab IDs | "List only tabs 41 and 72" |
| What to show | "…with their groups" (tab and window IDs are always shown) |

Filters can be combined ("the tabs of the Alpha project on research.example.test"). A tab must then match all of them.

- **Origins are exact.** A hostname matches only that hostname, never a subdomain or a look-alike. `example.test` does not match `app.example.test`, and `127.0.0.1` does not match `localhost`. When you name a port, only that port matches, and the default ports 80 and 443 count. When you name a scheme (`http://`), it must match too. Only `http` and `https` tabs can match.
- **A project's tabs** are the tabs the session-tab manager (#66) has associated with that project's conversations. The project name must match exactly, ignoring case and spacing.
  - Tabs whose association is marked missing are not counted.
  - A tab of another project, or an unassociated tab on the same site, is never counted as the project's.
- **"This window"** is the window of the tab the task started on.

## What you get

```
Open tabs (1):
- Tab 101 (window 1): Local app — home — http://127.0.0.1:4173/ (active in window)
Filter: on 127.0.0.1:4173. Only tabs this task started on or opened can be listed; other open tabs were not considered.
Tab, window and group numbers are Chrome's own IDs, not positions in this list.
```

- A tab ID stays the same while the tab is open, but Chrome does not keep it across a browser restart. With groups, each tab shows its group's ID and title, or "no group".
- The task's own tabs that do not match are **counted only**. Their titles and addresses are never shown, kept on the task, written to its log, or sent to a model.
- An empty list means that none of the task's own tabs match. It does not mean that no such tab is open.
- A plain request ("List my open tabs") lists the task's own tabs, with no filter line.

## When a filter cannot be applied

A qualifier is never ignored. When the request narrows the list in a way this feature cannot apply, the agent lists **no tab at all**, never every tab. It says which words it could not apply, and reports the objective as **not met**. This happens when:

- the request uses a qualifier that is not one of the supported filters ("belonging to the staging server", "from my bank", "whose title mentions invoices");
- the request names a project that is not configured, or a name that two projects share;
- the request filters by project in a build without the session-tab service;
- the window of the starting tab is not known.

A question about the tabs ("Which tabs on 127.0.0.1:4173 are about settings?") is still answered by the model in one call with no tools. The origin, project and window filters are applied before that call. The model then only sees the matching tabs this task may use (the tab it started on, or tabs it opened), as before.

## Privacy (#44)

- Only matching tabs reach the answer, the task record or a model prompt. A private conversation URL in another tab stays out of the task results.
- The diagnostics export contains only the status and counts (`tabInventory: { status, listed, excluded }`). It never includes the filter, which can name a project, and never any title or address. The report's objective text uses fixed sentences and counts only.
- Group titles are read locally with `chrome.tabGroups`. Project associations come from local storage and never leave the device.

## For developers

- **Parsing, filtering and the answer:** [src/agent/tabScope.ts](../src/agent/tabScope.ts). These are pure functions:
  - `parseTabFilter` parses the request;
  - `onOrigin` does exact origin matching;
  - `applyTabFilter` applies the filter;
  - `formatTabInventory` builds the answer;
  - `projectTabsFrom` resolves a project's tabs.
- **Scope:** `decideScope` (in [src/agent/scope.ts](../src/agent/scope.ts)) puts the filter on the task's `page_read` scope as `scope.tabFilter`. An origin in a tab list ("tabs on example.com") is a filter, not a site to visit.
- **Orchestrator:** `ExecutionOrchestrator.scopeTabs` applies the filter to the owned tabs `perform` returns (`visibleTabs`, applied at dispatch), before `task.variables.__tabs` is set. It uses `projectTabs` and `tabGroupTitles`, which `extension/background/index.ts` wires to `SessionTabService` and `chrome.tabGroups`.
- **Objective:** `computeReport` reports a scoped list as met only when its filter was applied (`task.tabInventory.status === 'listed'`).
- **Tests:**
  - [tests/unit/tabScope.test.ts](../tests/unit/tabScope.test.ts);
  - [tests/integration/tab-inventory-scope.test.ts](../tests/integration/tab-inventory-scope.test.ts): nine tabs in two windows, two projects and two private-conversation canaries;
  - [tests/e2e/tab-inventory.spec.ts](../tests/e2e/tab-inventory.spec.ts): real Chrome tab IDs, an unowned tab on the same origin, and a tab on another origin.
