# Dependency licensing and supply chain

Status: inventory and gate implemented (#52); the license review below is from a local run, not a legal opinion. Repository security settings (Dependabot, secret scanning, branch protection) belong to #46 and are not changed here.

## Inventory and SBOM
[`scripts/sbom.mjs`](../scripts/sbom.mjs) reads `package-lock.json` (v3) and, when `node_modules` exists, each installed `package.json`. It never touches the network.

| Command | Output |
|---|---|
| `npm run check:sbom` | Gate: fails when a non-optional lockfile package is not installed, an installed version differs from the lockfile, a license is unknown or strongly copyleft, a package is not resolved from `https://registry.npmjs.org/`, or it lacks `sha512` integrity |
| `node scripts/sbom.mjs` | License summary and the packages that need review |
| `node scripts/sbom.mjs --cyclonedx --out sbom.json` | CycloneDX 1.5 JSON: name, version, purl, license, SHA-512 hash, resolved URL, dev/prod scope, direct/transitive, optional. No timestamp; the serial number derives from the lockfile hash, so the same lockfile gives byte-identical output |
| `node scripts/sbom.mjs --notices --out THIRD_PARTY_NOTICES.txt` | License texts of the bundled (production) dependencies |

The generated SBOM (about 145 KB) is not committed; generate it from the candidate commit when a release needs one.

Licenses are classified as permissive (MIT, ISC, BSD, Apache-2.0, BlueOak-1.0.0, ...), weak copyleft (MPL, LGPL, EPL, CDDL), strong copyleft (GPL, AGPL, SSPL, ...) or unknown. `OR` expressions take the most permissive option, `AND` the most restrictive.

## License review (2026-12-19, base `e4aa2bf`, `npm ci` with npm 10.9.9 on Linux x64)
`npm run check:sbom` output summary:

- 127 packages in the lockfile: 3 production, 124 development; 13 direct; 49 optional platform binaries; 83 installed on this platform.
- License classes: permissive 115, weak copyleft 12, strong copyleft 0, unknown 0.
- Licenses: MIT 80, Apache-2.0 28, MPL-2.0 12, BSD-2-Clause 2, BSD-3-Clause 2, ISC 2, BlueOak-1.0.0 1.
- Gate: passed (0 problems).

Production dependencies (bundled into the extension): `react`, `react-dom`, `scheduler`, all MIT.

Needs review, accepted: `lightningcss` and its platform binaries (MPL-2.0, 12 packages) are development-only CSS tooling pulled in by Vite. MPL-2.0 is file-level copyleft; it applies to modified MPL files, and none are modified or shipped in `dist/`. Re-review if lightningcss output or code is ever redistributed.

## Attribution and NOTICE
- The project is Apache-2.0 ([LICENSE](../LICENSE)). It has no `NOTICE` file; Apache-2.0 §4(d) requires redistributing a NOTICE only when the work includes one, so none is required for the project itself today. Add one if a bundled dependency with a NOTICE file is introduced.
- Apache-2.0 dependencies (TypeScript, Playwright, fake-indexeddb, `detect-libc`, `expect-type`, `xml-name-validator`) are development-only and not redistributed in the extension package.
- **Bundled MIT notices:** the production bundle is minified and drops the license comments of React, React DOM and Scheduler. The build now emits `THIRD_PARTY_NOTICES.txt` into the package with their license texts (`vite.config.ts`, using `bundledNotices` in `scripts/sbom.mjs`), and fails if any production dependency lacks a license id or license text. `release:dry-run` checks the file is in the package.

## Lockfile reproducibility
- `package-lock.json` (lockfileVersion 3) is committed and authoritative; CI and releases install with `npm ci`, which fails if `package.json` and the lockfile disagree and never rewrites the lockfile.
- Every package resolves from the public npm registry with `sha512` integrity, checked by `check:sbom`; `npm ci` verifies those hashes on install.
- `check:sbom` after `npm ci` proves the installed tree matches the lockfile on that platform (optional platform binaries for other systems are expected to be absent).

## Update policy
- No new dependency without a reviewed PR stating purpose, license, maintenance status and size; prefer no dependency for small utilities (the release gates are dependency-free Node scripts).
- Dependency updates are separate PRs from feature work. Update with `npm install <pkg>@<version>`, commit the lockfile, and record `npm run check:sbom` output and the license diff in the PR.
- Security fixes take priority; `npm audit` output (run in CI by the #12 work when merged) is triaged in the PR or issue, without blind `npm audit fix --force`.
- Dependabot is not configured in this repository; enabling it is an administrative change tracked in #46.

## Provenance
- Installs: registry tarballs pinned by lockfile URL and SRI hash (see above). Not verified: npm registry signatures/provenance attestations (`npm audit signatures` needs network access and is not part of the offline gate; run it manually during release review).
- Builds: CI builds from a pinned commit with a read-only token; see [RELEASE.md](RELEASE.md) for the checksum manifest. Signed build provenance (for example GitHub artifact attestations) is not configured.
