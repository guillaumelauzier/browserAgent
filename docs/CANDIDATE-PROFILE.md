# Candidate profile and application drafts

Issue #342. The **Applications** page keeps the owner's CV facts on this device and builds a tailored CV or cover letter from them. It opens no job site, and no model is involved. It fills in or submits an employer's form only after the owner approved exactly that ([how](JOB-SEARCH.md#on-the-applications-page)). Synthetic tests only; there is no live service to certify.

## Facts

A fact is one statement in the owner's words: contact, employment, skill, qualification, portfolio sample, language, location preference, work eligibility or compensation preference. Each has:

| Property | Rule |
|---|---|
| Wording | Written by the owner per language (English, French, Spanish, German, Italian, Arabic). Nothing is translated. |
| Source | The owner's own record, an imported file, or an approved file. |
| Effective date | Not used before that day. |
| Permitted uses | CV, cover letter, application form. None by default. No use covers a model or an employer. |
| Verification | The owner's confirmation of one revision. Any correction removes it; so does a change of the source file. |

`claimFor` in [facts.ts](../src/candidate/facts.ts) is the only gate from a fact to a document. Answers for application forms (#363) go through it with `application_form`.

**Refused content.** Voluntary demographic answers, credentials, identity documents and signatures have no kind, so there is no place for them. [sensitive.ts](../src/candidate/sensitive.ts) also refuses the usual ways of writing them inside another fact, and file names that announce them. That second check is pattern-based: an unusual wording can pass, so review what you enter.

## Approved files

Only the name, size and SHA-256 of a file are kept; it is hashed in the panel and never copied. The extension cannot see a file on disk change or disappear. **Check…** compares a file the owner picks again, and **File is gone** records a removal. A changed or removed file is then reported on the file, on facts taken from it and on drafts it goes with. Approving a new version does not restore the old verification or the old drafts.

## Drafts

1. **Preview** chooses verified facts permitted for the document, lists what was kept, moved or left out and why, and asks about what is missing. Nothing is saved.
2. **Save** stores exactly the previewed draft. It is refused if a fact or file changed in between.
3. **Download text** is refused while any claim or file is unsupported.

A saved draft holds references (fact and revision), not sentences. A claim without a supporting fact therefore cannot be stored, and a fact that is later corrected, withdrawn or deleted appears as missing. The other lines are fixed templates that state nothing about the candidate, plus the role and employer the owner typed. The letter ends without a name: signing is the owner's act.

**The listing is untrusted.** It is reduced to a set of words that can only order skills, qualifications and portfolio samples and pick up to five facts for a letter, and to short quotes of bulleted lines that no fact mentions, shown as questions. It is not saved. Lines about credentials, identity or demographic topics raise no question.

## Import, export and deletion

Import accepts an exported profile (JSON) or a text file with one `kind: fact` per line. It is previewed first, and every fact arrives unverified whatever the file says; text files also grant no use. Exports show the usual private-data warning. Deleting a profile removes its facts, file references and drafts in one transaction. Exported files are the owner's to delete.

## Isolation and privacy

The data has its own IndexedDB database, `browser-intelligence-agent-candidate` v1, with the profile ID in every key. Only `candidate*` requests from the extension's own pages reach it. The module imports no model, network, CRM, log or audit code, and its errors are fixed texts. [candidate-privacy.test.ts](../tests/integration/candidate-privacy.test.ts) runs every request with marker strings and searches logs, the audit log, the CRM store, tasks, reports, diagnostics and every other database.

Like other local data, it is not encrypted: anyone using this Chrome profile can read it.

## Not built

- Model-assisted wording. It would need an authorization per draft showing exactly what is sent, and a check of every returned claim.
- Reading facts out of a PDF or Word CV; formatted output (only plain text).

Matching jobs, listing approved answers, and filling in and submitting a form are described in [JOB-SEARCH.md](JOB-SEARCH.md#on-the-applications-page).
