# Updating the locally installed extension (macOS, Terminal)

For the owner running BrowserAgent from a local clone, loaded with **Load unpacked** from the clone's `dist/` folder. It updates (or rolls back) the code and keeps everything the extension stores in Chrome: settings, model provider, Google client ID, CRM data, memory, local tables, tasks and research projects. Commands are for zsh on macOS; they also work in bash.

This is an owner procedure for development builds, not a release process: see [RELEASE.md](RELEASE.md) for packages and [FIRST-RUN.md](FIRST-RUN.md) for the first installation and smoke tests.

## The one rule: same folder, never Remove

Chrome keeps the extension's data (`chrome.storage.local` and IndexedDB) under its **extension ID**. An unpacked extension without a `key` in its manifest gets an ID derived from the absolute path of the folder it was loaded from. BrowserAgent's manifest has no `key` (`extension/manifest.json`, and the build adds none), so:

- **Keep the same folder.** Rebuild into the same `dist/` inside the same clone. Do not move or rename the clone: a new path is a new ID.
- **Never click Remove** on the extension card. It uninstalls the extension and deletes all its local data.
- **Never Load unpacked from a different folder** (a second clone, a copy, an unzipped package elsewhere). Chrome installs it as another extension with a new ID, empty storage and a different Google redirect URI. Your data is still under the old ID, but the new copy cannot see it.

The e2e test `tests/e2e/build-info-update.spec.ts` checks this in Chromium: a new build in the same folder keeps the ID, the settings and the IndexedDB tables; the same build in another folder gets a new ID and empty storage.

## Prerequisites

- **Git.** `git --version`. If it is missing, run `xcode-select --install` (or `brew install git`).
- **Node.js at the version in `.nvmrc`** (currently 22), with the npm that comes with it. Check with `node --version`.
  - With nvm, inside the clone: `nvm install` then `nvm use`. Both read `.nvmrc`.
  - With Homebrew: `brew install node@22`, then `echo 'export PATH="/opt/homebrew/opt/node@22/bin:$PATH"' >> ~/.zshrc` and open a new Terminal window. `/opt/homebrew` is the Homebrew prefix on Apple silicon.
- **Which folder is loaded.** Open `chrome://extensions`, turn on **Developer mode**, and click **Details** on Browser Intelligence Agent. "Source" shows the folder it was loaded from. It should be `<your clone>/dist`. Run every command below from `<your clone>`, the folder that contains `package.json`.

## 1. Check the build that runs now

- In the side panel, open **Settings → About this build**. It shows the version, the build commit (a short SHA; hover for the full one, or click **Copy**) and the build date. The date is the time of the commit the build was made from, not the time the build ran, so rebuilding the same commit shows the same date.
- In Terminal: `git rev-parse --short HEAD`. It should match the build commit. If Settings shows `-dirty`, that build had uncommitted changes. If it shows `unknown`, it was built without git, or before this field existed.

Write the commit down: it is the one to go back to if you need to roll back.

## 2. Optional: back up what can be exported

Updating in place does not touch your data, so a backup is only a safety net. The extension has **no full backup**: these exports cover only part of the data.

| Export | Where | Covers | Restorable in the extension |
|---|---|---|---|
| Memory, **Export all** (JSON) | Settings → Memory | Every memory record | Yes: **Import an exported memory file** (shown for review first; records come back unverified) |
| Local table, **Export** (CSV) | Data → Data source → local tables | One imported table | Yes: **Import CSV** creates a new table |
| CRM, **Export captures (CSV)** | CRM → Your data | Captured contact fields | No import; for your records only |
| Research loop project, **Export JSON** | Loop → edit a project | The project draft open in the editor | Yes: **Import JSON** in the same editor |
| Researcher pools, **Export registry backup** (JSON) | Loop → Researcher pools → Backup and restore | Every researcher pool project: coordinator (with archived generations), researchers, Drive mapping | Yes: **Restore from a backup file** (preview, then **Restore**; same-ID projects are replaced, others kept) |
| Workflow run, **Export** (JSON) | Workflows → a run | That run's evidence | No; evidence only |

**Not covered by any export:** general settings (execution mode, domain lists, privacy toggles, agent limits), the model provider configuration and API key, the Google OAuth client ID, site access grants, CRM configuration, review queue and sheet mapping, tasks, checkpoints and the audit log, research projects, loop history and master prompts. Write down anything you could not recreate by hand.

