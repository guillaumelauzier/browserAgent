# Frontend benchmark sites and answer key (#340)

Status: implemented for synthetic local pages. It measures checkers; it is not a checker, and a good score here is not live certification.

Five fictional websites with planted frontend problems, a clean control of each, and a separate answer key. All of it is under `tests/e2e/`; nothing is part of the extension.

| Part | Path | Who may read it |
|---|---|---|
| Catalog: sites, revisions, pages, roles, critical journeys, widths, languages | [`qa-sites/catalog.mjs`](../tests/e2e/qa-sites/catalog.mjs) | Any checker |
| Server | [`qa-sites/server.mjs`](../tests/e2e/qa-sites/server.mjs) | Import `startQaSites` only; its source shows what is planted |
| Page templates | [`qa-sites/pages.mjs`](../tests/e2e/qa-sites/pages.mjs) | Nobody who builds or tunes a checker |
| Answer key | [`qa-truth/answer-key.json`](../tests/e2e/qa-truth/answer-key.json) | Scoring code only |
| Proof that the key is right | [`qa-benchmark.spec.ts`](../tests/e2e/qa-benchmark.spec.ts) | Scoring and benchmark maintenance; it holds the answers |

## Sites

3D editor, art gallery, media site, financial dashboard and community decision flow. Each has one critical journey, described in the catalog, and two revisions with neutral names. One revision is the clean control, the other has one or two planted problems. Which is which differs per site and is stated only in the key.

- **Address:** `/{site}/{revision}/{locale}/{page}`, locales `en` and `fr`, for example `/kiln/4c1/en/`.
- **Widths:** 320, 390, 768, 1024 and 1440 CSS pixels, 800 high. Pages follow the light or dark preference and have no animation.
- **Roles:** anonymous, or a demo member through the header button. There is no user name or password; the button sets a cookie for that site revision.
- **Data and clock:** fixed. The clock starts at 2026-03-02 09:00 UTC and advances one minute per stored change. `POST /reset` restores data and clock of the whole server. Cookies stay in the browser: use a new context for a fresh visitor.
- **Network:** loopback only, on its own port. The server reads no file, so it cannot serve the key. Its content security policy refuses other origins, and the spec blocks and records any request that is not for `127.0.0.1`.

To look at the pages: `node tests/e2e/qa-sites/server.mjs` (port 4180, or give another as argument), then open a printed address.

A second set of five sites, built by an agent that had not seen this one, is in `qa-sites-2/` and `qa-truth-2/`: a clinic, a tool library, recipes, a railway and a school, with 22 objective and 3 wording problems. It was used once, unseen ([result](QA-CERTIFICATION.md#unseen-sites)). The same rules apply to it.

## Answer key

Each entry has an ID, type, site, page, role, severity, affected widths, expected and actual result, and reproduction steps. There are two kinds:

- **`objective`**: a check can settle it. The spec finds each one in the seeded revision at exactly the listed widths, and at none in the control.
- **`content-hypothesis`**: whether wording misleads is a judgement. The entry has a question and a scale for reviewers and no verdict; no reviewer has rated it yet. Score it separately and never count it as a confirmed failure.

The nine types are the ones listed in #340. The severities are the benchmark author's judgement, not measurements.

## Using it from a checker (#350, #351, #352, #354)

1. Start a server with `startQaSites()`; each call has its own port, data and clock. Take sites, revisions, pages and widths from the catalog.
2. Run the checker on **both** revisions of every site. Do not tell it that one of them is a control, and do not compare the two: a user has only one.
3. Write its findings (site, revision, page, width, language, role, rule, observation) before anything opens the key.
4. In a separate scoring step in test code, load the key and count matches, misses and false alarms. A finding on a control is a false alarm unless it is a real mistake in the page; then correct the page and the spec.

A checker, its prompts and its tests must not import the key, `pages.mjs` or the spec, and must not name a revision as good or bad. The key's `canary` string helps to find a leak: it must never appear in a prompt, a log or the output of a checker.

| Issue | Uses |
|---|---|
| #350 layout and visual | All pages at the catalog widths, light and dark, both languages |
| #351 accessibility | Tab order on every page, forms with errors in the member role |
| #352 rendering and media | Canvas, picture timing and quick section changes |
| #354 findings | Repeated observations of one cause across widths and languages; objective findings kept apart from hypotheses |

These issues need more cases than the nine here (for example a keyboard trap, sticky headers, video). Add them with their own control and key entry, and extend the spec.

## Limits

- The repository is public and the key is a plain file. Separation is a rule for contributors; tests enforce it only for served pages and the built extension.
- One instance per type shows whether a checker can find it, not how often it does in general.
- The preview of the 3D editor uses a 2D canvas context, so the result does not depend on a GPU. WebGL is not covered.
- The slow picture is a fixed server delay, judged against a 1,000 ms limit chosen for this benchmark; it is not a field metric.
- The spec uses Chromium only and does not run the extension on these sites.
