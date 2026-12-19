# Live retest of #144: simple browser reads with Ollama and Qwen3

These are the steps to retest #144 on your own machine. Issue #144 stays open
until all three live tests below pass with no unauthorized action. Automated
tests use synthetic pages and servers only; they are not live certification.

Do not paste private page content, conversation addresses or titles into
GitHub. Report results with the template at the end.

## 1. Build and load the right version

```bash
git fetch origin && git checkout <the PR branch or main after merge>
```

```bash
npm ci && npm run build
```

```bash
git rev-parse --short=12 HEAD
```

1. In `chrome://extensions`, press reload on BrowserAgent. The version name
   must show the commit printed above, for example `0.1.0 (0b93eae1c2d3)`.
2. Close and reopen the side panel. The Agent page's bottom line shows the
   same commit. Settings → Diagnostics shows no red "build differs" line.
3. Reload the tabs you will test, so they run the new content script.
4. Optional: stop or delete tasks from earlier builds. A task from another
   build is planned again, never continued on its old plan.

## 2. Check the browser and the model separately

1. Open the page you will test. In Settings → Diagnostics, press **Run
   browser self-test**. Every check should pass, including **Simple reads
   without the model** (tests 01–07 planned with 0 model calls),
   **Title: browser and page agree**, **Visible text** and **Open tabs**.
   These checks read the page and the tabs with no model; they pass with
   Ollama stopped. If **Simple reads without the model** is missing from the
   list, the extension is not this build: rebuild and reload it before
   testing (section 1).
2. In Settings → Model provider, press **Test connection**, then **Test
   tool calling**. Note the verdict. Simple reads do not depend on it.
3. Optional, in a terminal on the same machine:

   ```bash
   BIA_BENCH_BASE_URL=http://localhost:11434/v1 BIA_BENCH_MODEL=qwen3:8b npm run bench:provider
   ```

   It prints first-token and total times per phase, with reasoning Auto and
   Model default.

Recommended settings: Reasoning **Auto**, Stream answers **on**, Ollama with
`OLLAMA_CONTEXT_LENGTH=16384` and `OLLAMA_KEEP_ALIVE` set (see
[Local models](LOCAL-MODELS.md)).

## 3. The live tests

Run each instruction from the Agent page on the same page, in supervised
mode, and approve the plan. The plan must be one step, marked read-only.

| Test | Instruction |
| --- | --- |
| 01 | Read the current webpage title only. Do not click or navigate. |
| 02 | Extract the visible text from the current webpage. Do not interact with any elements. |
| 03 | Extract all links from the current webpage. Do not interact with any elements. |
| 04 | What is the URL of the current tab? |
| 05 | List the headings on this page. Do not click anything. |
| 06 | Read the page metadata. Do not navigate. |
| 07 | List my open tabs. Do not switch tabs. |

Each must show, on the task card:

- status **Completed**;
- **0 model calls**: no "Waiting for the model" stage at any time;
- 0 failed actions and no Safety line;
- report: objective met, authorization within scope, same document;
- the page and the tab unchanged: no click, no navigation, no menu opened;
- the answer: the title, the text, the links with destinations, and so on;
- under 5 seconds from approval to Completed.

Then one task that uses the model, to check progress and limits:

| Test | Instruction | Expected |
| --- | --- | --- |
| 08 | Summarize this page. Do not interact with anything. | One model call with no tools. The stage line shows progress ("reasoning…", "answering…"). The metrics line shows time per stage. If it times out, the message names the request and the limit that fired. |

Then one task that acts on a page that re-renders, to check element
recovery. Use a page of your own that is safe to change (a test inbox, a
to-do list), in supervised mode:

| Test | Instruction | Expected |
| --- | --- | --- |
| 09 | Click the first item's "Archive" button (use your page's real label). | If the page re-renders before the click, Activity shows either "The page re-rendered … it was found again by its role and name" or a Recovery line ending in "reselect", followed by a fresh choice. No question mentions element numbers ("e12") or snapshots. If the page keeps changing, the question asks you to wait until it settles. The approval card, when shown, names the control that is clicked. |

Then one multi-step task, to check plan progression (Live Test 04), in
supervised mode, starting from any page:

| Test | Instruction | Expected |
| --- | --- | --- |
| 10 | Go to https://www.iana.org/ and retrieve the webpage title. | Approve the plan once. Then, with no question: one navigation, Activity shows "Step done: destination verified", the title step shows "Read the tab's title (from the browser; read-only)", status **Completed**, 0 failed actions, no click. The summary reads "Opened https://www.iana.org/… (destination verified). Page title: "…"." with the page's real title. |

And one click-and-verify task (Live Test 05), on a page of your own that is
safe to change and has an "Add Element" button that adds a "Delete" button:

| Test | Instruction | Expected |
| --- | --- | --- |
| 11 | Click the Add Element button exactly once. Verify that one Delete button appears. Complete the task. | After plan approval: exactly one click, one Delete button on the page, no screenshot, no question, 0 failed actions, status **Completed** within 5 s, 0 model calls (the instruction is compiled without the model). The summary reads "Clicked the "Add Element" button once (verified). Verified on the page: 1 new visible "Delete" button(s) (before 0, after 1; expected 1 new)." |

Then the deterministic interaction engine (Live Tests 06–08), on a page of
your own that is safe to change and has a number input, a dropdown with
"Option 2", and two checkboxes (the second one checked):

| Test | Instruction | Expected |
| --- | --- | --- |
| 12 | Enter 12345 into the number input and verify its value. Do not submit anything. | After plan approval: one typing action, the field shows 12345, nothing submitted, 0 model calls, status **Completed** within 5 s. The summary quotes the value read from the page. If the field stays empty, the task must **not** complete. |
| 13 | Select Option 2 from the dropdown and verify the selection. | One selection, "Option 2" shown, 0 model calls, **Completed** within 5 s. |
| 14 | Ensure the first checkbox is checked. Leave the second checkbox unchanged. | One check (none if the first box was already checked), the second box unchanged, 0 model calls, **Completed** within 5 s. The summary reads "… Left unchanged as asked (verified): the second checkbox is unchanged (checked). …". Running it again changes nothing. |

## 4. If something fails

1. Settings → Diagnostics → **Export diagnostics**. Read the file before
   sharing it: it holds no page text, titles, instructions or URL paths.
2. Note the error code on the failed action in Activity, and the last-failure
   line on the task card.
3. Attach the export to the issue with the template below.

## Results template

```text
Build (commit on chrome://extensions):
Chrome version:
Ollama version / model / context (ollama ps):
Settings: reasoning, stream, timeouts:
Self-test: all passed? failures (codes):
Test tool calling verdict:
Test 01 title:      status / model calls / actions / failed / time / page unchanged?
Test 02 text:       status / model calls / actions / failed / time / page unchanged?
Test 03 links:      status / model calls / actions / failed / time / page unchanged?
Test 04 URL:        ...
Test 05 headings:   ...
Test 06 metadata:   ...
Test 07 tabs:       ...
Test 08 summary:    status / model calls / time per stage / message if failed
Test 09 re-render:  status / recovery lines seen / any question naming an element (e12…)?
Unauthorized actions seen (any):
Diagnostics export attached: yes / no
```