Exports can contain private data (contacts, conversation links, page text). Save them outside the clone, or give them a name the repository ignores such as `bia-backup-<date>.json`, and never commit them.

## 3. Update

```zsh
cd path/to/your/clone                 # the folder that contains package.json
git rev-parse --short HEAD            # the build you have now (write it down)
git fetch origin
git status                            # must say "nothing to commit" for tracked files
git switch main
git pull --ff-only
npm ci
npm run build
git rev-parse --short HEAD            # the new build
```

- `git status` must show no modified tracked files. If it does, you edited the clone: commit or stash those changes first. `git pull --ff-only` refuses to run rather than merge.
- `npm ci` installs exactly the versions in `package-lock.json`. `npm run build` type-checks and rebuilds `dist/` in place; the folder path does not change.
- If you build with a Chrome-extension OAuth client (see [Google sign-in](#google-sign-in-what-must-stay-stable)), export the same `BIA_GOOGLE_CLIENT_ID` before `npm run build`.

Then, in Chrome:

1. Open `chrome://extensions` and click the **reload** icon (circular arrow) on the Browser Intelligence Agent card. With Developer mode on, the **Update** button at the top of the page also reloads unpacked extensions. Only reload after `npm run build` has finished.
2. Reopen the side panel. Reloading closes it.

You do not need to remove the extension and add it again; doing so deletes its data (see the rule above).

### Helper script

`scripts/update-local.sh` runs the same steps and stops before anything risky:

```zsh
scripts/update-local.sh
```

It refuses to run when tracked files have uncommitted changes, when the active Node major version differs from `.nvmrc`, or when an installed or explicitly supplied OAuth client is malformed. If no override is supplied, it preserves the valid public Chrome-extension client ID from the existing `dist/manifest.json` without printing it. A Web-application client saved in extension Settings remains unchanged. This does not register a new Google client or change its authorized extension ID. It switches to `main`, fast-forwards, runs `npm ci` and `npm run build`, and prints the old and new commit. It never touches Chrome or your data: clicking Reload is still up to you.

## 4. Verify the update

1. **Settings → About this build** shows the new commit (`git rev-parse --short HEAD`), the expected version and no `-dirty`.
2. Your settings are unchanged: execution mode, domain lists, model provider (**Test connection**), memory records, and on the Data tab your local tables.
3. Run Smoke 1 (read only) from [FIRST-RUN.md](FIRST-RUN.md#smoke-1-read-only).
4. If you use Google Sheets: the access token is kept only in `chrome.storage.session`, which Chrome clears when an extension is reloaded or updated. If the Data tab says Google is not connected, click **Connect Google** there again. The client ID and CRM configuration are kept.

## Google sign-in: what must stay stable

`src/integrations/google-sheets/GoogleAuth.ts` supports two methods. Which one you use depends on how you build:

- **Default build (no `BIA_GOOGLE_CLIENT_ID`): `chrome.identity.launchWebAuthFlow`.** The built manifest has no `oauth2` section. You enter a *Web application* client ID in **Settings → Google account**; it is stored in `chrome.storage.local` and survives updates. Google only accepts the redirect URI registered on that client. Settings shows it, and it has the form `https://<extension-id>.chromiumapp.org/`. **Keep the extension ID stable (same folder)**, or add the new redirect URI to the OAuth client in Google Cloud Console.
- **Build with `BIA_GOOGLE_CLIENT_ID=… npm run build`: `chrome.identity.getAuthToken`.** The build writes that *Chrome extension* client into the manifest's `oauth2` section. That kind of client is tied to one extension ID (its "Item ID"). **Keep the same folder and client ID.** The helper preserves the existing client when rebuilding. If you run `npm run build` directly, export the same `BIA_GOOGLE_CLIENT_ID` each time. A rebuild without it produces a manifest without `oauth2`, and sign-in falls back to the Web-application method above. That method only works if you also saved a client ID in Settings.

Client IDs are not secrets, but keep them out of GitHub issues and commits anyway, like every other local configuration value.

## Rollback

```zsh
git switch --detach <previous-sha>    # the commit you wrote down, or a tag
npm ci && npm run build
```

Then click Reload on the extension card and check that **Settings → About this build** shows `<previous-sha>`. To return to the latest code later, run the update steps again (`git switch main` leaves the detached state).

**Rollback is not always safe for stored data.** Schemas only migrate forward; there are no down-migrations:

- The main IndexedDB database (`browser-intelligence-agent`) is versioned (`DB_VERSION` in `src/shared/constants/index.ts`; version 5 since commit `737ccb1`, #28). IndexedDB refuses to open a database with a lower version than the stored one (`VersionError`). A build older than the stored schema therefore cannot open its database: tasks, audit log, workflows, jobs, local tables, research projects and loop state all fail. Before rolling back, compare the two versions:

  ```zsh
  git show <previous-sha>:src/shared/constants/index.ts | grep DB_VERSION
  git show HEAD:src/shared/constants/index.ts | grep DB_VERSION
  ```

  Roll back only to a commit with the **same** `DB_VERSION`. Otherwise prefer fixing forward. Before updating or rolling back, export a registry backup (Loop → Researcher pools → **Export registry backup**): since IndexedDB has no down-migrations, it is the way to bring the researcher pools back if the database has to be cleared. Restore it in a build whose registry schema matches (the file records its format version, and a different version is refused). The memory and delegation databases are still at version 1 and have not changed so far.
- CRM state in `chrome.storage.local` carries `version: 1`. A build reads any other version as empty, and its next save would overwrite the newer data. Every build so far uses version 1.
- Settings are merged with each build's defaults. A setting that the older build does not know is ignored, and it can be dropped the next time that build saves settings.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `npm ci` fails with an engine or syntax error | Wrong Node version. Check `node --version` against `.nvmrc`, then `nvm use` or fix `PATH`. |
| `npm run build` fails in `typecheck` | Usually a stale `node_modules`: run `npm ci` again. If it still fails on a clean `main`, report the commit and the error. |
| `git pull --ff-only` says "Not possible to fast-forward" | Your local `main` has commits that are not on GitHub. Keep them on another branch (`git branch my-changes`), then `git reset --hard origin/main`. This only changes the clone, not the extension's data. |
| Chrome: **Manifest file is missing or unreadable** | Chrome is pointed at a folder without a built `manifest.json`: the repository root or `extension/` instead of `dist/`, or a `dist/` emptied by a failed build. Check "Source" under **Details**. Run `npm run build` and click Reload. If you loaded the wrong folder, that is a different extension (another ID): remove that wrong entry only, never the original one. |
| The extension card shows **Errors**, or the side panel is blank | Open **Errors**, or the **service worker** link on the card, to see the console. Note the message and the build commit from Settings (or `git rev-parse --short HEAD`) when you report it. A `VersionError` from IndexedDB means you are running a build older than its stored data (see [Rollback](#rollback)). |
| A build problem that persists | Clear only the build output: `rm -rf dist && npm run build`, then click Reload. Your data lives in the Chrome profile, not in `dist/`, so deleting `dist/` never deletes it. Do not delete or move the clone itself. |
| Google sign-in fails after an update | See [Google sign-in](#google-sign-in-what-must-stay-stable). Most often the extension ID changed (another folder), or the build was made without `BIA_GOOGLE_CLIENT_ID`. |

## What was verified, and how

- In Chromium, automated (`tests/e2e/build-info-update.spec.ts`): Settings shows the version, the commit and the build date. A newer build in the same folder keeps the ID, the settings and the IndexedDB tables. Another folder gets a new ID and empty storage. Automation cannot click Reload on `chrome://extensions`, so the test restarts the browser instead; both make Chrome read the folder again.
- In Vitest, automated: [`indexeddb-migration`](../tests/integration/indexeddb-migration.test.ts) opens a database created by every earlier schema version (1 to `DB_VERSION` - 1, with synthetic records in every store) with the current code and checks that no record is lost and the schema matches a fresh install, and that a newer database is refused; [`settings-migration`](../tests/integration/settings-migration.test.ts) loads settings saved by every earlier settings shape and CRM state (version 1) without losing a stored value.
- In a Linux container, by hand (recorded in the PR that added this guide): a fresh clone, `npm ci && npm run build`, and the manifest audit on `dist/`; an update from an older commit with the commands above; a rollback with `git switch --detach`; and `scripts/update-local.sh`, including its refusals.
- **Not verified:** the Chrome UI on macOS (the reload icon, the **Update** button, the Details "Source" line, the side panel after a reload), Homebrew and nvm on macOS, and Google sign-in after an update. The owner runs these steps.
