# Production release certification

Status: NOT CERTIFIED. Baseline PR #45 head 03afde7a2909412079df481fbf386e578c65d61c; CI run 50310098209 was in progress at initial review (2026-12-18). Do not treat this snapshot as current CI status.

## Mandatory gates
1. Administrative security: verify branch protection, required checks, Dependabot, code/secret scanning, push protection, private reporting and release controls; record unavailable features and owner-approved exceptions (#46).
2. Engineering: complete expanded M7 requirements #28–#44, including variable researcher rosters, coordinator rollover, master register verification and privacy.
3. Independent testing: pin candidate SHA, run npm ci, typecheck, unit/integration, build and Chromium E2E; record exact outputs and independent reviewer. Mock results do not establish live compatibility (#42, #58).
4. Real-service certification: owner-authorized dedicated conversations and test Drive folder; verify account identity, actual researcher writes, register integration, three consecutive waves, rollover and recovery. Respect provider restrictions; stop on quota/login/CAPTCHA. No private URLs in evidence or GitHub.
5. Release: review security/privacy evidence, dependency licenses, reproducible package, checksums, version/changelog, rollback and owner approval (#51, #52, #60). No production publication until gates pass.

## Evidence record
Candidate SHA; gate; test ID; environment; expected/observed result; status (PASS/FAIL/BLOCKED/NOT RUN); redacted evidence reference; reviewer; date; unresolved risks. Never mark unexecuted checks as passed.

Latest record: [PRODUCTION-CERTIFICATION.md](PRODUCTION-CERTIFICATION.md) (2026-12-19, first run on main `f58c35d`; latest re-run on main `ec19776`, [Re-run after Session 03 round 2](PRODUCTION-CERTIFICATION.md#re-run-after-session-03-round-2)): automated gates, Chromium E2E and reproducible package results, a capability matrix, open live gates and owner-only settings. Verdict there: NOT CERTIFIED FOR PRODUCTION RELEASE. Current gate status on `main` @ `84cb433` (2026-12-20), each gate marked fixture/mock-tested in CI, owner live step pending or owner approval required: [gate register](PRODUCTION-CERTIFICATION.md#gate-register-on-main-84cb433-2026-12-20). Production release requires every gate to pass and the owner's explicit approval.

## Release engineering
Versioning, changelog, reproducible package, checksum manifest, provenance, rollback and the release checklist are defined in [RELEASE.md](RELEASE.md). `npm run release:dry-run` verifies version synchronisation and changelog evidence, inspects the package and records digests; it reports publication as blocked while this document's status is not CERTIFIED and never publishes. Supply-chain review: [SUPPLY-CHAIN.md](SUPPLY-CHAIN.md). Store readiness: [CHROME-WEB-STORE.md](CHROME-WEB-STORE.md).
