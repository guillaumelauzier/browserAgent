# Project profiles and run plans

Issue #344. A project ties sites, allowed actions, limits and destinations together. A run of a project is reviewed before it starts and is held to its project while it works. Code: `src/projects/`. Panel: Settings → Projects.

This layer only narrows. The domain policy, the security policy and the approval prompts apply exactly as before to everything it lets through.

## What a project holds

| Part | Notes |
|---|---|
| Environments | 1 to 10. Each is production, staging or test, and has its own sites, excluded paths and allowed actions. |
| Sites | Scheme, host and port must match exactly. Subdomains only when the owner adds them. |
| Excluded paths | Whole path segments; `*` stands for one segment. Escaped, doubled and dot-segment spellings are recognised, and so are `#/` routes. |
| Test roles | A name and, if wanted, a local name for the test account. Never a password, address or user name. |
| Customer profiles | Id and version. The version is opaque text: equal or changed, never older or newer. A changed version makes an approved run stale. |
| Repository | `owner/name`. The only repository the project's findings may go to. |
| Worksheets | Local names, not spreadsheet ids. |
| Limits per run | Pages, actions, minutes and model calls. |

Unknown fields are refused, so a credential cannot be stored by accident. Nothing here is sent anywhere: projects live in their own local database (`browser-intelligence-agent-projects`, version 1).

A project's id is random and says nothing about the project, because run records carry it.

Two active projects cannot share a name, site, repository, worksheet or test account. A clone starts inactive and has no repository, worksheets or accounts. Runs, approvals and tabs stay with the original.

## Which project a page belongs to

`resolvePage` gives one active project and one environment, or a refusal. It does not pick the closest match: a page that fits two places is refused. It also refuses user names in addresses, hosts with a trailing dot, backslashes and control characters, anything but http and https, and manual-only sites.

The project chosen in the panel is only a display choice. It never decides scope.

## What a run may do

| Action | Production default | Staging and test default |
|---|---|---|
| `observe`: read pages | yes | yes |
| `navigate`: open pages | yes | yes |
| `capture`: screenshots | yes | yes |
| `interact`: menus, filters, fields | no | yes |
| `mutate`: submit, save, delete | no | no |

The owner can change these per environment. `mutate` also needs the owner's confirmation for each run, in every environment. Opening an address that looks like sign-out or deletion counts as `mutate`. A control counts as `mutate` when the security policy calls it sensitive.

## Preview and approval

The preview shows sites, start pages, excluded pages, what the run will and will not do, model use, upper limits and where results go. The page count is a limit, not a forecast.

Approval is tied to a SHA-256 digest of the project (with its revision), the choices for this run and, if a model is used, the model destination and the two consent settings. Any later change makes the run stale, also when it is changed back. An approval that is not used within 24 hours expires.

The background looks up the plan and computes the digest again for every check. A digest, decision or project id from the panel is never proof of anything.

## The guard

`BrowserController` asks `ProjectService` about every action, whoever started it:

1. Before the page is contacted.
2. Before the owner is asked to approve something.
3. Just before the action runs. The counter is saved here, first.
4. After a page load. A redirect into another project or environment is refused, and nothing of that page is returned.

A tab of a run is held to the run even if the caller does not mention it. Links are judged by where they lead. Page text is never an input.

If the projects database cannot be read, browser actions are refused, because it is then unknown which tabs belong to a run.

## For other modules

```ts
// Browser work: checked and counted by the controller.
controller.executeAction(action, { initiator, projectRun: { planId, digest } });

// Other work. Do not also call authorize for an action the controller runs: it would count twice.
projects.authorize({ run, tabId, action, url?, accountRef?, dryRun? });
projects.authorizeModelCall(run);
projects.authorizeDestination(run, { kind: 'local', key } | { kind: 'repository', repository } | { kind: 'worksheet', ref });
projects.end(planId, 'finished' | 'cancelled');
```

- Always pass `projectRun`. Then the action may use only the run's tabs, tabs it opens join the run, and it is refused once the run ends.
- `resultsKey(plan)` is the local place for a run's findings: `project:<project>/<environment>/<run>`.
- Pass `accountRef` when the signed-in test account is known. A different account stops the run.
- `authorizeDestination` does not approve a publication. Publishing keeps its own approval.

## Limits

- An agent task that does not pass `projectRun` is held only on the run's tab. A new tab it opens is an ordinary tab. After the run ends, its tab is an ordinary tab too.
- A run notices a changed customer profile when the version in the project changes. It does not look the profile up.
- The extension does not detect which account is signed in. The caller has to report it.
- Snapshots may include text of embedded third-party frames, as the site-access rules allow. Acting inside such a frame is refused.
- A click on a script-driven control can lead anywhere. The next action on that tab is then refused.
- The sign-out and deletion check reads the address only, in English.
- The list of shared hosting suffixes that refuse `+subdomains` is short. List hosts one by one when unsure.
- A browser restart or an extension reload stops running runs.
- Tested with synthetic sites, unit tests and headless Chromium only.
