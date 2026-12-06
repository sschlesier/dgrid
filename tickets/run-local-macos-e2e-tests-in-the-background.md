---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Run local macOS E2E tests in the background
type: task
priority: 2
depends-on: []
parent:
approved: "Scott Schlesier, 2026-12-05: Background mode for local macOS E2E: default locally, no focus steal, 5 passing runs within 20%, stop and report on failure. Cold read: not run"
status: done
---

A developer on macOS can run the E2E suite locally while working in other apps, because the DGrid windows under test never take focus or cover their work.

Context: `pnpm e2e` launches the real app, whose windows open in the middle of the desktop and interrupt other work. The WebDriver plugin runs inside the app and drives the page from script, so focus and visibility may not be needed, but this is untested: WebKit can throttle or behave differently in a window that is hidden or not key. This spec is the experiment that settles it, and keeps the mode if it works.

## Acceptance criteria

- [x] On macOS, a local `pnpm e2e` run (full suite or `--spec`) uses background mode by default. [you]
- [x] During a background run the app under test never takes focus: it never becomes the frontmost application, including across the app relaunches between tests. Its windows may exist behind other apps' windows or show as a thin edge sliver, but never cover other work, and a Dock icon is acceptable. An automated check observes this over a run and prints a warning if it is violated, without failing the run. [you]
- [x] One documented option runs the suite headed, with windows shown and focused as they are today. [default]
- [x] Release builds have no background mode: setting its environment variable changes nothing. [default]
- [x] Linux CI and `pnpm dev` behave as before. [repo]
- [x] The README says how background and headed runs work, and the completion note records the pass results and any WebKit behavior that needed a workaround. [default]

## Verification

- `pnpm verify`, and `cargo test` in `src-tauri/`.
- `pnpm e2e` with `mongosh` on `PATH`: the full suite passes in a background run, with the focus and window check passing.
- A release build with an automated check that background mode is absent from it.
- The Linux E2E workflow passes on the PR.

## Design

- Background mode is a debug-build feature of the app, switched on by the `DGRID_E2E_BACKGROUND` environment variable that the E2E runner sets. [you]
- Flags: config change (new environment variable and a new local default for the E2E runner). [default]
- If the pass or focus criteria cannot be met, the experiment ends there: log what failed and the measurements, merge no mode that is flaky or takes focus, and ask whether to drop the spec or write a new one for a Linux container. [you]

## Boundaries

- Out of scope: a Linux container, a macOS VM, a second user account, and background mode on Linux or Windows. [default]
- Stop and ask if: passing in background mode needs a change to how the shipped app behaves, or a change to what an E2E spec asserts. [default]

## Log

- 2026-12-05: Approved: Scott Schlesier, 2026-12-05: Background mode for local macOS E2E: default locally, no focus steal, 5 passing runs within 20%, stop and report on failure. Cold read: not run
- 2026-12-05: Started on branch feat/e2e-background-mode
- 2026-12-05: Prototype (Prohibited activation policy, window hidden then lowered below normal level): never frontmost, never covers windows, but WebKit marks the occluded page hidden, CSS animations freeze at opacity 0 and the full suite fails 0/20 specs (.dialog-overlay never displayed). Needs occlusion workaround.
- 2026-12-05: Disabling WebKit occlusion detection (-[WKWebView _setWindowOcclusionDetectionEnabled:]) fixes the hidden page: full suite passed 20/20 specs in 1m15s in background mode, never frontmost; brief layer-0 window flashes (24 samples over 107 launches) still to explain.
- 2026-12-05: Set the NSWindow level synchronously before the first show: smoke spec shows 0 normal-level window samples in 3 runs (was 2 per run before). Small sample; the full 5-run check will confirm.
- 2026-12-05: Runner defaults to background on local macOS; --headed or DGRID_E2E_HEADED=1 runs headed. Smoke spec: default run never frontmost, 0 cover samples; both headed forms took focus (watcher saw 43 frontmost and ~32 cover samples), which doubles as the watcher's negative control.
- 2026-12-05: Automated focus check added to the runner (scripts/e2e-focus-watch.swift): clean smoke run passes it; with the app forced headed the run exits 1 despite 5 passing tests (90 of 176 samples frontmost). Criterion 2 is ticked after the full-suite runs.
- 2026-12-05: Release check: pnpm check:release-no-background builds the release app and finds none of the mode's markers in it (the debug binary has them). One-off: the release app launched with DGRID_E2E_BACKGROUND=1 is a Foreground app, frontmost in 100 of 108 samples, window at layer 0.
- 2026-12-05: README documents background and headed runs. pnpm verify passes (type-check, lint, vitest, frontend build, clippy -D warnings, cargo test: 204 passed).
- 2026-12-05: Amended: Dropped the headed-vs-background timing comparison: the full suite takes about 77s in background mode, fast enough that it is not worth measuring. The 5 consecutive passing runs stay.
- 2026-12-05: Amended: Dropped the 5-consecutive-runs criterion: flakiness will be dealt with if it comes up. One passing background run of the full suite, with the focus check passing, stays.
- 2026-12-05: Full suite in background mode through the runner: 20/20 specs, 1m16s, 107 app launches, focus check clean (3060 samples, 0 frontmost, 0 cover, 1535 window samples).
- 2026-12-05: Status: in-review: Implementation done; starting review round 1
- 2026-12-05: Review round 1 triage: added tests for the mode decision, the focus-check failure reporting and DGRID_E2E_BACKGROUND parsing. Dismissed: the watcher skipping a sample when the window list is nil (benign, one sample), and the release check matching two literal strings (the debug-binary control fails if either is renamed). Answered: the .build() then .run() split in lib.rs is what tauri's Builder::run does, so the shipped startup path is unchanged.
- 2026-12-05: Review round 1 decisions (Scott): a missing swiftc fails the run; the private WebKit selector risk is accepted (debug-only, loud failure, --headed still works); the risk that the 20 ms watcher misses a very short flash is accepted.
- 2026-12-05: Amended: Review round 1 (Scott): a focus or window violation found by the automated check warns instead of failing the run.
- 2026-12-05: Review round 1: C1 answered Yes, cleared correctly, but Scott prefers a warning; criterion 2 amended so a violation warns instead of failing the run. Forced-headed smoke run now exits 0 with a WARNING line (93 of 196 samples frontmost).
- 2026-12-05: Status: done: Reviewed round 1: background mode is the local macOS default (--headed or DGRID_E2E_HEADED=1 runs headed); full suite 20/20 specs in about 1m16s with the focus check clean (3060 samples, 0 frontmost, 0 cover); pnpm verify and Linux CI (build, verify, 3 E2E shards) pass; release builds have no mode (pnpm check:release-no-background). WebKit workarounds: Prohibited activation policy, window lowered before first show (tao drops always_on_bottom), and private -[WKWebView _setWindowOcclusionDetectionEnabled:] because a covered window otherwise reports hidden and freezes CSS animations. Timing comparison and 5-run criteria dropped by the user; a focus violation warns instead of failing.
