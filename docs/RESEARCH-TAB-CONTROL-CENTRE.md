# Research tab control centre

Status: **Implemented, fixture-certified; live NOT executed.** Unit, integration and Playwright tests use synthetic links, fake tabs and the local mock chat pages only. No real provider page, conversation or project was used.

Where: **Loop** page → **Tab control centre**. It extends the existing session tabs ([owner guide §4](RESEARCH-OWNER-GUIDE.md#4-session-tab-preferences)) and the control centre (§9a); it is not a second tab manager. Code: `src/research/loop/tabInventory.ts` (pure), `src/research/loop/sessionTabs.ts`, `src/background/loopTabCentreRoutes.ts`, `src/ui/components/loop/TabControlCentre.tsx`.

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
| A real Chrome restart of an installed extension; real provider tab titles | — | needs owner live check |
