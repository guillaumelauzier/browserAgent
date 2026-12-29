# Site coverage: which pages exist, and which were opened

Issue: #348. Code: `src/qa/discovery/`, `src/capabilities/siteMap.ts`,
`src/ui/components/run/SiteMapView.tsx`. Used from the [run panel](RUN-PANEL.md).

## For the owner

1. Create a project with its sites in Settings ([projects](PROJECTS.md)). Its
   excluded paths and its limits apply to every page.
2. **Workflows → Run a check → Site map and coverage.** Give start pages, a
   number of pages and, if you want, critical routes such as `/pricing` or
   `/products/*`. Review the plan and start it in the active tab.
3. The map shows each route with its counts, links that do not arrive and where
   they are, and what became of each critical route.
4. After a change on the site, name the **changed routes**. Only those are
   opened again, with new pages they link to. The rest keeps its earlier result.
   This needs a finished map of the same project, environment and role.

Every known page has exactly one state:

| Shown as | In code | Meaning |
|---|---|---|
| opened | `covered` | It was opened and answered. A redirect to another page of the site counts here, with its target |
| like opened ones | `sampled` | Enough pages of the same route, or pages that look the same next to it, were opened |
| left out | `excluded` | An excluded path, a file, or a link that may change something |
| not reachable | `inaccessible` | Error answer, no answer, a redirect that does not arrive, or a sign-in page |
| not opened | `untested` | A limit was reached first, or it is too many links away |

Each state except "opened" has a reason. A page is never counted as tested
because a similar one was.

## How it finds pages

* **Sources.** Start pages, critical routes, sitemaps named in `robots.txt` (or
  `/sitemap.xml`) on the same site, and links on opened pages. A link counts when
  a visitor can see it or can unfold it: in a closed menu, tab, section or
  dialog, or in a later step of a form that shows one step at a time (each with
  a heading). The form itself is not filled in. Other hidden links are only counted, because they are often traps for
  robots.
* **Same page or not.** Tracking parameters and session names are dropped, and
  the order of parameters does not matter. Page numbers, languages, content ids
  and every unknown parameter are kept. Routes in the fragment (`#/settings`)
  are pages of their own; other fragments are places on a page.
* **Route.** `/fr/product/12?page=2` belongs to `/:locale/product/:id?page`.
  Languages are counted apart. The number of different page structures of a
  route hints at template variants.
* **Order.** Critical routes, start pages, routes not seen yet, then the nearest.
* **States without an address.** Tabs, menus, dialogs and closed sections are
  listed by name for each route, as seen and not opened.

## What keeps it small and safe

* One page at a time, at least half a second apart. At most 200 pages (usually
  50), 10 links deep (usually 4), 3 pages of one route, and the page, action and
  time limits of the project. At most 1,000 addresses are kept.
* Calendars, filters and endless relative links end at the limit per route, at
  9 filtered views of one path, or because the path repeats itself.
* Every load goes through `BrowserController` with the project run. Every address
  is judged by the project guard before it is put in the queue.
* Sign-out, deletion, basket, vote, payment and similar links are not opened. The
  address and the words of the link both count (English, and some words in French,
  German and Spanish). A start page or critical route you name yourself is held
  only to the rules of the project.
* It presses nothing, fills in nothing and sends no form.
* **Redirects are checked first.** From the open page it asks the site with a
  `HEAD` request that the browser itself holds to the same site. If the link
  redirects without end or to another site, the page is not opened. The two cases
  cannot be told apart without following the link, so this is a *possible*
  problem, for a person to judge.
* Status 429, or 503 on three pages, ends the run. Another server error or a page
  that does not load is tried once more.

## Storage

Local only, `chrome.storage.local`: `siteMaps` (list) and `siteMap:<run>`. The
last two maps per project, environment and role are kept, 12 in total. They hold
addresses, routes and link texts with private data removed. An address with a
secret in it is not kept, and of other sites only the origin is. Maps of a deleted
project are deleted when the panel is next opened. The map is saved after each
page, so a stopped worker goes on with the next one.

## Results

Measured on 2026-12-25 in Chromium in a cloud container, on local servers. The
list of what is on each site was written by hand, not taken from a run.

| Site | Listed | Found | Page loads | Time |
|---|---|---|---|---|
| Synthetic shop (`tests/e2e/coverage-site/`) | 19 routes, 31 pages | 19 and 31 | 38 | 21 s |
| Benchmark sites (#340), pages for visitors without an account | 16 pages | 15 | 44 | 25 s |

The one benchmark page that is missing has no link to it: the link that seems meant
for it goes to an address that does not exist, and the map reports that link. The
runs on the benchmark also opened the French pages and pages of the two sites with
accounts. The time includes the pause of half a second between pages, which is
most of it.

On the shop, the logs of the site and of a second server show no request to the
other site and none to an address that changes something. There is no earlier
version to compare the time with.

## Limits

* **A page that sends the browser elsewhere by script or by a `meta` tag** is
  noticed only after it did so. It is then marked, and what loaded is not read.
  The same holds for a site that redirects `GET` but not `HEAD`, and for the first
  page of each site, which has no open page to ask from.
* A link to another site *of the same project* is followed only when it points
  there directly, not through a redirect.
* Pages that only a button, a form or a search leads to are not found. Pages
  behind a sign-in need a project role and a browser that is signed in.
* A language is recognised at the start of the path or in a parameter such as
  `lang`. Elsewhere it is part of the route.
* Words for actions are a fixed list. Exclude paths that change something in the
  project as well.
* `robots.txt` is read for sitemaps only. Its rules for robots are not applied:
  the run is for sites the owner is allowed to test.
* No live site was used.
