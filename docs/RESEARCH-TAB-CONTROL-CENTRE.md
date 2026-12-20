# Research tab control centre

Status: **Implemented, fixture-certified; live NOT executed.** Unit, integration and Playwright tests use synthetic links, fake tabs and the local mock chat pages only. No real provider page, conversation or project was used.

Where: **Loop** page → **Tab control centre**. It extends the existing session tabs ([owner guide §4](RESEARCH-OWNER-GUIDE.md#4-session-tab-preferences)) and the control centre (§9a); it is not a second tab manager. Code: `src/research/loop/tabInventory.ts` and `src/research/loop/projectTabGroups.ts` (pure), `src/research/loop/sessionTabs.ts`, `src/background/loopTabCentreRoutes.ts`, `src/ui/components/loop/TabControlCentre.tsx`, `src/ui/components/loop/ProjectTabGroups.tsx`.

## What each control does

| Control | What happens | What never happens |
|---|---|---|
| Tab list | Every open browser tab: title, domain, address, a provider badge (GPT, PPLX, GEM, WEB), **Active** for the active tab of its window, **Duplicate** when another tab shows the same conversation, and the project session it shows. Tabs are grouped by project; tabs of no project are under **Other tabs**. Sessions with no tab are listed as **Missing**. | Badges are local text: no favicon or image is fetched. |
| Select all / by project / provider / role / duplicates, checkboxes | Builds a selection. | Selecting does nothing by itself. |
| **Open** a link | Opens a ChatGPT, Perplexity or Gemini page in a new tab. If a tab already shows that conversation, that tab is brought to the front instead. The domain policy is checked again before the tab opens. | Other sites are refused. Nothing is typed. |
| **Import several conversation links** | Paste up to 50 links. **Preview** shows each one: new tab, already open, repeated in the list, not a conversation, or not supported. **Open N tab(s)** opens only the new ones, in the background. More than 12 new tabs needs an extra confirmation; 30 is the hard cap. | No link opens before you confirm; no second tab for an open conversation. |
| **Assign / Reassign** (on a conversation tab) | Writes that tab's conversation into a project's configuration: a two-agent loop's coordinator, Perplexity or Gemini, or a researcher pool's existing researcher or a **New researcher**. It uses the same checks as the editors: provider must match, a conversation belongs to one session in one project, the loop must be paused, and a pool is saved by compare-and-set (refused if it changed since you looked). | A pool's coordinator changes only through a coordinator rollover. Nothing is sent. |
| Status per tab and project | Researcher status (Idle, Assigned, Researching, Replied, Delivered, Blocked, Paused, Needs you), active assignments, pending confirmations (the control centre's pending approvals) and blocked sessions, from the loop's stored records. | No page is read to build it. |
| **Restore** / **Restore missing tabs** | Reopens configured sessions that have no tab, through the existing session-tab open (same reuse, grouping and 12-tab confirmation). | Disabled and archived sessions stay closed. |
| **Close selected duplicates** | After you confirm, closes the selected tabs that repeat a conversation another tab already shows. | The tab kept for the conversation, and every other tab, stays open. |
| **Start** (per project) / **Start research for selected** | Starts the loops behind the selected projects or tabs through the existing authorized start gate and the guarded loop command (refused if the loop's status changed since you looked). Tabs not assigned to a session are refused with a reason. | No new execution path: the gate and the engine's own checks apply. |
| **Pause project / Resume project** | The loop's own pause and resume. | |
| **Pause session / Resume session**, **Pause/Resume selected sessions** | Pauses one session inside its loop. Nothing new is typed into a paused session; replies already on their way are still read. A paused required researcher holds its wave (owner decision: the wave waits). Stored with the loop, in this browser. | |
| **Agent task for each selected tab** | Starts one ordinary agent task per selected tab, with that tab, through the normal task entry point and its approvals. | Not used for research loops. |
| **Emergency stop** | The existing emergency stop: every loop stops; nothing new is sent. | |

## Project tab groups

Owner decisions 2026-12-19. `groupByProject` is **on by default**. Chrome tab groups are driven through the optional `TabGroupsPort` (`chrome.tabs.group`/`ungroup` and `chrome.tabGroups`, the existing "tabGroups" permission); without `chrome.tabGroups`, groups stay untitled and uncoloured and stored group ids are not reconciled.

| Control / behaviour | What happens | What never happens |
|---|---|---|
| Group per project | Title = the project's sanitized display name (≤ 40 characters). Colour auto-assigned from Chrome's nine colours by stable project order (oldest first; the first colour no other project uses, cycling after nine) and stored. New groups start expanded. | No URL or ID in a title. |
| Colour (per project) | The owner's colour is stored (`colorSource: owner`) and applied to the live group; a recolour in Chrome's own menu is stored as the owner's too (`chrome.tabGroups.onUpdated`, read back from the live group). | An owner colour is never reassigned. |
| **Collapse / Expand** | Stored per project and applied. Applied to a group when it is created or adopted; a later join does not undo a collapse made in Chrome. | |
| Mapped tabs join the group | On every open (save, restore, owner) with grouping on, and on **Move session tabs into group**: the tabs mapped to the project's sessions (opened, reused or adopted) are put into its group. A mapped tab in a group that is not any project's (the owner's own) stays there. | An unmapped tab is never moved. Reused tabs stay unowned (never closed by the extension). |
| **Open or restore selected projects** | Scope `{ kind: 'projects', projectIds }` through the existing `loopTabsOpen`: one preview, one confirmation above 12 new tabs, then staggered batches of 9 tabs one second apart (`batchSize`, `batchDelayMs`), each batch grouped. Hard safety bound: 120 new tabs per open (`MAX_SESSION_TABS_PER_OPEN`), refused above it. | The limit of 3 active projects governs research, not tab opening. |
| **Close group…** | `loopTabsGroupClosePreview` lists every tab with its fate. `loopTabsGroupClose` (requires `confirmed` and the status the owner saw): a running or waiting project is paused first with the guarded `loopCommand` pause (`expectedStatus`); a failed or stale pause closes nothing. Then the owner's tabs and unmapped tabs in the group are ungrouped and the tabs BrowserAgent opened (still on their conversation, including earlier coordinator generations) are closed. | Owner-opened tabs are never closed; tabs outside the group are untouched. |

**Group identity across restarts and windows** (`reconcileGroups`: on the start-up restore, on the group list, before grouping, and on `chrome.tabs.onAttached`):

1. A stored group id that still exists is kept.
2. Otherwise a live group is adopted only if its title equals the project's group title **and** it holds at least one of the project's mapped conversation tabs (re-bound by conversation first). A group with unrelated tabs only, a group another project claims, or a tie between two groups is never adopted.
3. Otherwise the stale id is dropped (also on `chrome.tabGroups.onRemoved`) and the next open creates the group. The stored colour and collapsed state are re-applied to an adopted group.

**Preferences migration.** Before this change every save wrote all six preferences, so a stored `groupByProject: false` cannot be told apart from the old default. Stored preferences without a version therefore take the new default (on) once; every other stored value is kept. Preferences are now saved with `prefsVersion: 2`, and an owner's `false` stays `false`.

Storage (`chrome.storage.local`, key `loop.sessionTabs`): `groups` (project → group id), `groupStyles` (project → colour, colour source, collapsed), `prefsVersion`. Nothing leaves the browser.

## Restarts

Chrome gives every tab a new id after a restart. Each time the centre is listed (and before the session-tab restore), remembered sessions are re-bound to the one open tab that shows their conversation. A conversation shown by several tabs is not re-bound (ambiguous). Re-bound tabs are adopted, not owned: **Close tabs opened by the extension** leaves them alone.

## Privacy

- Conversation links, tab associations, assignments and per-session pauses stay in this browser (`chrome.storage.local` and the loop store). Nothing here uses the network.
- The tab list shows addresses because you asked to see them. It is sent only to the extension's own pages, and is never logged, exported or put in diagnostics. The import preview sent back to the page contains no links.
- Use synthetic links when reporting problems.

## Fixture-tested vs needs a live check

| Behaviour | Evidence | Status |
|---|---|---|
| Inventory, selection, grouping, duplicates, import parsing, re-binding, selected-tab targets, status | `tests/unit/tab-inventory.test.ts` | fixture-tested |
| Routes, restart re-binding, duplicate prevention, import, assignment (loop and pool), start gate, per-project and per-session pause, emergency stop | `tests/integration/tab-control-centre.test.ts` | fixture-tested |
| UI | `tests/unit/tab-control-centre.test.tsx`, `tests/e2e/tab-control-centre.spec.ts` (real Chrome tabs, mock chat pages) | fixture-tested |
| Group colours, stability, reconcile decisions, close plans, staggered batches, preferences migration | `tests/unit/project-tab-groups.test.ts` | fixture-tested |
| Groups end to end against a fake Chrome with tab groups: restart with new tab and group ids (adopt, never duplicate, style re-applied), unrelated same-titled group not adopted, move mapped tabs, close (paused first, owned closed, owner tabs ungrouped, unrelated untouched), 54 tabs with one confirmation, selected-project restore | `tests/integration/project-tab-groups.test.ts` | fixture-tested |
| Real Chrome tab groups: default on, title, colours, recolour and collapse, owner tab joins, close from the dialog; a profile restart with Chrome's session restore re-adopting the group | `tests/e2e/session-tabs-groups.spec.ts` | fixture-tested (automated Chromium) |
| A real Chrome restart of an installed extension (group re-adoption with the owner's real profile, windows and session restore settings); a group dragged to another window; real provider tab titles; 54 real provider tabs | — | needs owner live check |
