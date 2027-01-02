# Registry checks and review queue

Status: Implemented as functions (#368), tested on synthetic companies and extracts only. The Business workbench connects owner-supplied extracts and evidence reviews to local storage. No real register or extract has been read. Builds on [business records](BUSINESS-RECORDS.md).

| Module | What it does |
|---|---|
| [source.ts](../src/business/registry/source.ts) | What a register adapter must provide |
| [extract.ts](../src/business/registry/extract.ts) | The pilot source: an official extract as a CSV file that the owner supplies |
| [check.ts](../src/business/registry/check.ts) | Asks the approved registers and joins verified entries |
| [names.ts](../src/business/registry/names.ts) | Compares company names, as a hint only |
| [queue.ts](../src/business/registry/queue.ts) | Open review items, decisions and their history |
| [individuals.ts](../src/business/registry/individuals.ts) | Handoff of a person's check to an approved provider |

## When an entry is joined

All of these must hold. Otherwise the entry becomes a candidate, outside the record, for a person to decide on.

1. Register, jurisdiction and number equal the registration that the company or the owner states.
2. The entry's current or former name matches a name the company uses. Similar names require review.
3. The register has one entry under that number.
4. The stated country does not contradict the register.

A person can confirm a candidate (`same_entity`). That records whose entry it is; the next check then adds the register data. An entry marked `different_entity` is not offered or joined again, unless its registered name changes.

If a reply has no version or date, or names another register or jurisdiction, it is rejected whole. The same happens when a field of an entry is not allowed in a business record.

## Dates and versions

Each `RegistryCheck` keeps the source version, the date the data describes (`asOf`), the time we asked (`retrievedAt`) and the ids of the observations it added. An observation keeps both the edition date and the local retrieval time. Importing an old edition today cannot make it current or insert it into a historical comparison from before today. An earlier edition remains visible after a newer edition replaces a field, while contradictory values with the same edition date stay in review.

## Official extracts

The owner gives the file, its version and date, the column names and the register's own status words. Only the mapped columns are read: a directors column never reaches a result. Rows with shifted cells are skipped and counted. Unknown status words, dates and countries are reported, not guessed. Limits: 20 million characters and 200,000 rows.

## Review items

| Item | Closed by |
|---|---|
| `conflict` | A person accepts one value. The conflict stays visible in the record, and a new value opens the item again. |
| `possible_match` | `same_entity` or `different_entity` |
| `registration_not_active` | `noted` |
| `missing_identifier`, `expired`, `source_unavailable`, `no_register_entry` | New evidence only |

Open items are derived from the evidence each time, so an unresolved one cannot get lost. Decisions are append-only: role, time, evidence, what was shown, and a note. `needs_evidence` records that somebody looked and leaves the item open. Decisions on conflicts and inactive registrations lapse after 365 days.

No item or decision approves, rejects or scores a company, and none completes a KYB review. `no_register_entry` is not evidence against a company.

## Checks of individuals

`planHandoff` answers whether a check may go to a provider and gives the start page. It opens and sends nothing. It refuses an unapproved provider, an unsupported country, a paid check without its own approval, and a start page with a query or fragment. The reviewer works at the provider and enters its case reference.

The record keeps the provider, reference, status, review date and role. `expireIndividualChecks` removes completed checks after 365 days and open ones after 90, as the owner decided on 2026-12-23. An open check without a known start date is removed too.

## Limits

- `decide` checks the reviewer's role. It cannot check that a person acted: the caller must be an explicit user action.
- Decisions are stored by role, not by person, as in the business record. Two people with one role cannot be told apart.
- If the website states a wrong registration number, the record stays in conflict after `same_entity`, and no register entry counts until the website is corrected or its observation is out of date.
- Names are looked up by a shared word, so a typo in a one-word name is missed. Names are compared by simple rules that do not cover transliteration.
- Expiry runs only when a caller runs it.
- The local venture store is versioned. Live publisher permissions and a real fixture export remain unverified.

## Owner review in Business

Add the company's official publisher URL, registry identifier, jurisdiction, edition and as-of date. Attach a permitted official CSV export and map its company number, legal name and optional fields. The example uses `number` and `legalName` headers. The publisher and edition remain next to readback history. The file is parsed locally and only allowlisted company fields can be retained. No lookup is sent to the publisher. The owner attests to the export's provenance, so a locally copied file cannot establish the authenticity of the source on its own.

Registry joins require exact registration and exact current or former name evidence. Similar names and legal-form differences enter the human review queue. Divergent values with the same source date remain visible. Review records a local owner role, timestamp, cited evidence and note. An accepted candidate can be compared again against the approved extract. Neither a website nor a registry operation completes KYB or individual verification. Add an individual review reminder to leave an unresolved item for an authorized human reviewer. This stores only a local item ID and the open state. Use a separately approved verification provider for the actual check and keep personal information outside the workspace.
