---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Shell mode in query tabs with per-statement results
type: feature
priority: 2
depends-on: [run-a-shell-script-through-mongosh-from-the-backend, wrap-top-level-script-expressions-to-report-results]
parent: shell-mode-that-runs-scripts-through-mongosh
approved: "Scott Schlesier, 2026-11-22: Shell toggle, run flow, per-statement read-only results, error/cancel/missing-mongosh states. Cold read: pass"
status: done
---

A user can switch a query tab to Shell mode, run arbitrary mongosh JavaScript, and browse each statement's read-only result in the existing Table, JSON and Tree views.

## Context

Part of the Shell mode epic. The backend command (`execute_shell`) and the instrumenter (`instrumentShellScript`) come from the two `depends-on` specs, both done; this spec wires them into the query tab and builds neither. Client-side paging and the truncation notice are `page-and-flag-truncation-of-shell-results`; history is `record-shell-runs-in-query-history`; the Console view and CSV export are separate specs.

Reference: multi-query "Run All" already shows several results as sub-result tabs (`executeQueries` in `src/stores/query.svelte.ts`, `SubQueryResult` in `src/types.ts`, and their rendering in `src/components/QueryPanel.svelte`).

## Acceptance criteria

- [x] Every query tab shows a "Query | Shell" mode switch in the editor toolbar. New tabs start in Query mode. Switching mode keeps the editor text. [default]
- [x] In Query mode, everything behaves as before this change: the existing Vitest and E2E suites pass without edits to their assertions. [repo]
- [x] In Shell mode, the execute control is a single "Run Script" button with no mode dropdown, and the Format button is disabled. [default]
- [x] In Shell mode, running `const n = 2; db.users.find({}); n * 3` against a seeded `users` collection shows two result tabs: the first with the users in the grid, the second with one row whose `value` is `6`. Each result tab's label is the first line of its statement text, cut to 30 characters with an ellipsis, and the tab's tooltip is the full statement text. (Query-mode multi-query tabs keep their `Query N` labels.) [default]
- [x] Table, JSON and Tree views all render a shell result, and BSON types (ObjectId, Date) display as they do for a query result. [repo]
- [x] With text selected in the editor, Run Script runs only the selection; with no selection it runs the whole text. The execute-all and execute-current shortcuts both run the script; execute-selected runs the selection. [default]
- [x] For a shell result, cell editing, the edit-document, insert-document and delete-document actions, and the Export button are not available (context-menu entries, shortcuts and double-click). [you]
- [x] A script that throws shows the error message in the tab's existing error display. [default]
- [x] A script that reports no results and has no error shows "Script finished with no results". [default]
- [x] While a script runs, the existing cancel control stops it and the tab returns to idle with no error shown. [repo]
- [x] When `mongosh` is not installed, running shows the backend's "mongosh was not found on PATH…" message in the error display. [default]

## Verification

- `pnpm verify`
- `pnpm test` on new store and component tests: shell run populates sub-results from a mocked `executeShell`; read-only gating; the mongosh-missing rejection shows its message.
- `node scripts/run-tauri-e2e.mjs --spec tests/webdriver/specs/shell-mode.e2e.mjs` with `mongosh` on `PATH`: a new spec covering the two-result run, view switching, a thrown error, cancel of a sleeping script, and that a shell result's cell context menu has no edit or delete entries. Selection-only runs are proven by the store and component tests, not E2E.
- Manual under `pnpm dev`: run the script from the criteria on a real collection; temporarily rename `mongosh` out of `PATH` and expect the not-found message.

## Design

**Flags:**

- **config change:** the Linux E2E workflow (`.github/workflows/linux-e2e.yml`) installs mongosh with `npm install -g mongosh` before the E2E shards run. [default]

**Decisions:**

- **Mode lives on the tab:** `Tab` in `src/types.ts` gains `mode: 'query' | 'shell'`, default `'query'`. Tabs are not persisted, so nothing else is stored. [default]
- **Run flow:** `instrumentShellScript(text)` → `api.executeShell(connectionId, { script, database, tabId })` → one `SubQueryResult` per returned `ShellResult`, labelled with the matching `statements[index].text`. [repo]
- **Reuse `ExecuteQueryResponse` for the views:** each result is handed to the views as a synthesized `ExecuteQueryResponse` (`documents`, `hasMore: false`, `executionTimeMs` from the run). [default]
- **Until the paging spec lands,** a shell result shows all of its documents (at most 1,000) in one page. [you]
- **Read-only:** add a per-result `readOnly` signal that the grid, context menu and shortcuts check. Hide rather than disable the unavailable actions. [you]
- **Errors:** when the response has `error`, show `error.message` in the error display and no results, as a failed query does today. (The Console view spec later shows output and partial results for this case.) [default]
- **Field-name autocomplete** stays on in Shell mode, unchanged. [default]
- **Mode switch and existing results:** switching mode keeps the results on screen. Read-only is a property of the result, so a shell result stays read-only after switching back to Query mode. [default]
- **Single result:** one shell result shows without a result tab bar, as a single query does, and is still read-only. [repo]
- **Count badge:** a result tab's count badge is the result's document count. [default]
- **No selection:** execute-selected with no selection runs the whole script. The format shortcut does nothing in Shell mode. [default]
- **Wording:** in Shell mode the running message reads "Running script…". [default]
- **mongosh-missing proof:** a store test with a mocked rejection plus the manual step; no E2E case, since the E2E app instance is started with mongosh available. [default]
- **E2E runner:** `scripts/run-tauri-e2e.mjs` checks for `mongosh` at start and fails with a one-line message when it is missing. Selectors for the mode switch and Run Script button go in `tests/webdriver/selectors.mjs`. [default]

## Out of scope

- Paging, the truncation notice and history (their own specs), a Console view of printed output, and CSV export of shell results.
- Remembering the last-used mode across tabs or restarts.
- Any change to how Query mode parses or executes.

## Boundaries

- Stop and ask if: reusing `SubQueryResult` and `ExecuteQueryResponse` for shell results forces a change to how Query-mode results are stored or paged.
- Don't touch: `src/lib/queries.ts`, `src-tauri/src/executor.rs`.

## Log

- 2026-11-22: Approved: Scott Schlesier, 2026-11-22: Shell toggle, run flow, per-statement read-only results, error/cancel/missing-mongosh states. Cold read: pass
- 2026-12-05: Started on branch feat/shell-mode-in-query-tabs-with-per-statement-results
- 2026-12-05: Assumption: Run Script runs the selection when there is one (button and execute-selected); execute-all/current shortcuts run the whole script. Read-only flag is per tab (a run replaces all results), not per result.
- 2026-12-05: Status: in-review: Implemented; verify and full E2E pass; criterion 11 manual step pending
- 2026-12-05: Review round 1 triage: fixed (guard tests for edit/insert shortcuts, Tree edit, Export, QueryPanel wiring, new-tab default, index gaps, run-over-run cancel, whitespace selection). Dismissed: pagination footer risk (hasMore false and page 1 hide the controls); runner reformat hunks (prettier only). Escalated: label ellipsis rule for multi-line statements.
- 2026-12-05: Review round 1 decisions: D1 keep ellipsis on any hidden text (multi-line); R1 accepted risk, mongosh-missing manual step not run (store test with mocked rejection only).
- 2026-12-05: Status: done: Reviewed round 1: criteria 1-10 verified; 11 verified by mocked store test, manual step accepted as risk
