# Research orchestration: owner configuration and live-testing guide

Status: owner guide for the M7 research loop with researcher pools, as of main `723d072` (2026-12-19). Everything it describes is **fixture-certified only** (fake chat pages, mock pages, fake Drive and register; see [M7 certification](M7-CERTIFICATION.md)). **Live certification: NOT EXECUTED.** The pilot in [part 2](#part-2-authorized-live-pilot) is how the owner produces that evidence.

The project setup wizard (#169) and automatic coordinator replacement after one approval (#167) are both on main. Section 5 describes the wizard and the **Researcher pools** editor; section 10 describes both the manual and the automatic rollover.

Every example value here is fictional. Your real conversation links, Drive folder and spreadsheet IDs, master prompts and research history stay in this browser's local storage. Never paste them into GitHub, issues, pull requests, logs or screenshots.

## Part 1: configuration

### 1. Install or update the extension

1. Install Node.js 22 or newer and Chrome 116 or newer.
2. In your clone, run `npm ci`, then `npm run build`. The extension is in `dist/`.
3. Open `chrome://extensions` and turn on **Developer mode**. Click **Load unpacked** and select `dist/`.
4. Pin the extension and click its icon to open the side panel.
5. After a rebuild, click the reload icon on the extension card. **Settings** shows the version, build commit and build date. Note the commit: it is the *candidate SHA* for any live test.

Use a dedicated Chrome profile for research. In that profile, sign in to ChatGPT, Perplexity, Gemini and Google. Keep other browsing out of it. See [updating a local install](UPDATING.md) for updates and [operations](OPERATIONS.md) for permissions.

### 2. The local model (Ollama with Qwen3 8B) and what it is for

The extension has two separate parts:

| Part | Uses the local model? | What it needs |
|---|---|---|
| **Agent** (Agent page: read pages, click, fill forms, workflows) | Yes. Ollama with `qwen3:8b`, or another provider set in **Settings → Model provider**. | [Local models](LOCAL-MODELS.md): `ollama pull qwen3:8b`, the **Ollama (local)** preset, **Detect installed models**, **Test connection**. The #145 preflight refuses a task when the server, the origin, the model or tool calling is missing. |
| **Research loop** (Loop page: coordinator, researcher pools, Drive and register checks) | **No.** | Your existing ChatGPT, Perplexity and Gemini conversations, open and signed in in this browser profile, plus a Google connection for Drive and Sheets. |

The research loop does not call any model provider. The code under `src/research/loop/` and `src/research/orchestration/` imports nothing from the agent's model providers. It types into your existing conversations and reads them back through the browser, as you would. The coordinator's thinking happens in ChatGPT, and the research in Perplexity and Gemini. So:

- you can run the research loop with Ollama stopped;
- a slow or failing local model never holds a research wave;
- the **Local-only inference** setting applies to the agent, not to the research loop, which by design sends your prompts to ChatGPT, Perplexity and Gemini.

The local model matters for the research pilot only if you also run agent tasks in the same session. Keep those separate during the pilot, so you can tell which part caused what you observe.

### 3. Google connection

On the Loop page, **Connect Google Drive** asks for read-only Drive scopes:

- `drive.metadata.readonly` finds and checks the documents;
- `drive.readonly` reads their text when content checks are on, which researcher pools always use.

The master register is read with the Sheets `spreadsheets` scope. The research loop only reads the register; it never writes cells. Use a **test** Drive folder and a **test** register for the pilot.

### 4. Session-tab preferences

The **Session tabs** card on a loop's dashboard has **Tab preferences**. They are stored in this browser only (`chrome.storage.local`). New installations start conservative, except **Group tabs by project**, which is on by default (owner decision 2026-12-19); set your six choices there:

| Preference (label) | What it does | Your choice |
|---|---|---|
| **Open sessions when a configuration is saved** (`autoOpenOnSave`) | Saving a loop, or a researcher pool linked to a loop, opens that project's conversation tabs. A per-loop setting, **Open configured conversations on save**, overrides it. | on |
| **Reuse tabs already showing a conversation** (`reuseExistingTabs`) | A tab already on the exact conversation is used instead of a new one. A trailing slash, a query or a fragment is the same conversation; another Gemini account (`/u/N/`) is not. Automatic opening never adds a second tab for a conversation. | on |
| **Group tabs by project** (`groupByProject`, **on by default**) | One Chrome tab group per project, named after the project and coloured automatically (section 9c). It holds the tabs the extension opens for the project and your own tabs that show one of the project's sessions (they stay yours: never closed by the extension). The name is sanitized: no URLs, hosts, e-mail addresses or ID-like words, at most 40 characters, "Research" when empty. A tab that shows none of the project's sessions is never moved; a session tab you put in a group of your own stays there. Preferences saved before this default changed take the new default once; once you turn it off, it stays off. | on |
| **Restore missing session tabs** (`restoreMissingTabs`) | About 5 seconds after the browser starts, the extension adopts the tabs Chrome restored, then reopens the sessions that had a tab and lost it. It runs once per browser session, and also after an extension reload or update. | on |
| **Open in the background** (`openInBackground`) | New tabs do not take focus. | on |
| **Offer to start authorized research** (`startAuthorizedResearch`) | Shows **Start authorized research** once every gate passes. It never starts anything by itself; you click, and the engine checks everything again. | on |

Limits and rules:

- **12-tab threshold.** A batch of more than 12 new tabs waits for you: the card shows the preview and an **Open N tabs** button. A 1 coordinator + 4 Perplexity + 4 Gemini project (9 tabs) opens directly. A 1 + 8 + 8 project (17 tabs) waits. Automatic opening (on save or restore) can never confirm a large batch; it leaves a notice in the card instead.
- **Many projects at once.** Opening several projects (for example 6 projects × 9 sessions = 54 tabs) needs **one** confirmation and then opens in staggered batches of 9 tabs, a second apart, each batch grouped as it opens. A hard safety limit of **120 new tabs per open** remains; above it the open is refused (open fewer projects at a time). The limit of 3 active projects applies to research, not to opening tabs. A pasted import list keeps its own cap of 30.
- **No Drive tab.** The Drive folder is never opened as a tab.
- Opening tabs only navigates. It never types, sends a prompt, takes a lease or starts the loop. The only page read is a check for a sign-in page or a CAPTCHA.
- **Close tabs opened by the extension** closes only tabs the extension opened that still show their conversation. Your own tabs, and tabs adopted after a restart, are left alone.

### 5. Create a researcher pool

**With the setup wizard (#169):** Loop page → **Set up a project**. It walks through the links, the master prompt, Drive and the register, a review with the tab preview, then save, link and start. It uses the same registry, prompt library, session tabs and start gate as the steps below.

**On main today:** Loop page → **Researcher pools** → **New project**.

1. **Coordinator.** Paste the link of an existing ChatGPT conversation (`https://chatgpt.com/c/…`, or `/g/<gpt>/c/…`). It must be a conversation you created. The extension never creates conversations or public share links.
2. **Researchers.** A new project starts with four Perplexity rows and four Gemini rows, all with empty links. For each row:
   - **Conversation link**: an existing Perplexity thread (`/search/<slug>`) or Gemini chat (`/app/<id>`, `/u/N/app/<id>` for another Google account);
   - **Role**: free text for the coordinator, for example "market sizing";
   - **Priority**, **Required** and **Enabled**.

   **Add Perplexity**, **Add Gemini** and **Remove** change the roster. There is no fixed size: up to 50 researchers per provider. Each researcher gets a stable ID, which never changes and is never reused.
3. **Drive folder**: the ID of the folder where researchers publish.
4. **Register spreadsheet ID** and **Register range** (for example `Register!A1:H`): the master register (section 7).
5. **Preview** shows the roster diff and every problem; **Save** stores it. Saving refuses:
   - an enabled row without a link;
   - a link to the wrong provider, or one that is not a conversation;
   - the same conversation twice;
   - a conversation used by another project.

   Removing a researcher needs an extra confirmation.

**Export JSON** shows the configuration for a local backup, with a warning that it contains private links. **Import JSON** loads such a file into a draft, which you preview and save. Keep exports on your own machine.

### 6. Master prompts and versions

Loop page → **Master prompts** (`PromptLibraryEditor`).

- **Global (all projects)** holds the default master prompt. Each project can have its own override.
- Every save creates a new, immutable version with a short SHA-256 digest. **Activate** makes a version current. Activating an older version is recorded as a rollback.
- When a coordinator generation is first briefed, it is pinned to the active version and its digest. Later briefings of that generation use exactly that version. A pinned version that is missing or altered stops the briefing.
- A rollover pins the new generation to the version active when the rollover began.
- With no active version, the built-in template is used and nothing is pinned.

The editor shows which generations are pinned to which version. Master prompt text is private: never paste it into GitHub.

### 7. Drive folder and master register

**Drive.** Researchers publish their documents into the pool's folder, using the exact name the assignment gives. The extension then checks each document through the Drive API:

- the document is in the folder and is newer than the wave's baseline;
- it is not trashed, and its name and evidence IDs match the assignment;
- its text is long enough (content check).

A researcher's claim alone never counts. A missing, stale, wrong-folder, duplicate or unreadable document blocks the wave. Folder listings stop at 1,000 files; past that, the check fails closed.

**Register formats:**

| Format | Header (first row; extra columns allowed) | Who can use it |
|---|---|---|
| Six-column | `evidence_id`, `assignment_id`, `wave_id`, `file_id`, `status`, `updated_at`, plus optional `project_id` | Required for researcher pools |
| Legacy | `research_id`, `agent`, `file_id` | Unlinked two-agent loops only (the six-column format also works there) |

After a wave's documents are verified, the loop sends the coordinator a `verified_receipts` message with IDs only, never links. The coordinator must then write one row per evidence ID, with an integrated status: `integrated`, `verified`, `active`, `archived` or `library`.

"Next" stays blocked until the register, read back, lists every receipt exactly once. These close the gate:

- missing, duplicate or conflicting rows;
- rows for this wave that no receipt backs;
- earlier rows that were removed;
- access denied.

Give each project its own register worksheet; two worksheets of one spreadsheet are fine. To put several projects on one worksheet instead:

1. Add a `project_id` column, and fill it in on every existing row.
2. In **Researcher pools**, open each project on that worksheet and tick **Other projects use this register worksheet too**. It is saved at once and lists the other projects with their setting.
3. If a loop was already held, resume it.

Until every project on the worksheet has the setting, all of them are held before "Next". With it on, any row without a `project_id` also holds them. The receipts message asks each coordinator to write its project ID on every row. The setting is stored on this computer only and is not part of a backup, so set it again after a restore on another computer.

**Evidence IDs must differ between projects**, finished ones included. If two projects deliver the same evidence ID, the later delivery is held ("duplicate across projects"). The briefing asks each coordinator to start its evidence IDs with its project ID, for example `EV-PRJ-1A2B3C-001`. This comes with the `{{protocol.example}}` part of the master prompt. A coordinator briefed before this was added still uses the old example, `EV-001`: ask it to use the project prefix from now on.

### 8. Link the pool to a loop, then start

1. Loop page → **New loop**. Choose **Structured (extension protocol)** for the coordinator receipt workflow. Enter a **Project name** and the pool's coordinator link as **Coordinator URL**, then **Create**. Untick **Continue automatically** for the pilot (one wave per click).
2. **Initialize project** sends the coordinator one setup message. Review what it proposes and accept it with **Use this configuration**.
3. On the dashboard's **Researcher pool** card, choose the pool and **Link to researcher pool**. Linking works only between waves, and only to a pool whose active coordinator is this loop's coordinator and which has a Drive folder, a register and at least one enabled researcher.
4. The session tabs open (preference on), or press **Open sessions**. The card shows each session's state: **Tab open**, **No tab** or **Needs attention**.
5. **Start authorized research** appears only when all of these hold:
   - your preference is on;
   - the loop is initialized and its configuration accepted;
   - the loop is waiting for you, with no block;
   - a round budget is set (one wave, or continuous with a limit);
   - every enabled session's tab is open on the right conversation, with no sign-in or CAPTCHA page.

   Clicking it (and confirming) is your authorization. **Start research loop** on the dashboard does the same thing without the tab gate.

**Recover Drive access before a wave.** The Drive card links to the actual linked pool destination, not an old standalone-loop folder. A connected metadata grant does not establish folder access and is insufficient for Exact or linked researcher pools, which need document read access. Use **Resolve Google Drive access** to reopen authorization (the web OAuth flow can select an account; Chrome identity uses the browser profile), grant the requested read permissions and then click **Verify Drive**. Before any round exists this checks the saved folder without resuming or sending anything. If it succeeds, explicitly **Resume**. A generic HTTP 403 cannot establish whether an account, API enablement, OAuth permission, or folder policy is the cause; check the diagnostic rather than changing sharing. No additional write access is required.

Before the first "Next", the loop runs a **session check**: it opens the coordinator and every enabled researcher's conversation and checks the Drive folder. A required researcher that is signed out, shows another conversation or has no message box stops the loop before "Next". An optional one is only a warning.

### 9. What happens in a wave, and when the loop holds

One wave:

1. **"Next"**: the loop types `Next` with a fresh nonce into the coordinator. The first "Next" of a coordinator generation also carries the master-prompt briefing, which names researchers by ID, never by link.
2. **Assignments**: the coordinator replies with a `bia.assignments/v2` JSON envelope that echoes the nonce. A reply without the nonce, or with unknown researchers or duplicates, gets one correction request, and nothing is dispatched.
3. **Dispatch**: the loop takes a Drive baseline, then sends each assignment to its researcher's own conversation, one message at a time per conversation, under a lease. Two projects never share a conversation.
4. **Monitoring**: the loop waits for each reply to finish, reads the delivery receipt, then checks the document in Drive (section 7). For a linked pool, the Drive changes feed only chooses which deliveries to read now: the pool card's **Drive check** line shows `full` (every due delivery read, with the reason, e.g. "every 5th check") or `hint` (only the deliveries whose folder changed; the others are read again at the latest on the 5th check and are never timed out by a hint). **Verify Drive** always reads every open delivery. Fixture-tested only; not live-certified.
5. **Receipts**: when every required document is verified, the loop sends the IDs-only receipts to the coordinator.
6. **Register gate**: the loop reads the register. When the gate opens, the round is complete. The next "Next" is sent only when you ask (**Request Next manually** or **Start**), or automatically in continuous mode within its limit. Before typing it, the loop rechecks the previous wave’s verified files and register. If either has changed, repair the existing evidence and select **Resume**.

The loop **holds** and waits for you, with the reason on the dashboard and a "!" on the toolbar icon, when:

- **a session needs attention**: a sign-in page, a CAPTCHA, or a tab that left its conversation. Fix it in the tab yourself, then **Resume** (after a CAPTCHA the loop continues by itself, unless you turned that off in **Settings → Human verification**). The loop never bypasses these;
- **a usage limit** appears on a conversation: that conversation cools down until the time the page gives (30 minutes by default). Its message waits; the other conversations keep working. A second limit on the same account makes the cooldown account-wide, in every project. The loop never switches accounts to get around a limit;
- **a send is uncertain** (the click may or may not have reached the site): the message is never retyped by itself. Look in the conversation and choose **It was sent** or **It was not sent — send it** (decision tree in [operations](OPERATIONS.md#6-recovery-decision-tree-for-uncertain-submissions));
- **a document cannot be verified**, or **the register does not record the wave**: fix the cause (ask the researcher to publish, or fix the register), then **Resume**. The gate is checked again;
- **a delivery is held for you** (M03, see "Delivery holds" below): a researcher reported it could not deliver, two files compete for one assignment, the research package is incomplete, or the file is outside the authorized folder;
- **Gemini shows a deep-research plan**: approve it yourself in the tab. The loop never clicks it;
- **the coordinator's conversation is full**: the loop proposes a rollover (section 10).

**A researcher that stops writing.** When a researcher's page shows no new text for 15 minutes (30 during deep research), the timeline warns you once and the Control centre shows "no new text since". The loop keeps waiting, sends nothing again, and lets the other researchers finish. Look at the conversation: if it is stuck, deal with it there yourself. The response time limit still decides when the loop stops waiting.

**Pause**, **Stop** and **Emergency stop** (every loop) are always available. Stopping gives leases and scheduler slots back. Work already running on a site continues there.

#### Provider confirmations (Perplexity, Milestone 03)

Perplexity often asks before it creates a Google Doc or Sheet. By default the loop **always pauses** on such a request: the "Provider confirmations" card shows what was asked (the parsed operation: Doc or Sheet, filename, folder, research ID) and how it compares with the approved assignment. Answer it yourself in the conversation, then resume.

Opt-in, per project, stored only on this device: **Answer "yes" automatically to exact matches**. With it on, the extension presses the provider's own "Yes" button **once per assignment**, and only when Perplexity asks to create exactly one Google Doc or Sheet whose type, filename, folder and research ID all match the approved assignment. A missing field (on either side), a different name, folder or type, several deliverables, any mention of delete, overwrite, share, publish, move, rename, payment or permissions, a plain-text question with no button, or a second request for the same assignment still pauses for you. If Perplexity names the folder by name rather than link, type that name into the card; otherwise only a folder link or ID can match. The opt-in is off by default; turning it on asks you to confirm. Fixture-certified only; see the [Perplexity live checklist](PERPLEXITY-LIVE-CERTIFICATION.md).

#### Delivery holds and reconciling misplaced files (M03; fixture-certified, live NOT executed)

A researcher's reply is never proof of delivery. A JSON `delivery_receipt`, or a Google Docs/Sheets/Drive link in a prose reply, only tells the loop *where to look*: the document must still pass the independent, read-only Drive check (section 7). "I created the document" with no link and no file in the folder is never accepted: the assignment keeps waiting, then times out.

The researcher's card (and the **Researcher pool** card) shows the hold, what to do, and a **Recheck Drive** button. "Next" stays blocked until every hold is cleared.

| Hold | What it means | What you do |
|---|---|---|
| **Delivery blocker reported** | The reply says it could not create, save or export the file, or has no access to Drive (EN/FR/DE/ES), and names no file | Fix the researcher's Drive access and use **Ask … to publish**, or publish it yourself in the folder and **Recheck Drive**, or stop the round. Nothing is re-sent by itself |
| **Duplicate deliverables** | Another file in the folder has the assignment's expected name, a linked file already counts for another assignment, or two files qualify as the same package part | Keep exactly one: move or rename the extra file(s) out of the folder, then **Recheck Drive** |
| **Incomplete research package** | The assignment declared extra parts (for example an evidence-log Sheet with at least N data rows) and one is missing, too short, or does not name the assignment | **Ask … to publish** to complete it, or add the missing part yourself, then **Recheck Drive** |
| **File outside the authorized folder** | The linked file exists, but in another folder | See below |

**Reconciling a misplaced file.** The extension has read-only Drive access: it never moves a file and never accepts one where it is. The hold names the file, the folder it is in now, and the folder it must be in, for example *Move file 'W-001-A1-Report' into folder 'Research' in Google Drive, then click "Recheck Drive"*.

1. Open Google Drive yourself and find the file named in the hold.
2. Move it into the named folder (or a subfolder of it). Do not copy it: a copy is a different file.
3. Click **Recheck Drive** (or **Verify Drive** on the Google Drive card). The full check runs again.
4. When it passes, the hold clears and the card notes *Reconciled: you moved '…' into '…'*. The assignment completes and the wave continues to the register gate.

The hold keeps the file and folder IDs on this device only. The dashboard, timeline and notifications show names only.

### 9a. Control centre, alerts, Pause all and Emergency stop

Status: **fixture-certified, live NOT executed.** Unit, integration and end-to-end tests use synthetic loops and the local mock chat pages only.

**Control centre.** The top of the **Loop** page shows every loop and project in one table, the ones that need you first:

| Column | What it shows |
|---|---|
| Project | the local project name, and whether it runs a researcher pool or two agents |
| Status | Running, Paused, Needs you, Stopped, Completed, Failed or Draft, and the phase |
| Wave | the current wave (pool) or round (two agents): label, verified/total, state |
| Coordinator | the active coordinator generation, and *rollover proposed* or *rollover in progress* |
| Researchers | each researcher by name: idle, assigned, writing, replied, verified or blocked. A *cooldown* badge appears while a usage limit holds it (the time is in the tooltip), and *leased* while the extension holds its conversation |
| Gates | delivery gate and register gate: open, closed (with the number of problems) or not configured, with the last time the register was read |
| Blocker | why the loop waits, when it does |

Each row has **Open** (shows that loop's dashboard below), **Pause** and **Resume**. Pause and Resume carry the status you saw, so a row that changed meanwhile is refused; refresh and try again.

**Pending approvals** lists everything waiting for you, across projects: a loop that needs you, a session that needs attention (sign-in, CAPTCHA, another page), an uncertain send, a configuration the coordinator proposed, a coordinator rollover to approve, a deep-research plan and a provider confirmation. **Blocked or failed** lists blocked or failed conversations and researchers across projects. Each entry opens its project. Neither list ever shows a conversation link, a Drive or spreadsheet ID, or prompt text. Error text is shortened and links in it are replaced with `[link]`.

The researcher table of **Researcher pool** on a linked loop's dashboard, and the **Operations** panel, show the same per-researcher status, cooldown and lease.

**Pause all** pauses every running loop at once (after a confirmation). Nothing new is sent until you resume each loop from its row or dashboard. Loops that are not running are left as they are.

**Emergency stop: all loops** (in the control centre, set apart from the other buttons; the Operations panel keeps its own) stops every unfinished loop after a confirmation. Nothing more is sent, histories are kept, and stopped loops cannot be resumed. Work already running on a site continues there.

**Desktop alerts.** The extension uses Chrome's `notifications` permission (owner decision 2026-12-19). It shows a desktop alert when:

- a loop needs you (it waits, is held for a session, is paused with a reason, or failed): "A research loop needs you";
- the coordinator proposed a configuration: "An approval is waiting";
- a coordinator rollover needs your approval;
- research is complete: "Research complete";
- an emergency stop is done.

Alerts are generic. They never contain a link, an ID or prompt text. To include a project's local name, tick **name in alerts** on its row. This setting is stored only in this browser and is off by default. Each loop gets at most one alert per kind every five minutes, and only when it enters that state; states that were already there when Chrome started do not alert again. Clicking an alert opens the side panel, or the Loop page in a tab if the side panel cannot open. The "!" on the toolbar icon is unchanged. To silence alerts, turn off notifications for the extension in Chrome's or your system's settings.

### 9b. Tab control centre

**Loop** page → **Tab control centre** lists every open browser tab next to your projects: provider, active tab, duplicates, missing sessions, researcher status and pending confirmations. From there you can open or import conversation links (never a second tab for an open conversation), assign a tab to a project as coordinator or researcher, restore missing tabs, pause one session or a whole project, start the loops behind selected tabs through the start gate, and use the emergency stop. Details: [Research tab control centre](RESEARCH-TAB-CONTROL-CENTRE.md). Status: fixture-certified, live NOT executed.

### 9c. Project tab groups

In the **Tab control centre**, **Project tab groups** lists one row per project:

- **Colour**: each project gets one of Chrome's nine colours (grey, blue, red, yellow, green, pink, purple, cyan, orange) by project order, oldest project first, and keeps it when other projects are added or deleted. Pick another colour per project; your choice is stored in this browser with the tab preferences. A colour you set in Chrome's own group menu is kept as your choice too.
- **Collapse / Expand**: groups start expanded. Collapse or expand one project's group; a collapse you make in Chrome is remembered.
- **Move session tabs into group**: puts the open tabs that show the project's sessions (opened by the extension, reused or adopted) into its group. Other tabs are never moved; a session tab in a group of your own stays there.
- **Open or restore selected projects**: tick projects, then open or restore their session tabs with one confirmation (staggered batches, as above).
- **Close group…**: a dialog lists every tab and what happens to it. On **Pause research and close group**, the project's research is paused first (refused, with nothing closed, if the project's status changed since you looked); then the tabs BrowserAgent opened for it are closed and every other tab in the group (your own) is ungrouped and stays open. Tabs outside the group are not touched.

**After a browser restart** Chrome restores groups with new ids. The extension finds the project's group again only if its title is the project's name **and** it holds at least one of the project's own session tabs; a group with the same name holding only other tabs is never taken over. Your colour is re-applied. If no group qualifies, the next open creates one. Renaming a project's group in Chrome means it is not recognised after a restart.

### 9d. Exact mode (default for new projects)

In exact mode ChatGPT is the coordinator and writes the research prompts; the extension types each prompt into its researcher conversation exactly as written and sends the coordinator nothing but `Next`. Ordinary Exact starts without a setup message, briefing, nonce, header, footer, correction or follow-up. The explicitly approved pool launcher below can prepare the coordinator once. Details: [specification, Exact mode](RESEARCH-ORCHESTRATION.md#exact-mode-p0-exact-continuous-research-loop).

If an older project sends a research_config setup request instead of copying prompts, pause it and use **Switch to Exact mode** on the dashboard (available before the first wave), or edit the configuration and select **Exact (coordinator prompts verbatim)**. During the initial setup (before a wave), switching leaves the previous setup record intact but removes it from the active workflow. Ask ChatGPT for the labelled research prompts, then use Initialize project or Start. No legacy setup is repeated. Do not switch protocol midway through an unfinished wave.

**Launch a researcher pool from ChatGPT.** Open the saved coordinator conversation and the extension's **Agent** tab, or use **Launch researcher pool** in the Loop dashboard. The project needs its linked pool, working conversation links for all enabled researchers, a Drive folder and a delivery register. Enable at least one required researcher. When a legacy `research_config` is pasted into Workflows → JSON, the launcher checks its supplied links against the saved configuration. Choose whether to send the reviewed preparation once or adopt the latest finished reply. Set the total wave count, then select **Approve and launch**. The browser permissions for the enabled providers and the existing Google authorization are required.

The launch switches a project that has yet to start to Exact sequential dispatch. The extension requires one unambiguous prompt per required researcher and can include one prompt per enabled optional researcher. It copies each assigned prompt verbatim. Later automatic waves send only `Next` after Drive and register verification, within the approved wave limit. An incomplete reply, changed pool, unconfirmed send or access blocker requires owner review. The [live certification checklist](LIVE-CERTIFICATION-CHECKLIST.md) covers the owner-run 1 + 4 + 4 and 1 + 8 + 8 scenarios.

**If the coordinator message fails exact verification:** the extension never clicks Send for mismatched text. Rich editors may render a caret break that is not part of the prompt; the composer reader recognizes the explicit ProseMirror decoration and rechecks after rendering. A real change (including indentation or line breaks) still holds the send. A detached, proven-unsent legacy setup remains in the history but is not a current Control Centre blocker. If the project is **Draft / configured**, use the **Launch researcher pool** card; if it is awaiting review, inspect the active conversation and resolve the hold before retrying. Never assume that an unconfirmed Send did not occur.

**Allow site access** requests permissions for the AI sites only. The dashboard checks the grant with Chrome and reports the result; granting access does not start or resume the loop. Google Drive uses its separate connection control. **Resume** reports whether the loop resumed or is still held, with the current hold reason when available. A permission grant does not resolve an unrelated composer or protocol error.

**What the coordinator should output.** One prompt per researcher, each in its own code block (ChatGPT's copyable block), with a label line just above it naming the researcher session:

````text
### Perplexity 01
```text
<the full research prompt for Perplexity 01>
```
### Gemini 01
```text
<the full research prompt for Gemini 01>
```
````

Also understood: a JSON block `{"assignments": [{"researcher": "Perplexity 01", "prompt": "…"}]}` (preferred when present), unlabelled blocks under a `## Perplexity` or `## Gemini` heading (mapped 1, 2, 3… in order), numbered lists (`1. Perplexity 01: …`) and short forms (`P1`, `G03`). "Perplexity 01" means the first Perplexity researcher of the pool, in pool order; a researcher's own label or ID also works.

**How prompts are mapped and sent.** On Start the extension checks every session, reads the coordinator's latest finished reply (typing nothing), stores every prompt locally, then types them one at a time: Perplexity 01, 02, 03, 04, then Gemini 01–04. Each prompt is verified in the message box before Send, sent once, and checked in the conversation afterwards. When every document is found in Drive (and in the Master Register, when one is configured), it types `Next` and reads the coordinator's next reply.

**What pauses, and what you do.**
- A prompt with no clear researcher (no label, two labels, a researcher that does not exist or is disabled, two prompts for the same researcher): only that prompt waits. In "Exact mode — coordinator prompts", choose a researcher and "Assign and dispatch", or "Do not dispatch".
- A reply with no prompt, or a page that was not showing a finished reply: the loop pauses; nothing is typed. Fix it in ChatGPT, then "Ask coordinator again" (re-reads the latest reply).
- After Send the conversation does not show the prompt as written: that researcher waits; check the conversation and confirm.
- A document that cannot be told apart from others in the research folder (several researchers writing into the same folder at once): pick the right one (it is still checked in Drive). Giving each researcher its own submission folder avoids this.
- A document that does not appear in time: the wave waits. Ask the researcher yourself, then "Verify Drive".
- A document that was edited, moved or trashed after it was verified: "Next" waits, and its prompt in "Exact mode — coordinator prompts" says "Needs you". Restore the document and resume; or, for an edit you want to keep, read it and choose "Accept the current version"; or paste the link of a replacement and choose "Use this document". Your choice is checked in Drive again, and a replacement must also be in the Master Register when one is configured.
- Provider confirmations, sign-in, CAPTCHA, usage limits: as in section 9. "Next" is never sent while anything above is open.
- "This prompt may already have been sent": the extension stopped (or a Send could not be confirmed) while that prompt was being sent, and the conversation does not show it. It is never typed again on its own. Look at the researcher's conversation, then choose "The prompt is there (do not send)" or "It is not there (type it once)".
- A researcher you paused (disabled in the pool): its prompt is not typed and the wave waits for it; nothing is skipped. Enable it again to continue.
- "The conversation of … is in use elsewhere": another project still holds that conversation, so nothing is sent to it. The loop tries again by itself. If it stays, stop the other project's loop.
- "The … conversation is already used by the unfinished project …": two loops may not share a conversation, including the researchers of a linked pool. Use a separate conversation, or stop that project first. After you archive a pool project and stop its loop, its conversations can be used by another project.

**Dispatch mode** (loop settings, exact mode only; synthetic/fixture-certified, not yet live-tested):
- **Strict sequential** (default): prompts go out one after another in order; anything that cannot be sent yet holds the prompts after it.
- **Saved prefetch settings** use strict sequential dispatch. Any previously recorded prefetch is recovered from its existing turn or reply after the current wave passes verification.
- **Rolling per researcher**: a researcher that cannot take its prompt yet (paused, busy) does not hold the others, and a researcher gets its next prompt once its own previous document is verified. Still one Send at a time; `Next` only after the whole wave is verified.

**Coordinator rollover in exact mode** (section 10): save your own master prompt in the loop settings ("Master prompt for a coordinator rollover"; it stays on this computer). When you approve a rollover and press Send, that text is pasted into the new ChatGPT conversation exactly as you wrote it, and nothing else; the loop then reads the new coordinator's reply as the next wave. Without a saved master prompt, the rollover does not start and the loop waits for you.

### 10. Coordinator rollover

When the coordinator's conversation is full (context exhaustion is detected on the ChatGPT page), the loop holds and the **Coordinator rollover** card proposes a replacement. You can also start one whenever you want. Researcher conversations, researcher IDs, open assignments and wave numbers are never changed by a rollover.

**Manual (on main today):**

1. **Start coordinator rollover**. Refused while a coordinator message is in flight. From then on, "Next", the receipts and every message not yet typed are held. Researchers already working continue, and their documents are still verified.
2. Create a new ChatGPT conversation yourself and paste its link as **New coordinator conversation link** → **Use this conversation**.
3. Copy the **Coordinator handoff** into that conversation and send it yourself. It contains the pinned master prompt and a bounded recovery handoff.
4. Paste the coordinator's whole reply as **New coordinator reply** → **Confirm new coordinator**. The reply must echo the project ID and the handoff nonce.
5. Generation 2 becomes active and generation 1 is archived, in one compare-and-set save. **Resume**: the held messages go to the new coordinator once.

**Cancel rollover** keeps the old coordinator. A reply naming another project, three bad replies, or a concurrent change to the pool roll back by themselves.

**Automatic after approval (PR #167):** **Replace automatically** asks you once. The extension then:

1. opens ChatGPT's new-chat page in a background tab and checks it (signed in, no CAPTCHA, empty);
2. types the handoff once and captures the new `/c/` address locally;
3. reads and checks the confirmation, then activates the new generation.

Any problem rolls back to the manual path. An unclear send is never retyped. The ChatGPT account cannot be detected from the page, so make sure the profile is signed in to the right account.

The session tab of the coordinator is held during a rollover. Afterwards it follows the new generation. The old coordinator's tab is never closed by the extension.

### 11. Restarts

- **The loop runs only while Chrome is open.** After a service-worker sleep, the minute alarm resumes it. After Chrome restarts, `recover()` runs first.
- **Interrupted sends are checked, not repeated.** A message whose marker is found in the conversation counts as sent. Otherwise it becomes *uncertain*, and you decide.
- **Leases and the queue are stored.** A restarted worker takes its own leases again before sending, so no conversation gets two prompts.
- **Rollovers recover.** A rollover interrupted by a restart is reconciled. A generation activated just before a restart is adopted once.
- **Tabs are restored** per your preference (section 4). Restored tabs are adopted, not duplicated. A batch above 12 waits for you. Project tab groups are found again (section 9c).

### 12. Privacy

- Conversation links, Drive and spreadsheet IDs, master prompts, project configurations, tab associations and research history stay in this browser (IndexedDB and `chrome.storage.local`). The extension has no server.
- The dashboard, notices, logs and audit entries show IDs and short labels, never conversation links.
- Never paste a link, an ID, a prompt, a reply or a screenshot of a conversation into a GitHub issue or pull request. Use the sanitized evidence format below.
- A JSON export or a full backup (section 16) contains private links and your master prompts: keep it local.

### 13. Troubleshooting

#### A saved wave is waiting for Google Drive

If the Loop card says that approved prompts are saved, the project already has a reply. Leave it in place. Use **Reconnect Google Drive** on that card. Select the authorized project account and allow the requested Drive reads. The extension verifies the destination and checks the folder listing before dispatch. A successful Google Sheets setup alone does not prove Drive access.

If no window appears, check the specific sign-in error on the card. For a Web application client, compare the displayed redirect URI with the registered URI including the final slash. Use **Choose account and review Drive consent** for a fresh interactive consent attempt. For a Chrome extension client, compare the registered extension ID with this installation and check the signed-in Chrome profile. A workspace policy or an incorrect OAuth client requires repair in the relevant account or project. Never share a callback URL containing sign-in parameters.

The built-in Chrome flow can finish without a separate account chooser. If the built-in client is unusable, open **Review Google setup → Configure sign-in → Use a Web application client instead** while disconnected. Save only an authorized Web client ID after registering the exact redirect URI. This explicit choice applies to both Drive and Sheets and survives restarts. Return to Loop to reconnect Drive. To revert while disconnected, use **Use built-in Chrome client**. Existing plain client IDs from older builds do not override a built-in client.

A previously approved import may already show **request 1** with no dispatch. This is a local record and does not by itself indicate a coordinator send. Do not request Next again. After destination verification, select **Resume** once. Reconnect and read-only verification keep the approval intact. Resume rechecks the sessions, account and Drive, then consumes the saved reply once. A saved import will appear as an import in the timeline. To verify automatic reading, use a separate authorized wave that has no pending import. Do not discard saved work or resend a coordinator request as a troubleshooting step.

#### Automatic coordinator reading

The reader checks explicit conversation authors, leading screen-reader speaker labels and turn action controls. A transcript can contain older explicitly labelled turns and newer turns that expose speaker labels or action controls. For semantic reading, each author must be supported by evidence within its own turn, in one alternating list with no unknown trailing message. Code blocks can use standard preformatted elements or marked code containers. The completion and full-roster checks still apply. Read QA reports recognized speaker labels, Copy controls, response actions and code containers without page content.

If the owner prompt changes while the loop is reading the reply, it holds with `COORDINATOR_REPLY_UNBOUND`. Check the latest exchange, then select **Ask coordinator again** to use the coordinator's latest reply; nothing is typed. If the exchange changes as the message box is being prepared, `COORDINATOR_HISTORY_CHANGED` means Send was held. Review the conversation and draft before retrying. `COORDINATOR_PREFETCH_UNBOUND` means a saved early Next could not be tied to the project. Check the original conversation before approving a replacement. `COORDINATOR_ROLLOVER_REPLY_UNBOUND` means the replacement's latest exchange has drifted from the approved master prompt. Check it before resuming. If you corrected an unusable first reply in the replacement conversation yourself, **Ask coordinator again** reads your corrected exchange.

#### Owner validation of automatic coordinator reading

Use the built candidate in the intended Chrome profile and a dedicated synthetic conversation. First compare the visible author labels, latest finished reply and eight assignment blocks in a conversation the owner has already prepared. Do not start or resume through the extension during a read-only check, because those controls can authorize dispatch.

For an explicitly approved live run, follow [Stage B](#stage-b-1-coordinator--4-perplexity--4-gemini) with a dedicated test folder and register. Confirm that the first wave was read from the existing conversation without an import, that each of the eight prompts kept its Markdown and intended researcher, and that each subsequent Next follows the delivery barrier. Include a browser restart while the coordinator is answering. Only test automatic rollover after separately approving the replacement and its exact prompt. Capture the build commit, step outcomes, counts and any Read QA codes. Keep conversation links, account information, prompts and Drive identifiers local.

#### Recover a held first wave

If ChatGPT has finished but the reader cannot identify the latest answer, **do not resend the request**. A Read QA line showing three user controls and zero assistant controls means that authorship is unclear. Two visible code blocks alone cannot establish who wrote them or supply the other six prompts. The reader checks each turn separately for paired ratings or a distinct **Copy response** paired with **Read aloud**, **Regenerate response** or **Retry response**. It never clicks these controls.

1. Confirm that you have the complete answer and that none of these prompts have already been sent, including outside the extension.
2. In **Loop**, open the linked Exact project and expand **Import coordinator reply**. Paste only the latest finished assistant answer with headings and fenced blocks, or its complete JSON assignment object. Do not paste the conversation history or the master instructions. If formatting was lost, choose **Paste one prompt per researcher**. Copy each original prompt into the field with its matching saved ID. Leave out the outer fence and heading. Do not fill gaps by guessing.
3. Choose **Preview assignments**. Look for the matched assignment count. Check every required ID and any optional assignments and expand the prompts to verify the actual text. If the loop or registry revision changes, preview again; your pasted text remains in the open form. Editing or changing modes clears the preview. Drafts stay local to the open panel. Closing the panel discards unapproved edits.
4. **Approve and launch** shows the prompt count and authorizes one sequential wave. The extension saves the approved content locally and rechecks the pool revision, sessions, account and Drive before dispatch. It uses the normal Exact queue, send verification and delivery checks. It sends no setup message or Next. Look for the separate “Import approved” status. A failed preview or approval does not clear the earlier read diagnostic. If preflight pauses, resolve the current issue and resume without importing again. When no import is available, the card explains why.

This recovery is limited to a held, initialized first wave with at least one enabled required researcher and a saved delivery register. It cannot replace an assignment or uncertain send. It cannot authenticate the origin of pasted text or detect manual submissions made outside the extension. Never paste a reply into public diagnostics.

If Exact mode reports that no coordinator reply can be read but the completed reply is visible, do not send the prompt again. This may be a page-layout compatibility problem rather than an empty conversation. The ChatGPT reader supports the original author markers and alternate explicitly role-labelled conversation turns (synthetic regression coverage; live verification still required). It does not infer an assistant reply from a sidebar, unlabelled code block or ambiguous response body. After updating to a tested build, re-read the existing finished reply with Start research loop / Resume if offered. Never clear conversation history to recover this state.

On an unreadable coordinator reply, the Loop status and Execution timeline automatically show a `Read QA` line. It reports only a saved-conversation identity match (not the URL), bounded read count, page readiness/visibility, public worker and content-script build commits, composer/blocker status, recognized user/assistant counts, fixed DOM marker counts, extracted-block count, and frame count. Report only this line to the maintainer if the reply is visible but the loop stays held. No prompt, reply text, URL, account details, screenshot, or raw provider error is part of the diagnostic. A mismatched conversation or provider blocker stops the read; a recognized but not yet hydrated reply body gets the same bounded read-only retry as the initial page render. Nothing is sent during these checks. The fallback also recognizes explicit role-labelled conversation articles and semantic main landmarks. When neither explicit role is found, a bounded read-only fallback can identify paired user Edit/Copy and assistant Good response/Bad response/Copy controls in a single unambiguous conversation list, with exactly one body per turn. Unknown siblings, a newer unanswered user turn, conflicting controls, partial or auxiliary panels are never treated as the latest completed response. Read QA also reports the fixed semantic-recognition state and anchor counts when unreadable. If only part of a long response is rendered, the approved roster gate still refuses incomplete waves before dispatch. The adapter never clicks the action controls, uses hidden APIs or adopts arbitrary code. These are synthetic tests, not proof of live provider compatibility.

| Symptom | Likely cause | What to do |
|---|---|---|
| Tabs did not open on save | The preference is off, or the loop has **Open configured conversations on save** off, or the batch is above 12 | Check the preferences; use **Open sessions** or **Open N tabs** in the card |
| A session shows **Needs attention** | Sign-in page, CAPTCHA, or the tab left its conversation | Fix it in the tab; then **Open sessions** or **Resume** |
| **Start authorized research** is missing | A gate fails | The card lists the reasons. Typical: not initialized, configuration not accepted, a tab not open, continuous mode without a limit |
| "The pool's active coordinator is not this loop's coordinator" | The loop and the pool use different coordinator links | Use the same conversation in both, or replace the coordinator by rollover |
| Linking refused: "no master register" | The pool has no spreadsheet or range | Fill **Register spreadsheet ID** and **Register range** |
| Saving the pool refused: conversation used by another project | Each conversation belongs to one project | Use another conversation, or archive the other project |
| "File outside the authorized folder" | The researcher saved the document elsewhere (for example in My Drive) | Move it into the named folder yourself, then **Recheck Drive** (section 9) |
| "Incomplete research package" or "Duplicate deliverables" | A declared part is missing or short, or two files compete | Section 9, "Delivery holds" |
| Wave stuck on one researcher | No document, wrong name or folder, or still researching (Gemini plan waiting for approval) | Open that researcher's tab. **Ask … to publish**, or approve the plan yourself |
| Phase *reconciling*, "master register does not record wave W-00n" | The coordinator did not write the rows, or wrote them wrong | Fix the register (section 7), then **Resume** |
| "Unknown whether it was sent" | An unclear click or a restart during a send | Look in the conversation; choose **It was sent** or **It was not sent — send it** |
| A conversation is in **Usage-limit cooldown** | The site showed a usage limit | Wait. Do not switch accounts |
| "message box not found" | Not signed in, or the site changed its page layout | Sign in. If the layout changed, stop and report it without links (the selectors are not live-certified) |
| Coordinator held, "rollover is in progress" | A rollover was started and not finished | Finish it or **Cancel rollover** |
| The agent's Ollama status is red | Ollama not running, origin not allowed, or model missing | [Local models](LOCAL-MODELS.md). It does not affect the research loop |
| Coordinator held, "The coordinator's reply was cut off" | ChatGPT stopped part-way through its reply (an open code block or assignment list, or a **Continue generating** button) | In the coordinator conversation, press ChatGPT's **Continue generating** yourself (the extension never does), wait for the reply to finish, then **Resume**. If ChatGPT answered in a new message instead, use **Ask coordinator again** |

About "Next": your latest decision is that BrowserAgent sends the coordinator exactly `Next`, with no nonce line and no briefing of its own. That is the new `exact` loop mode, the default for new projects once it lands in its own update; it is not in this build yet. Until then, and afterwards only in the explicit legacy protocol-v2 mode, "Next" carries a nonce line (`[bia nonce …]`) and the first one carries the briefing. See [the specification](RESEARCH-ORCHESTRATION.md#next-exact-mode-owner-decision-and-the-legacy-protocol-v2-nonce-line).

### 14. Research scheduling

**Settings → Research scheduling** sets how much researcher-pool work runs at once. Values are checked before they are saved (out-of-range values are refused with a reason) and apply to the next start without restarting anything; work already running is not stopped.

| Setting | Default | Allowed |
|---|---|---|
| Researchers per project at once | 8 (a full wave of 4 Perplexity + 4 Gemini) | 1–32 |
| Projects active at once | 3; other started projects queue ("Queued — waiting for a free project slot"), never refused | 1–20 |
| Browser actions at once (typing a prompt, clicking Send), all projects | 4 | 1–16 |
| Page inspections at once (read-only), all projects | 8 | 1–32, not below browser actions |
| Local model calls at once (research layer) | 1 | 1–4 |
| Perplexity / Gemini: running at once, all projects together | 8 each; extra work queues | 1–16 |
| Perplexity / Gemini: starts per hour, all projects together | 20 each | 1–200 |
| Perplexity / Gemini: running at once per signed-in account | none (optional) | 1–16, not above the provider value |

**Projects active at once.** Only that many running projects take research steps (read pages, type, send, check Drive) at once. A project you start beyond the limit is not refused: it shows **Queued — waiting for a free project slot** with its position in the **Capacity** card of the loop page, and starts as soon as a slot frees. Slots are handed out first come, first served; a project keeps its slot for the whole wave, and when it finishes a wave while others wait it gives its slot to the next one and queues again behind them (round robin between waves, never mid-wave). Pausing, a hold that needs you, stopping or completing a project frees its slot; resuming queues it again. A running project whose remaining assignments all wait for you (for example a misplaced document) also gives its slot to a queued project that can work, and takes a free slot again once you have acted. The queue order survives a browser or worker restart. **Emergency stop** clears every slot and the queue. A coordinator rollover you approved is followed whatever the slots say. Lowering the number never interrupts a wave: the extra projects leave at their next wave boundary.

**Browser actions and inspections.** At most 4 typing/Send actions and 8 read-only page checks run at once across every research conversation, so many projects do not flood Chrome. They apply only to the research loop's own conversations (not to the agent's tasks), always on the conversation's own tab, never on the tab you are looking at.

**Local model calls.** The research loop makes no model calls for dispatch, monitoring, delivery checks or scheduling (tested). The setting bounds any research-layer local inference to 1 at a time by default; the agent's own model calls are configured separately.

**Reset to defaults** restores the table's defaults. A provider usage limit always wins: a conversation, account or provider that showed a limit stays paused until it resets, whatever these numbers say, and the extension never switches accounts.

### 15. Capacity: tested and maximum numbers

| What | Tested (synthetic) | Maximum or recommendation |
|---|---|---|
| Researcher-pool projects | Engine scale suite: 1, 4, 16 and 64 projects, each through setup, two rounds and completion ([performance](PERFORMANCE.md), `tests/perf/loop-scale.perf.test.ts`); one engine step: 1 / 4 / 8 projects ([loop performance](RESEARCH-LOOP-PERFORMANCE.md)); cross-project scheduling with 2–3 projects | No hard cap. **Recommended: up to 20 projects.** The setup wizard warns, without refusing, when a new project goes above 20. Every project adds work to each engine step, and per-step latency grows with the number of projects (p95 ≈ 13 ms at 64 projects in memory, more with real tabs). Archive finished projects |
| Researchers per project | 1, 4 and 10 per provider in the engine (`research-loop-pool-scale.test.ts`); 4 + 4 certified mid-wave | 50 per provider (`REGISTRY_LIMITS.maxPerProvider`); 8 run at once by default (section 14) |
| Researchers running at once, all projects | 4 + 4 wave at once (default) and 4 at once (owner setting) | 8 per provider by default, at most 16 per provider (section 14) |
| Tabs | Opening and reusing 3, 12 and 24 session tabs (1, 4 and 8 projects × 3, `perf-session-tabs.spec.ts`) | At most 30 tabs per open batch; a batch above 12 waits for your confirmation |
| Queue | Scheduler unit and multi-project tests | At most 5,000 queued assignments and 2,000 remembered waves (`SCHEDULER_LIMITS`); a usage-limit cooldown lasts at most 7 days |
| Coordinator history | Rollover at the 200-generation cap | 200 archived coordinator generations per project; older ones are pruned and counted |
| Backup file | Round trip and version 1 import | 5 MB |

| Projects active at once | 6 projects with 3 slots (at most 3 touch a page in any step, the others queue and are admitted in start order, all complete, `research-capacity.test.ts`); 16 projects with 3 slots, served round robin (`project-admission.test.ts`) | 3 by default, at most 20 (section 14) |
| Browser actions | 10 typing and 12 inspections requested at once: 4 and 8 run (`research-browser-limits.test.ts`) | 4 typing/Send and 8 inspections by default, at most 16 and 32 |

These numbers are what the fixtures exercise; they are not permission to exceed a provider's own limits.

**Capacity card.** The loop page shows, for the selected project, its slot (active or queued and its position), browser actions in use, a resource sample and wave timings: prompt ready → typed → submitted → reply complete, Drive verification time, wave verified → "Next", and time spent waiting for a slot (the last 200 per project, kept on this device). The resource sample is read-only and uses no extra permission: open, loading and discarded tabs (and how many are research tabs), extension storage use, memory where Chrome reports it, and how quickly the background responds. It is taken after loop steps at most once a minute and never pauses, opens or closes anything. **Settings → Diagnostics → Export** includes these counts and timings, numbered "project 1", "project 2"… with no names, IDs or links.

### 16. Full local backup

**Loop → Researcher pools → Backup and restore → Export registry backup** saves one local JSON file (backup version 2) after you confirm the warning. It holds your researcher pools, every master prompt version and which one is active, your unlinked loop configurations (without their history: no replies, rounds, turns or tab IDs), your session-tab preferences and your research scheduling settings. It never holds API keys, Google sign-in or other credentials, and it is never uploaded: the file stays where you save it.

**Restore** previews the counts first and writes only after you press **Restore**. Pools in the file replace pools with the same ID; master prompt versions are added (a version stored here with different text refuses the restore), and an active prompt is restored only where none is active here; loop configurations are added as new draft loops, never started, and a loop with the same ID here is kept; preferences and scheduling settings are replaced. Files from before version 2 (pools only) still restore.

## Part 2: authorized live pilot

This is the owner-run real-service certification for #42. It is **NOT EXECUTED** until you run it and record the evidence. Nothing in it may run without your explicit authorization. Follow [real-service certification](REAL-SERVICE-CERTIFICATION.md) for the general rules and its evidence fields.

### Preconditions

- [ ] You authorize the pilot, its budget (number of waves and messages per provider), and the use of your own accounts.
- [ ] You checked the ChatGPT, Perplexity and Gemini terms for your accounts.
- [ ] A dedicated Chrome profile, signed in to each service and to a **test** Google account.
- [ ] Test conversations only: 1 ChatGPT coordinator; 1 Perplexity and 1 Gemini thread for stage A; 4 and 4 for stage B. Use a harmless topic.
- [ ] A test Drive folder and a test register spreadsheet with the six-column header.
- [ ] A build of the candidate SHA (`npm ci && npm run build`), loaded unpacked. Record the SHA shown in Settings.
- [ ] A local folder for evidence, outside the repository (for example `~/bia-live-evidence`).
- [ ] Ollama stopped, or not used for agent tasks during the pilot (section 2).

### Stop conditions: stop the pilot at once (Emergency stop) if

- a prompt is sent twice to the same conversation, or to a conversation not in the project;
- "Next" is sent before the register gate opened;
- anything is typed into a page with a sign-in, a CAPTCHA or a usage-limit notice;
- a conversation link, prompt or document text appears anywhere outside this browser (a log, a notification you did not expect, a file);
- the provider shows a warning about automated use;
- the budget is reached.

Record a stop as `FAIL` or `BLOCKED` with the step number. Do not retry it to make it pass.

### Stage A: 1 coordinator + 1 Perplexity + 1 Gemini

| Step | Do | Observe and record |
|---|---|---|
| A1 | Set the six tab preferences (section 4). Create the pool with 1 + 1 + 1 (remove the extra rows), test folder, test register. Save. | Saving succeeds. No tab opens yet if no loop is linked. |
| A2 | Create the loop, untick **Continue automatically**, **Initialize project**, accept the configuration, then link the pool. | Link accepted. The 3 tabs open in the background, in one group named after the project. A tab you already had open is reused. Nothing is typed anywhere. |
| A3 | Wait 2 minutes without clicking Start. | No message is sent in any conversation. **Start authorized research** is shown. |
| A4 | Click **Start authorized research** and confirm. | The session check passes. One "Next" reaches the coordinator, with the briefing. |
| A5 | Let the wave run. | Each researcher gets exactly one prompt. Each publishes one document in the test folder. The dashboard shows each document verified (with text). |
| A6 | Watch the coordinator. | One `verified_receipts` message, with IDs only. The coordinator writes the register rows. |
| A7 | If the register is not updated, check that the loop stays in *reconciling* and refuses **Request Next manually**. Fix the register by hand if needed, then **Resume**. | Gate opens only when the rows are exact. The round completes. No second "Next" is sent by itself. |
| A8 | **Request Next manually** once. | Exactly one new "Next" (no briefing this time). |

### Stage B: 1 coordinator + 4 Perplexity + 4 Gemini

Only after stage A passed.

| Step | Do | Observe and record |
|---|---|---|
| B1 | Add rows until the pool has 4 + 4. Save. | 9 session tabs in total, opened without a confirmation (9 ≤ 12), no duplicates. |
| B2 | Start one wave. | 8 prompts, one per researcher conversation. 8 documents verified. Receipts and register gate as in A5–A7. |
| B3 | Three consecutive waves (one click each). | Wave IDs continue (W-001, W-002, W-003). No duplicate prompt. "Next" only after each gate. |
| B4 | **Restart during a wave**: while some researchers are still working, quit Chrome and reopen the profile. | Missing tabs are restored without duplicates. No prompt is sent twice. Any uncertain send is shown for your decision. "Next" waits for the gate. |
| B5 | **Rollover during a wave**: start a coordinator rollover while researchers are working (manual, or **Replace automatically**). | Researcher conversations and open assignments unchanged. Their documents are still verified. Generation 2 active, generation 1 archived. The receipts go to the new coordinator once. |
| B6 (optional) | A usage limit, a sign-in page or a Gemini deep-research plan, if one appears naturally. Never provoke one against the provider's terms. | The loop holds that conversation only and tells you; it never bypasses or switches accounts. |
| B7 (optional) | A second project at the same time, with its own conversations, folder and register. | No conversation used by both projects. Each project's receipts and register rows are its own. |

After stage B, continue with more than one project in the [multi-project live certification checklist](LIVE-CERTIFICATION-CHECKLIST.md): tabs only, then 3 and 5 target projects, and fault drills.

### Stage C: delivery holds (M03, owner-supervised; NOT executed yet)

Use a throwaway Drive folder and synthetic topics. Record pass or fail for each, with no links or IDs in the report.

- [ ] A researcher answers with a Doc link in prose (no JSON): it is accepted only after the Drive check, and the timeline says "A link is only a pointer".
- [ ] A link to a deleted file: the assignment waits and times out. It is never accepted.
- [ ] "I created the document" with no link and no file: never accepted.
- [ ] The researcher saves into another folder: a "File outside the authorized folder" hold with the exact move instruction. Move the file yourself, click **Recheck Drive**, and see "Reconciled".
- [ ] Two files with the expected name in the folder: a "Duplicate deliverables" hold. Remove one, then **Recheck Drive**.
- [ ] An assignment with `evidence_log` and `min_rows`: a missing or short Sheet holds the assignment. Rows are read only (check that the Sheet is unchanged).
- [ ] A researcher says it has no Drive access (in your language): a "Delivery blocker reported" hold, and nothing is re-sent.
- [ ] In every case above, "Next" is not sent until the hold is cleared and the register gate opens.

Open blockers before these can count as live-certified: the `links` field of the page inspection comes with the M03 foundation PR (until it lands, only links written out in the reply text are read). Selectors and reply shapes are not verified against the live Gemini or Perplexity pages.

### What evidence to capture

One record per step, in your local evidence folder. Use the fields of [real-service certification](REAL-SERVICE-CERTIFICATION.md#evidence):

```text
date (UTC):            2026-12-20
candidate SHA:         <40-character commit shown in Settings>
stage / step:          B4
providers / interface: ChatGPT web, Perplexity web, Gemini web (consumer UI), as of <date>
pool size:             1 + 4 + 4
expected:              no duplicate prompt; missing tabs restored; Next waits for the gate
observed:              9 tabs after restart (2 reopened, 7 adopted); prompts per researcher: 1,1,1,1,1,1,1,1; uncertain sends: 0
result:                PASS | FAIL | BLOCKED | NOT RUN
limitations:           <for example: Chrome restored all tabs itself, so nothing was reopened>
reviewer:              owner
```

Useful sanitized counts: prompts per researcher (by label, "Perplexity 1"…), "Next" count per wave, documents verified per wave, register gate result, tabs opened, reused and restored, coordinator generation, and holds with their reason category.

**Never record:** conversation links or IDs, Drive or spreadsheet IDs, document names that reveal the topic, prompt or reply text, master prompt text, e-mail addresses or account names, or screenshots that show any of these. Researcher IDs from the dashboard (for example `perplexity-…`) are random and may be included; still check that they do not contain anything you typed.

### Reporting results

1. Review every record for the items above.
2. Post one comment on #42 with:
   - the candidate SHA and the date;
   - a table of step → result (PASS/FAIL/BLOCKED/NOT RUN), with a one-line sanitized observation each;
   - the limitations.
3. Keep the raw evidence local.
4. A failure is reported as a failure, with the step and the sanitized symptom, and a new issue if needed. Do not rerun until it passes and report only the pass.
5. Live certification of #42 is reached only when stages A and B pass at one candidate SHA. Until then, the status stays **NOT EXECUTED** or **IN PROGRESS** in [M7 certification](M7-CERTIFICATION.md).
