---
agent: "Use spx for every store step; never edit the store by hand. `spx help <command>` shows one command; `spx help --brief` the short guide."
title: Sign and notarize the macOS release
type: task
priority: 2
depends-on: []
parent:
approved: "Scott Schlesier, 2026-12-14: Sign and notarize the macOS app and DMG; release fails otherwise; rc tag trials; secrets in release environment. Cold read: pass, no blockers; spec issues resolved in review"
status: done
---

macOS users can open a downloaded DGrid without a Gatekeeper workaround, and a release
whose macOS build is not properly signed and notarized is never published.

## Context

The macOS build in the Release workflow is not signed with a Developer ID, so the README
tells DMG users to work around Gatekeeper and the Homebrew cask clears the quarantine
attribute. The Tauri bundler signs and notarizes the app when it has credentials, but only
logs and carries on when notarization credentials are missing, and it signs the DMG
without notarizing it.

The owner supplies the Apple side: a Developer ID Application certificate exported as a
.p12, an App Store Connect API key, and the GitHub secrets holding them.

## Out of scope

- Windows and Linux signing.
- A dry-run input on the Release workflow.
- The Homebrew cask, which has its own spec.

## Acceptance criteria

- [x] In the DMG published by a release, DGrid.app is signed with a Developer ID Application certificate with the hardened runtime, is notarized, and has its ticket stapled. [you]
- [x] The published DMG is itself signed with that certificate, notarized and stapled. [you]
- [x] When the macOS app or DMG is unsigned, ad-hoc signed, signed with another kind of certificate, not notarized or not stapled, including because a credential is missing, the Release workflow fails and publishes no GitHub release and no cask update. [you]
- [x] The check that enforces this can be run by hand on a Mac against any DMG: it exits non-zero on a DMG built without credentials and zero on a released one. [default]
- [x] The published .sha256 matches the DMG as published, after stapling. [default]
- [x] Windows and Linux release assets are built and published as before. [repo]
- [x] The README no longer describes a Gatekeeper warning or an xattr workaround. [you]
- [ ] Passwords saved by 1.8.0 still connect after upgrading to the signed build, with at most a Keychain permission prompt on first use. [default]

## Verification

- `pnpm verify`
- `pnpm tauri build` on a Mac with no APPLE_* variables set, then the signing check on the resulting DMG: exits non-zero.
- Push a prerelease tag: the Release workflow succeeds; the signing check on the downloaded DMG exits 0 and `shasum -a 256 -c` passes on the published .sha256.
- Manual (the real macOS Keychain and a real Developer ID signature): save a connection password in 1.8.0, install the signed build over it, connect. Expect a successful connection with at most one Keychain prompt.

## Design

**Flags:**

- **config change:** Apple signing and notarization secrets are added to the GitHub repo. [you]

**Decisions:**

- A release is proven by trial and error on real Release runs; there is no dry run. [you]
- Trial runs use prerelease tags (`vX.Y.Z-rc.N`), which are marked prerelease, skip the Homebrew update and are not offered by the in-app update check. The implementer may push them; final release tags are the owner's. [you]
- The Apple secrets live in a GitHub environment named `release`, usable only from `v*` tags and `main`. [you]
- Notarization authenticates with an App Store Connect API key, not an Apple ID password. [you]
- Of the signing check's failure cases, only the build without credentials is exercised; no tests with faked Apple tools. [you]
- A macOS signing failure blocks the whole release, Windows and Linux included. [repo]

## Steps

1. The owner creates the certificate and API key and sets the secrets in the `release` environment before the first trial run.

## Boundaries

Stop and ask if: the signed app needs a hardened-runtime entitlement to work.

Don't touch: the values of the Apple credentials. The owner sets the secrets.

## Log

- 2026-12-14: Approved: Scott Schlesier, 2026-12-14: Sign and notarize the macOS app and DMG; release fails otherwise; rc tag trials; secrets in release environment. Cold read: pass, no blockers; spec issues resolved in review
- 2026-12-14: Started on branch sign-notarize-macos-release
- 2026-12-14: Assumption: trial tags are plain git tags on the branch with no version bump, so trial assets are named 1.8.0.
- 2026-12-14: Trial v1.8.1-rc.1: attempt 1 failed after ~2h when the runner lost network during notarization (nothing published); attempt 3 passed. Notarization took ~20 min for the app and ~16 min for the DMG. Local check on the published DMG exits 0; sha256 verifies; an unsigned local build exits non-zero. Criterion 8 (Keychain upgrade) is the manual step, not yet done.
- 2026-12-14: Status: in-review
- 2026-12-15: Review round 1: the fresh-context cold verify timed out and the user declined re-running it, so the evidence checks, hand mutation of the check script, edge cases and workflow review were done inline by the implementing session, not cold. Result: no findings; open: job timeout (decision), criterion 8 manual step.
- 2026-12-15: Review round 1 answers (Scott): D1 add a 90-minute timeout to build-macos (done, not run in a trial since it is a one-key change). R1 accepted: criterion 8 (Keychain upgrade from 1.8.0) not verified. R2 accepted: only the no-credentials failure case was run.
- 2026-12-15: Status: done: Reviewed round 1: criteria 1-7 verified. Criterion 8 (saved passwords survive the upgrade from 1.8.0) is accepted as unverified by the owner; the Keychain upgrade test was not run. Only the no-credentials failure case was exercised. The review was done inline, not cold.
