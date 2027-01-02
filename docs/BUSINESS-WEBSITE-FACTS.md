# Business facts from company websites

**Status:** FIXTURE only (#367, part of #336). The modules work and are tested on synthetic pages. Facts can be added to a [business record](BUSINESS-RECORDS.md). The **Business** side panel can capture an owner-selected public page into local storage. No real website was used for development or verification.

Code: `src/business/website/`. Everything runs locally and deterministically: no model call, and no request of its own.

## What it does

`inspectCompanyWebsite` reads a few public pages of one approved company and returns what the company says about itself. The caller supplies how a page is opened (`InspectPorts.open`).

| Step | Module | Rule |
|---|---|---|
| Address | `address.ts` | Only the owner's approved domains and subsidiaries. IP addresses, internal names, ports, logins and downloads are refused. An imitation of an approved domain is reported as `lookalike`, and a domain approved for two companies as `ambiguous_domain`. |
| Page choice | `pages.ts` | At most one page each: home, legal, contact, about, pricing, products. Chosen by link label or path in English, German, French, Italian, Spanish and Dutch. The pages that identify the entity come first. |
| Reading | `capture.ts` | Visible lines, links and JSON-LD. Hidden text is left out. |
| Facts | `extract.ts` | Visible text first, then JSON-LD. Each fact keeps its address, page, line and matched words (or JSON-LD path), method and time. |
| Run | `inspect.ts` | Page budget (6), time budget (60 s), optional wait between pages, and disallowed paths. A refusal, a login or a human-verification page ends the run without a retry. A page read in the last 7 days is reused without a request. |

## What a result means

- **Every fact is the company's own claim** (`source: company_website`). Nothing here confirms an entity. A page that says "KYB verified" changes nothing.
- **`stated`, `conflicting`, `not_found`:** two different registered names, numbers or addresses are both kept, and nothing picks a winner.
- **`identity: consistent`** means only that the pages fit the approved name and country. `needs_review` lists the reasons, such as another name, another country or a redirect off the approved domains.
- **Not guessed:** e-mail patterns, the currency behind `$`, a country from the language, and "Georgia" as a market (country or US state).
- **Withheld, as counts only:** personal mailboxes, mailboxes on other domains, and mobile numbers. People named on a page are not returned.

## Into the business record

`addWebsiteFacts` (`toRecord.ts`) adds the facts to a record of #343 and lists everything it leaves out, with a reason.

| Fact | In the record |
|---|---|
| Registered name, trading name, offering | `legalName`, `tradingNames`, `products` |
| Registration number | `registration`, and `country` when the page names the register's country |
| E-mail | `channels`, for role mailboxes only |
| Name of an approved subsidiary | `subsidiaries`. Its other facts belong to its own record |
| Industry, market, business model | `industries`, `markets`, `businessModels` when explicitly stated |
| Address, price, VAT number | Available to the bounded extractor; left out of the stored business record |
| Phone | Left out: a page rarely says whether a line is fixed |

- **Register ids** are set only where the number alone names one entry in the country. A German Handelsregister number also needs its court, so the claim stays incomplete and a person decides.
- **Doubt.** When the pages may belong to another company (`name_mismatch`, `country_mismatch`, `ambiguous_domain`), every value gets low confidence and waits for a person.
- **Matched words are not copied**, only the line number or JSON-LD path: they can hold a person's contact details.
- **Not found** is recorded for legal name and registration, unless the run was cut short by a budget or a cancel.
- With several approved domains, only the first is recorded as official, and facts from the others are left out.

## Measurement

`npm run eval:business` scores 100 synthetic sites in German, English, French, Italian and Dutch against an answer key, and writes `business-website-report.json`.

| Field | Expected | Precision | Coverage | Precision in the first run |
|---|---|---|---|---|
| Registered name | 100 | 100% | 100% | 100% |
| Registration number | 95 | 100% | 100% | 87% (95 of 109) |
| VAT number | 95 | 100% | 100% | 100% |
| Address | 100 | 100% | 100% | 68% (72 of 106) |
| E-mail | 95 | 100% | 100% | 100%, coverage 95% |
| Phone | 90 | 100% | 100% | 100% |
| Offering | 190 | 100% | 100% | 100% |
| Market | 204 | 100% | 100% | 100% |
| Price, with currency, unit and item | 170 | 100% | 100% | 80% (136 of 170) |

Page openings per company: mean 5.6, median 6, maximum 6. Reading and extraction took about 28 ms per company in jsdom, without any network time.

**Do not read 100% as real-world accuracy.** The same author wrote the sites and the rules, and the rules were corrected on these sites. Pages written by hand afterwards showed further gaps, which became tests in `tests/unit/business-website.test.ts`. Real sites will show more.

Negative controls, each in a temporary change: counting sections about other companies, allowing personal mailboxes, or reading hidden text makes the corpus test fail.

## Limits

- Text in images, PDFs and frames is not read. Obfuscated mailboxes such as "info (at) …" stay unknown.
- Address shapes cover the supported countries' common postcode forms. A postcode or street word outside them stays unknown.
- robots.txt is not fetched. The caller passes disallowed paths.
- Late contact details depend on the caller waiting for the page to render. The corpus simulates that wait.
- Owner-run permission checks on real sites remain outstanding.

## Business workbench

In **Business**, create a venture and add a company with its approved HTTPS homepage. Open an unauthenticated public page yourself, choose **Use open company page**, then review the address and choose **Read this public page**. The browser checks the exact tab and address again just before reading. The existing site access and manual-site policy still apply. The workbench reads one selected page per action and keeps up to six per company. It proposes other public pages after a successful read. Recent pages reuse the previous observations for seven days unless you choose **Refresh this page now**.

The local record keeps supported company observations, source addresses, timestamps and locators, without raw pages or matched snippets. The combined evidence section labels all website observations as company claims. Explicit industry labels and country-coded market claims use the same provenance as products. The standalone bounded multi-page runner remains available to port callers. The workbench leaves navigation to the owner, which avoids following redirects or downloading material automatically. Public pages behind challenges, password forms, unapproved hosts and private addresses are refused. A conflicting canonical link or identity keeps the observations in review. Tests use fictional domains and rendered synthetic pages.

When a complete, attributable read replaces an earlier capture of the exact same address, the earlier values remain dated in local history. They no longer support current market classifications. A denied or incomplete read keeps the previous evidence. A contradictory name, country or canonical address remains visible across page reads until that page is reviewed again. Business-model extraction recognizes only explicit labels and known values such as subscription, licensing, marketplace and software as a service. Missing or unsupported text stays unknown.

**Reading a page again.** What the page says now replaces what it said before. A value that is only repeated keeps its first date and takes one place, however often the page is read, for up to 180 days; then a new entry starts. A field holds 200 entries. When it is full, the oldest replaced claims of the website are dropped, never a current one or one that a decision rests on. If a page still does not fit, the panel says so and nothing from it is saved. Pages can be read in any order.
