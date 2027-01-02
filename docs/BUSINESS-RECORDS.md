# Business records

Status: The Business workbench uses the record schema and rules (#343) with local storage and an owner-facing review queue. Verification uses synthetic companies. Website extraction (#367), register lookups (#368) and spreadsheet views (#369) build on this.

A business record lets a reviewer tell three things apart: what a company says about itself, what an official register confirms, and what is still unknown.

| Module | What it holds |
|---|---|
| [types.ts](../src/business/types.ts) | `BusinessRecord` version 1, observations, failed lookups, reviews |
| [validate.ts](../src/business/validate.ts) | `validateBusinessRecord(input, options)`, `isRoleMailbox` |
| [status.ts](../src/business/status.ts) | `assessField`, `recordRegistration`, `kybState` |
| [identity.ts](../src/business/identity.ts) | `compareIdentity(a, b, now)` |
| [compare.ts](../src/business/compare.ts) | `registrationKey`, value comparison |

## What a record stores

Fields with one true value: `legalName`, `country`, `registration` (authority, number, jurisdiction), `registrationStatus`, `officialDomain`, `parent`. Fields that hold a set: `tradingNames`, `formerNames` (with dates), `subsidiaries`, `products`, `industries`, `markets`, `channels`.

Every field is a list of observations. An observation has a value, source type (`company_website`, `registry`, `third_party`, `owner`), URL, locator, time, method and confidence. A registry observation also names the register entry it was read from. Observations that disagree are all kept.

`failedLookups` records that somebody looked and got nothing. `no_result` means the register returned no entry. It is not evidence against the company.

## Field status

`assessField(record, field, now)` derives the status. It is never stored, and the validator rejects a record that contains one.

| Status | Meaning |
|---|---|
| `not_researched` | Nobody has looked. |
| `unavailable` | Lookups failed or found nothing, and there is no value. |
| `pending_review` | There is evidence, but none that stands without a person: only a third party, only an owner entry, a low-confidence match, a model's reading, or a register entry that cannot be tied to this company. |
| `stale` | All evidence is too old: 180 days for websites and third parties, 90 for registers, 365 for owner entries. |
| `conflicting` | Current sources give different values. |
| `self_reported` | Only the company says so. |
| `registry_corroborated` | The register entry for this company's own registration says so. |

The result also lists every distinct value with its own status, the observations that were not counted, and reasons such as `registry_unavailable`, `other_registration` or `former_name`. A set reports the status of its weakest current member.

**When a register entry counts.** Authority, number and jurisdiction must all equal the registration that the company or the owner states. If that registration is missing, incomplete or disputed, no register entry counts. The same name or domain is never enough. When a person has found the right entry, they record its registration as an `owner` observation.

Corroboration means the register entry agrees. It does not prove that the website belongs to that company: anyone can copy a registration number.

## Are two records the same company?

| Verdict | Meaning |
|---|---|
| `same_registration` | Same register entry, and the names match or a recorded former name explains the difference. Only this verdict allows records to be joined. |
| `different_registration` | Two register entries. A foreign branch of one company also gets this verdict. |
| `unresolved` | A name, domain or parent link matches, or one number carries two unconnected names. A person decides. |
| `no_match` | Nothing in common. |

Signals explain the verdict: `same_name`, `renamed`, `names_differ`, `same_domain`, `parent_subsidiary`, `different_jurisdiction`, `dissolved_registration`, `registration_not_corroborated`.

Numbers are compared without spaces, dots and case. Leading zeros, dashes and slashes are kept, because some registers give them meaning. Legal forms in names are kept too, so "Example Ltd" and "Example Limited" show as a conflict for a person to settle.

## KYB and individual checks

These are review states, separate from the evidence. No combination of evidence completes one. There is no field for approving, rejecting or scoring a relationship, and "complete" only means that the review is finished.

A completed KYB review needs all of these:

- a reviewer role id from the caller's `reviewerRoles`. Without that option, no completed review is valid;
- a date and a note;
- cited observations that exist and are not newer than the review;
- among them, the legal name or registration from a register entry for this company's own registration, current on the review date.

`kybState` turns a completed review into `review_due` after 365 days, or when later evidence gives a new legal name, country, registration or registration status.

For a person, a record holds only an id, a status, an approved provider with its opaque case reference, and an authorized review. Completion needs both the provider reference and the review.

The validator checks that a role is authorized. It cannot check that a person acted. The code that records a review must do that in the background, behind an explicit user action.

## Data that is rejected

Unknown keys are errors. They are never dropped, because dropping them would hide that a caller collects something it should not. Error messages give the path and the rule, not the rejected value.

- **Identity documents and sensitive attributes.** Keys that name them, document or birth terms followed by a number, and machine-readable zones. A provider reference shaped like a document number is also rejected, so a provider that uses plain numeric references is not supported.
- **Mailboxes.** Accepted only when every part is a known role word (`info`, `sales`, `press`) or a region after one (`sales-uk`). A name, initials, a brand name or an unknown word is treated as personal. Record the contact page instead.
- **Phones.** The source must show a fixed or toll-free line and a business purpose. Mobile and unknown lines are rejected, even when published, because they usually reach one person. A short list of mobile prefixes backs this up. It covers a few European countries and Australia only; North American mobiles cannot be recognised by number.
- **Contact channels from directories.** E-mail, phone and pages must come from the business, a register or the owner, never from a directory listing.
- **Links.** Personal LinkedIn profiles, private documents, chat links, private networks, and addresses that contain an e-mail address.
- **Contact details in other text**, such as a product name or a note.

A company website observation must be on a recorded official domain, and a registry observation must not be.

## Limits

- Text checks work on patterns. They cannot recognise a person's name, a sensitive fact written as prose, or a personal page on a social network other than LinkedIn. Extractors must not collect these.
- A sole trader's legal name can be a person's name. It is accepted as the public registered name.
- A company with several official domains shows as `conflicting` until a person decides. There is no stored conflict resolution or review history yet (#368).
- An entity without a register entry cannot have a completed KYB review.
- The validator does not check whether a register is genuine. Approved registers belong to #368.
