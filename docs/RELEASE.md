# Release engineering

Status: process and dry-run tooling implemented (#51); no version has been published, tagged or submitted. Publication requires the gates in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) and explicit owner approval. Automation in this repository never publishes, uploads, tags or signs.

## Versioning
- Semantic Versioning `MAJOR.MINOR.PATCH`. While the major version is 0, minor bumps may break stored data or settings; every such break needs a migration note in the changelog.
- MAJOR: incompatible change to stored data without migration, removed features, or new install-time permissions. MINOR: new features, new optional permissions, schema migrations. PATCH: fixes only, no permission or schema change.
- Chrome manifest versions accept only dot-separated integers, so release versions carry no pre-release or build suffix. Use the manifest `version_name` for a human label if one is ever needed. `release:dry-run` rejects other formats.
- `package.json` is the single source of the version. `extension/manifest.json` keeps the `0.0.0` placeholder; the build (`vite.config.ts`) writes `package.json`'s version into `dist/manifest.json`. The dry run fails if the source manifest has any other value or the built manifest differs from `package.json`.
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

## Provenance and signing
- The candidate SHA, CI run, `SHA256SUMS`, package digest and zip SHA-256 are recorded in the release evidence ([RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) "Evidence record").
- Chrome Web Store signs the published package itself; no `.crx` or private key is created or stored in this repository (the package audit rejects `.pem`/`.crx`/key files).
- Not configured: GitHub artifact attestations / SLSA provenance and signed git tags. Enabling them is an owner/administrative decision (#46); until then provenance relies on the pinned commit, CI logs and recorded digests.

## Rollback
- Chrome Web Store does not install older versions over newer ones. To roll back, rebuild the last good tag with a **higher** PATCH version (for example 1.2.1 containing 1.2.0's code) and submit it; keep the bad version's evidence.
- If data migrations ran, the rollback build must read the newer stored data or include a down-migration; otherwise prefer a forward fix. Storage schema changes must document this before release.
- If the published build leaks data or misbehaves, the owner can unpublish or pause rollout in the developer dashboard; record the incident and rotate any exposed credentials.

## Release checklist
- [ ] Release issue opened with candidate SHA; all PRs merged through branch protection.
- [ ] CI green on the candidate SHA (typecheck, unit/integration, build, privacy, docs, SBOM, manifest audit, release dry run, Chromium E2E).
- [ ] `package.json` version bumped; CHANGELOG entry dated; source manifest still `0.0.0`.
- [ ] `npm run check:sbom` passed; license review in [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md) updated; `THIRD_PARTY_NOTICES.txt` present in the package (the build emits it and fails when a bundled dependency has no license text).
- [ ] `npm run check:privacy -- --dist dist` passed on the exact package; no private data in screenshots or listing.
- [ ] `npm run release:dry-run -- --out release-out` reports evidence complete; digests recorded; independent rebuild matches.
- [ ] Independent reviewer and real-service certification recorded in [RELEASE-CERTIFICATION.md](RELEASE-CERTIFICATION.md) (status CERTIFIED).
- [ ] Store submission checklist in [CHROME-WEB-STORE.md](CHROME-WEB-STORE.md) complete.
- [ ] **Owner approval to publish recorded in the release issue.** Only the owner uploads the package and tags the release.
