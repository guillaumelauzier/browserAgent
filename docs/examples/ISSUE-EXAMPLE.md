# Example: filled regression issue (synthetic)

Rendered from [regression.md](../../.github/ISSUE_TEMPLATE/regression.md). All names, URLs, SHAs and results are fictional and illustrate the expected level of detail only.

---

**Title:** Locator selects first of two identical "Save" buttons

## Objective and background
The element locator must refuse ambiguous targets. On a synthetic page with two buttons named "Save", it now returns the first one.

## Last known good and first bad commit
Good: `1111111` (fictional). Bad: `2222222` (fictional).

## Synthetic reproduction
1. Serve a page at `https://example.test/form` with two `<button>Save</button>` elements in separate sections.
2. Ask the locator for `{ role: 'button', name: 'Save' }`.

## Expected versus observed
Expected: ambiguity refusal listing both candidates. Observed: the first button is returned.

## Required work and source paths
`src/browser/dom/ElementLocator.ts` ranking change; no other modules.

## Acceptance criteria
Ambiguous name match is refused again; unique matches unchanged.

## Scope and paths
In: `src/browser/dom/`, `tests/unit/element-locator.test.ts`. Out: interaction, policy.

## Dependencies
None.

## Claim
Claimed by `session-example-a` on branch `fix/locator-ambiguity-example`; intended files as above.

## Threat impact
A wrong click target could trigger an unintended action; approvals still apply to sensitive actions.

## Test oracle
New unit test: two same-name buttons → `ambiguous` result; existing locator tests still pass.

## Evidence
To be added by the PR.

## Handoff
Per docs/AGENT-HANDOFF.md once the PR exists.

- [x] This issue contains no private data. Synthetic examples only.
