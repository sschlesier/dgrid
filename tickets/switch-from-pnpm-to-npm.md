---
agent: "Use spx for every store step; never edit the store by hand. `spx help <command>` shows one command; `spx help --brief` the short guide."
title: Switch from pnpm to npm
type: task
priority: 2
approved: "Scott Schlesier, 2026-12-31: npm replaces pnpm with current versions held by overrides, enforced install script allow list, release workflow proven by first release. Cold read: pass, no blocking questions; allow list added afterwards"
stage: started
status: in-review
---

dgrid installs, builds, tests and releases with npm, so that it uses the same tool as the maintainer's other projects.

## Context

dgrid is one of very few of the maintainer's projects on pnpm. pnpm is referenced by the three CI workflows, the Tauri config, the pre-commit hook, scripts, docs and agent skills.

A plain npm resolution fails with ERESOLVE: the newest `@wdio/globals` 9.x requires `expect-webdriverio` 7, while the project has 5.7. A trial with `overrides` holding the current versions resolved without flags.

## Out of scope

- Upgrading dependencies or fixing audit findings, beyond what is needed for npm to resolve.
- Moving to npm 12.
- Rewriting history: `CHANGES.md`, `plans/` and `tickets/` keep their pnpm mentions.
- Updating other specs in the spec store that name pnpm commands.

## Acceptance criteria

- [x] `package-lock.json` is committed and `pnpm-lock.yaml` and `pnpm-workspace.yaml` are gone; `npm ci` succeeds on a clean checkout with no `--force` or `--legacy-peer-deps`, on the command line or in `.npmrc`. [you]
- [x] `git grep -i pnpm -- . ':!CHANGES.md' ':!plans' ':!tickets' ':!package-lock.json'` prints nothing, and every documented or scripted command that passes flags to an underlying tool passes them through npm correctly. [you]
- [x] Every direct dependency resolves in `package-lock.json` to the version installed under pnpm before the switch, and the `serialize-javascript` override still applies under `mocha`. [default]
- [x] `npm run verify` passes locally and in CI, and the E2E suite passes on all Linux CI shards. [repo]
- [x] Every CI workflow, including the release workflow, installs with `npm ci` using the npm bundled with Node 24, without Corepack or pnpm setup steps. [default]
- [x] The lockfile holds the platform-specific binaries needed to build on macOS arm64, Windows x64 and Linux x64. [repo]
- [x] `npm version patch` in a throwaway clone makes one commit holding `package.json`, `package-lock.json`, `tauri.conf.json`, `Cargo.toml` and `Cargo.lock`, and creates the `v*` tag. [repo]
- [ ] A change made by a version bump, including `package-lock.json`, is still detected as release-only by the Verify and Linux E2E workflows, and a change to any dependency is not. [repo]
- [x] Committing a badly formatted staged file still has it fixed by the pre-commit hook. [repo]
- [ ] Only `esbuild` and `mongodb-memory-server` may run install scripts, as under pnpm: any other dependency script is denied, and an install with an unreviewed one fails, both locally and in CI. [you]

## Verification

- `npm ci`
- `npm run verify`
- `npm run e2e`
- `git grep -i pnpm -- . ':!CHANGES.md' ':!plans' ':!tickets' ':!package-lock.json'` (no output)
- A script comparing direct dependency versions in the new lockfile with those in the old `pnpm-lock.yaml`, and listing the lockfile's platform packages.
- A trial install in a scratch copy with one allow list entry removed, which must fail.
- `npm version patch` and a trial commit in a throwaway clone.
- The Verify and Linux E2E workflows on the pull request.

## Design

- Flag: config change (CI, build and release setup). [repo]
- The audit ignore list is dropped: npm has no equivalent and no CI step runs an audit. [default]
- `packageManager` and `engines.pnpm` are removed and no npm version is pinned in their place. [default]
- The WDIO peer conflict is solved with npm `overrides` that keep the current versions; no WDIO package is upgraded here. A follow-on spec, "Upgrade WDIO and drop its npm overrides", removes them. [you]
- The allow list is enforced with `allowScripts` and `strict-allow-scripts`; if the npm in CI does not enforce it, stop and ask. [you]
- Allow list entries are by package name, not pinned to a version, as pnpm's list is. [repo]
- The release workflow is not run before merge, since dispatching it tags and publishes; the first release after the switch proves it. [you]

## Log

- 2026-12-31: Approved: Scott Schlesier, 2026-12-31: npm replaces pnpm with current versions held by overrides, enforced install script allow list, release workflow proven by first release. Cold read: pass, no blocking questions; allow list added afterwards
- 2026-12-31: Started on branch switch-from-pnpm-to-npm
- 2026-12-31: Assumption: @wdio/globals is overridden to 9.31.3 with its expect-webdriverio peer pointed at the project's 5.7.0; only direct dependencies keep pnpm's versions, transitive ones were re-resolved.
- 2026-12-31: Assumption: CI sets check-latest on setup-node, as npm 11.12.1 ignores strict-allow-scripts while 11.16.0 enforces it; edgedriver, geckodriver and fsevents are denied explicitly.
- 2026-12-31: Assumption: release-only detection moved to scripts/release-only.sh; Cargo.lock counts as release-only only with a version change, since a bump regenerates it.
- 2026-12-31: Status: in-review
- 2027-01-01: Review round 1: dismissed the Prettier-only hunks in run-tauri-e2e.mjs, which the pre-commit hook applies to any staged file; the cargo fmt separate-commit rule does not cover them.
- 2027-01-01: Review round 1: criteria 8 and 10 left open for decisions (Cargo.lock with a version bump; allow list on npm older than 11.16). Fixed the --no-build example and covered rust-version; no fourth verify pass, re-runs are capped at two.
- 2027-01-01: Review round 1: dismissed equivalent mutants in release-only.sh (empty-diff guard, failed base read) and the exact @wdio/globals pin nit (Design keeps current versions; a follow-on spec removes it).
