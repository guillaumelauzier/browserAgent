# Job search and applications

Status: **implemented as local modules and tested with synthetic fixtures**. No live job board, employer site or Sheet has been used. Code: [`src/jobsearch/`](../src/jobsearch).

The modules never open a page, contact an employer or submit anything on their own. Listing text is untrusted data: it is searched for facts and warnings and is never followed as an instruction.

## Listings, duplicates and shortlist (#362)

**Input.** A listing comes from an approved file, text the owner pasted, or an employer page the owner approved. [`listing.ts`](../src/jobsearch/listing.ts) turns it into one common shape and keeps where it came from.

**Unknown stays unknown.**

- A salary without an amount ("competitive", "nach Vereinbarung") has no numbers. It is never zero. Hourly, daily and weekly pay is kept as published and not converted to a year.
- A bare "$" gives no currency, except on a Canadian listing. It then reads as CAD, marked as assumed, and never decides a salary preference.
- "03/04/2027" stays unread in North American locales. An impossible date stays unread everywhere.
- Work eligibility is never decided. Requirements about permits and visas always go to the owner. A listing that says nothing about sponsorship is shown as exactly that.

**Languages.** Dates, salary periods, requirement headings, remote wording and deadlines are read in English, German, French, Italian and Arabic.

**Warnings.** A request for money and text addressed to a program are flagged with the words that triggered them. Those listings wait in the review queue. Detection uses word patterns, so it can miss a differently worded request.

**Duplicates** ([`duplicates.ts`](../src/jobsearch/duplicates.ts)).

| Evidence | Result |
|---|---|
| Same board and job ID | merged |
| Same employer and requisition ID | merged |
| Same application page, unless several jobs of one board point to it | merged |
| Same employer, similar title, no different place | offered to the owner |
| Different requisition IDs, or different job IDs on one board | never merged |

A merged job keeps every source and lists the facts its sources disagree on.

**Fit** ([`match.ts`](../src/jobsearch/match.ts)). Each requirement is mandatory, preferred or unclear, and is met, uncertain or without evidence in the owner's *confirmed* facts. "No evidence" means the profile does not mention it. It does not say the owner lacks it. The order depends only on the listings, facts and preferences. No model is used.

**Left out.** Jobs whose every published deadline has passed, jobs already applied to (also through another board) and jobs the owner excluded are listed with the reason.
