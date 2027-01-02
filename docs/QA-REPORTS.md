# QA reports

Status: implemented (#355). Tested on synthetic runs only; not live-certified. The quick smoke check and the full UX audit of the [run panel](RUN-PANEL.md) save their runs here, as do [user journeys](QA-JOURNEYS.md#running-one); a JSON report can also be imported. Publishing to Drive is not implemented.

A report is made from one finished test run. The run holds the [findings snapshot](QA-FINDINGS.md) and the facts of the run: what was planned, what became of each planned item, and when it started and ended. A run never changes after it is made.

The evidence preview shows one recent failure for each available build, viewport, locale and user condition before showing repeated failures. Exported JSON keeps the full run snapshot for a developer who needs every occurrence.

Filtering by audience, route or device selects reproduction steps, evidence and frequency from occurrences matching all three selected conditions. The finding keeps its run-wide priority and state. A passing observation counts even when it belongs to a check that also failed. Planned coverage marked unsupported makes the run incomplete and is shown alongside blocked and skipped coverage.

```text
FindingSnapshot + RawRunFacts ──createRun──▶ QaRun ──buildReport──▶ ReportView ──▶ Markdown, HTML, CSV, side panel
                                               │          ▲
                                               │          └── owner notes, filter
                                               └──────────────────────────────────▶ JSON ──readReport──▶ QaRun
```

| File | Contents |
|---|---|
| `src/qa/report/contract.ts` | What a runner hands in. The one file to change when #337, #344 and #349 land |
| `src/qa/report/run.ts` | Redacts the facts and makes the run |
| `src/qa/report/annotations.ts` | The owner's notes on a finding |
| `src/qa/report/view.ts` | Filtering and counting, once for all formats |
| `src/qa/report/document.ts` | The readable report as blocks, shared by Markdown and HTML |
| `src/qa/report/markdown.ts`, `html.ts`, `csv.ts`, `json.ts` | The formats; each escapes for itself |
| `src/qa/store/QaReportStore.ts` | Local storage |
| `src/background/qaRoutes.ts` | Side-panel requests |

## Using it

Open the **QA** tab in the side panel. Import a report, filter it, add notes to a finding, then choose a format and **Preview export**. The preview is the exact file. **Download** saves it. For a PDF, open the HTML file and use the browser's print dialog.

| Format | Contents |
|---|---|
| Markdown | Overview, findings for developers, retest queue, evidence |
| HTML | The same, as one file for reading and printing. No script and nothing loaded from elsewhere |
| CSV | The retest queue, one row per finding |
| JSON | The whole run and the notes. The only format that can be imported |

## Complete or incomplete

A run is incomplete when it stopped early, when a planned item was not run or was blocked, when a check did not run, when no plan was recorded, or when saved records failed the privacy check. Every format says so at the top with the reasons. In CSV it is a column on every row; in JSON a field.

Items this version cannot test (`unsupported`) do not make a run incomplete. They are listed with the reason, and they count as planned, so the overview shows for example 1 of 2 devices tested.

## Filters

Severity, finding class, audience, route and device. A finding is shown when one of its failures has all chosen values at once. Filtered exports name the filter and give the counts of the whole run next to the shown ones. JSON always holds the whole run; the filter only changes its `shown` part.

## Notes on findings

Owner, acceptance criteria, a before and after suggestion, and the retest result: not retested, passed, failed or blocked. Notes are stored apart from the run, by fingerprint, so the same finding in a later run has them too. Private data is removed when a note is saved.

A finding that passed a retest and was seen failing after that shows as failed.

When an imported file has a note for a finding that already has one here, the one here is kept.

## Storage

A separate IndexedDB database, `browser-intelligence-agent-qa` version 1, with the stores `runs`, `records` and `annotations`. Nothing leaves the device. The last 20 saved runs are kept. Deleting a run also deletes notes on findings that no other run has. A run read from storage goes through the privacy check again.

For other modules (`QaReportStore`):

- `saveRun(run)` stores a finished run. Saving the same run twice does nothing; another run with the same ID is refused.
- `runsWith(fingerprint)` lists the reports that hold a finding (#356).
- `annotate(fingerprint, { retest: { status, note, at } })` records a [retest](QA-RETESTS.md) result (#357). `at` is when it was tested, if that was earlier.

## Limits

- Names of people and companies in free text are found only when the runner lists them (`privateValues`, `formValues`). In notes they are kept. Read the preview before sharing.
- Masked images are named, not included.
- At most 10 observations per finding are shown in Markdown and HTML. The report says how many more there are; JSON has all of them.
- In Markdown, an invisible character (U+2060) is put into mentions, issue references, commit-like words and web addresses, so that GitHub does not turn them into links. Text copied from the report has it too.
- CSV cells that could start a formula begin with an apostrophe.

## Measured

`npm run bench:qa-reports`, 1,000 synthetic observations in 50 findings, 20 runs, Node v22.23.5, Intel Xeon 2.80 GHz (4 vCPUs, shared Linux container), fake-indexeddb. Not measured in a browser. There is no earlier version to compare with.

| Step | p50 | p95 |
|---|---|---|
| Filter and count | 1.9 ms | 3.9 ms |
| Markdown | 21.4 ms | 41.3 ms |
| HTML | 8.1 ms | 13.4 ms |
| CSV | 2.3 ms | 3.7 ms |
| JSON, with the privacy check | 388.1 ms | 606.1 ms |
| Read a JSON report, with the privacy check | 400.9 ms | 594.9 ms |
| Save, with the privacy check | 394.4 ms | 683.4 ms |
| Open a saved run the first time | 410 ms | 704 ms |
| Open it again | 1.2 ms | 1.5 ms |
