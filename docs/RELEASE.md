# Release engineering

Status: process and dry-run tooling implemented (#51); no version has been published, tagged or submitted. Publication requires the gates in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) and explicit owner approval. Automation in this repository never publishes, uploads, tags or signs.

## Versioning
- Semantic Versioning `MAJOR.MINOR.PATCH`. While the major version is 0, minor bumps may break stored data or settings; every such break needs a migration note in the changelog.
- MAJOR: incompatible change to stored data without migration, removed features, or new install-time permissions. MINOR: new features, new optional permissions, schema migrations. PATCH: fixes only, no permission or schema change.
- Chrome manifest versions accept only dot-separated integers, so release versions carry no pre-release or build suffix. Use the manifest `version_name` for a human label if one is ever needed. `release:dry-run` rejects other formats.
- `package.json` is the single source of the version. `extension/manifest.json` keeps the `0.0.0` placeholder; the build (`vite.config.ts`) writes `package.json`'s version into `dist/manifest.json`. The dry run fails if the source manifest has any other value or the built manifest differs from `package.json`.
- Build identification (Session 03 items 18–19; part of #46, #76): the build embeds the version, the commit SHA (with `-dirty` when tracked files had uncommitted changes) and a build date taken from `SOURCE_DATE_EPOCH` or the commit time, never the clock (`scripts/build-info.mjs` → `src/shared/buildInfo.ts`). **Settings → About this build** shows them next to the manifest version Chrome loaded, so a running build can be traced to its commit. Two builds of one clean commit embed identical values. A build without git shows `unknown`. `npm run check:manifest` also fails when the source manifest is neither `0.0.0` nor package.json's version, or (with `--dist`) when the built manifest's version differs from package.json.
- Any new install-time permission or host permission is at least a MINOR bump, must be justified in [CHROME-WEB-STORE.md](CHROME-WEB-STORE.md) (enforced by `check:manifest`) and triggers a user-visible re-consent in Chrome.

## Changelog
[CHANGELOG.md](../CHANGELOG.md) follows Keep a Changelog. Every PR with user-visible, permission, storage or security impact adds a line under `[Unreleased]`. At release, the `[Unreleased]` items move under `## [X.Y.Z] - YYYY-MM-DD`. The dry run fails without an `[Unreleased]` section or an entry with content for the current version, and blocks publication while that entry has no date.

## Reproducible package
1. Check out the candidate tag/commit on a clean tree; Node 22 (as CI).
2. `npm ci` (lockfile only, integrity verified; see [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md)).
3. `npm run build` (production mode: no source maps; `BIA_GOOGLE_CLIENT_ID` unset unless the owner supplies the public client id for the store build, which changes the manifest and therefore the digest).
4. `npm run check:gates` then `npm run release:dry-run -- --out release-out`.

`release:dry-run` hashes every file in `dist/` and writes:
- `SHA256SUMS` — `sha256sum -c` compatible, sorted by path;
- the package digest — SHA-256 of `SHA256SUMS`, identifying the whole package;
- `<name>-<version>.zip` — store-only zip with sorted entries and fixed 1980-01-01 timestamps, so the same `dist/` gives byte-identical archives;
- `release-evidence.json` — version, digests, problems and publication blockers.

Observed on 2026-12-19 (base `e4aa2bf`, Linux x64, Node 22.23.5, npm 10.9.9): two clean `npm run build` runs produced the same package digest. Builds on other platforms or toolchain versions have not been compared; record the digest from an independent machine before certifying reproducibility.

### One-command installation package
`npm run package` ([scripts/package-extension.mjs](../scripts/package-extension.mjs)) deletes `dist/`, runs `npm run build` with the caller's environment unchanged (the embedded build date is `SOURCE_DATE_EPOCH` if you set it, else the commit time, so the package is byte-identical to a plain `npm run build` of the same commit), applies the same package audit as `check:manifest`, and writes into the git-ignored `release-artifacts/`:
- `<name>-<version>.zip`: the same deterministic store-only zip as the dry run (sorted entries, 1980-01-01 timestamps);
- `<name>-<version>.zip.sha256`: `sha256sum -c` line for the zip;
- `SHA256SUMS`: `sha256sum -c` manifest of the unpacked files;
- `package-evidence.json`: commit SHA, clean-tree flag, file count, package digest and zip SHA-256. It contains no private data and never claims publication.

`--skip-build` packages an existing `dist/`; `--out <dir>` changes the output directory. The script uploads, tags and signs nothing. Its pure packaging step is unit-tested in `tests/unit/package-extension.test.ts` (input order does not change the bytes; entries sorted; fixed timestamps; path checks). Session 03 ran it twice on main `f58c35d` and got identical checksums; see [PRODUCTION-CERTIFICATION.md](PRODUCTION-CERTIFICATION.md).

To verify a package: `sha256sum -c browser-intelligence-agent-<version>.zip.sha256`, then unzip it into an empty directory and run `sha256sum -c <path to>/SHA256SUMS` inside that directory.

### Installing a development or candidate package
This installs an unpublished build for testing; it is not a release.
1. Build with `npm run package`, or use a package whose checksums you have verified as above.
2. Unzip it into a new empty directory (Chrome cannot load a zip directly). Keep the directory: Chrome loads the extension from it on every start.
3. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select that directory (the one that contains `manifest.json`). To load straight from a source checkout, select `dist/` after `npm run build` instead.
4. Pin the extension and open the side panel. Grant site access only when asked, then follow [FIRST-RUN.md](FIRST-RUN.md).
5. To update, replace the directory's contents with the new package and select **Reload** on the extension card. Stored data stays in the browser profile under the extension ID, which for an unpacked extension depends on the directory path: keep the same directory. To remove the extension and its data, select **Remove**. For a source checkout, follow [UPDATING.md](UPDATING.md) (Terminal steps, backup, rollback and what survives).

Do not install `dist-e2e/` (`npm run build:e2e`): it is a test build with extra host permissions and a different name, and the package audit rejects it.

## Provenance and signing
- The candidate SHA, CI run, `SHA256SUMS`, package digest and zip SHA-256 are recorded in the release evidence ([RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) "Evidence record").
- Chrome Web Store signs the published package itself; no `.crx` or private key is created or stored in this repository (the package audit rejects `.pem`/`.crx`/key files).
- Not configured: GitHub artifact attestations / SLSA provenance and signed git tags. Enabling them is an owner/administrative decision (#46); until then provenance relies on the pinned commit, CI logs and recorded digests.

## Rollback
- Chrome Web Store does not install older versions over newer ones. To roll back, rebuild the last good tag with a **higher** PATCH version (for example 1.2.1 containing 1.2.0's code) and submit it; keep the bad version's evidence.
- If data migrations ran, the rollback build must read the newer stored data or include a down-migration; otherwise prefer a forward fix. Storage schema changes must document this before release. Today no store has a down-migration: a build with a lower IndexedDB `DB_VERSION` than the stored one cannot open the database (see [UPDATING.md](UPDATING.md#rollback) for local rollbacks).
- If the published build leaks data or misbehaves, the owner can unpublish or pause rollout in the developer dashboard; record the incident and rotate any exposed credentials.

## Release checklist
- [ ] Release issue opened with candidate SHA; all PRs merged through branch protection.
- [ ] CI green on the candidate SHA (typecheck, unit/integration, build, privacy, docs, SBOM, manifest audit, release dry run, Chromium E2E).
- [ ] `package.json` version bumped; CHANGELOG entry dated; source manifest still `0.0.0`.
- [ ] The candidate build, loaded unpacked, shows the candidate SHA without `-dirty` in **Settings → About this build**.
- [ ] `npm run check:sbom` passed; license review in [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md) updated; `THIRD_PARTY_NOTICES.txt` present in the package (the build emits it and fails when a bundled dependency has no license text).
- [ ] `npm run check:privacy -- --dist dist` passed on the exact package; no private data in screenshots or listing.
- [ ] `npm run release:dry-run -- --out release-out` reports evidence complete; digests recorded; independent rebuild matches.
- [ ] Independent reviewer and real-service certification recorded in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) (status CERTIFIED).
- [ ] Store submission checklist in [CHROME-WEB-STORE.md](CHROME-WEB-STORE.md) complete.
- [ ] **Owner approval to publish recorded in the release issue.** Only the owner uploads the package and tags the release.
