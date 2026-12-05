---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Make Shell the default tab mode
type: feature
priority: 2
depends-on: [shell-mode-in-query-tabs-with-per-statement-results]
parent: shell-mode-that-runs-scripts-through-mongosh
approved: "Scott Schlesier, 2026-12-05: Shell is the default for all new tabs; all run shortcuts and Run Script run the whole script; read-only, PATH-only mongosh and no paging/history yet accepted. Cold read: not run"
status: done
---

A user's new query tabs open in Shell mode, and every run shortcut and the Run Script button run the whole script.

## Context

Part of the Shell mode epic. Today new tabs open in Query mode. In Shell mode, execute-all and execute-current run the whole script, while execute-selected runs the selection when there is one. The Run Script button also runs the selection. Running the whole script from every run control is temporary: `run-all-current-and-selected-in-shell-mode` brings back separate run modes.

## Acceptance criteria

- [x] A new query tab starts in Shell mode, whether opened from a collection or view in the sidebar or as a new tab. The user can still switch any tab to Query mode. [you]
- [x] Running a collection tab's prefilled default query without edits shows that collection's documents. [repo]
- [x] In Shell mode, the execute-all, execute-current and execute-selected shortcuts, including custom bindings, each run the whole script, with or without a selection and wherever the cursor is. [you]
- [x] In Shell mode, the Run Script button runs the whole script, with or without a selection. [you]
- [x] In Query mode, the run shortcuts and execute control behave as before. Existing Vitest and E2E tests of Query-mode behavior pass with their assertions unchanged, selecting Query mode where they need it. [repo]

## Verification

- `pnpm verify`
- `pnpm test` on store and component tests: a new tab from each entry point is in Shell mode; each of the three shortcuts and the Run Script button run the whole script with text selected.
- `pnpm e2e` with `mongosh` on `PATH`: the full suite, with `shell-mode.e2e.mjs` extended to open a collection and run its prefilled query without switching mode.

## Design

- Shell results stay read-only, so editing documents and exporting from a new tab, including a collection tab, need a switch to Query mode and a re-run. [you]
- A missing `mongosh` is handled as today: the run fails with the not-found message. The lookup stays `PATH` only, accepting that a macOS app launched from Finder may report a Homebrew `mongosh` missing, and there is no fallback to Query mode. [you]
- This does not wait for shell result paging or shell history: until those land, a default tab shows up to 1,000 documents on one page and its runs are not recorded in history. [you]
- Mode is still not remembered across tabs or restarts. [repo]

## Out of scope

- Run All, Run Current and Run Selected in Shell mode (their own spec).
- Editing or exporting shell results.

## Log

- 2026-12-05: Approved: Scott Schlesier, 2026-12-05: Shell is the default for all new tabs; all run shortcuts and Run Script run the whole script; read-only, PATH-only mongosh and no paging/history yet accepted. Cold read: not run
- 2026-12-05: Started on branch feat/make-shell-the-default-tab-mode
- 2026-12-05: Assumption: the collection prefill now uses db.getCollection() for names starting with _ or $, matching a mongosh db member or holding a quote, and brackets for a leading digit, because mongosh cannot run the old prefill for them (criterion 2).
- 2026-12-05: Verification passed locally: pnpm verify (exit 0) and pnpm e2e with mongosh 2.14.3 (21 specs, 95 tests, 0 failures).
- 2026-12-05: Status: in-review
- 2026-12-05: Review round 1 pass 1: fixed unescaped quote/backslash collection names in the prefill and its readers, added tests for three surviving mutants; copy-preview text and open decisions go to the person.
- 2026-12-05: Review round 1 second pass 1 (pass): fixed regex backtracking, control characters in collection names and README; reverted unneeded bracket-form parsing. Dismissed: '$' dot-class mutant (db['a$b'] reaches the same collection), resetAllSubResults mutant (pre-existing line), decoding of hand-typed getCollection escapes (needed by the prefill and matches JavaScript).
- 2026-12-05: Review round 1 final pass 1 (pass): added tests for Query-mode run selected, the hex escape radix and a second db member; dismissed the pre-existing panel name regex for names holding a double quote.
- 2026-12-05: Needs fixes (round 1): 1. reword shortcut descriptions and empty-results hint for Shell mode (D1) 2. copied update preview must run in mongosh (D2) 3. a superseded run must not clear the new run's Cancel (R1) 4. missing-mongosh error needs fitting advice (C1).
- 2026-12-05: Round 1 answers: D3 keep the prefill list; D4 follow-up spec for Format in Shell mode; R2 (Windows npm mongosh.cmd lookup) and R3 (newer mongosh db member) accepted.
- 2026-12-05: Round 1 fixes made (1.1-1.4); D4 follow-up drafted as format-scripts-in-shell-mode (not approved). The superseded-run fix also covers Query-mode runs and page loads, which cleared state the same way.
- 2026-12-05: Review round 2 pass 1 (pass; one Export UI E2E timeout that passed on rerun): fixed replaced runs dropping history and lost-connection reports, added superseded-run tests, corrected the README shortcut table. Dismissed: loop-top superseded mutant (equivalent), panel regex for names holding a double quote (pre-existing).
- 2026-12-05: Review round 2 rerun (pass): added tests for three surviving mutants in Run All paging and cancel. Dismissed as pre-existing: panel regex for names holding a double quote, Query-mode bracket parsing of a name probably holding U+2028. Escalated as pre-existing: result tabs of Run All all use the first collection named in the editor; paging a result during Run All can skip later queries.
- 2026-12-05: Review round 2 final verify (pass): added a control-character name case for a surviving mutant (not re-verified by pass 1, rerun budget used). Dismissed: undecoded hand-typed escapes such as \x41 (not a regression), one-off Field Editing E2E timeout in untouched code (passed on rerun and in CI). Escalated as pre-existing: refresh after a write from a Run All result re-runs the whole editor text.
- 2026-12-05: Review round 2 context filter cleared nothing and raised a pre-existing Query-mode bug: refreshing after an edit or delete, and by code reading paging a single result, resends the whole editor text, which parses to its first statement (parse confirmed by a probe test, UI path read not run), so a leading write can run again.
- 2026-12-05: Round 2 answers: D1 (history and files load into Shell tabs) leave; D4 (paging during Run All) leave; R1 (cancel ordering) accepted.
- 2026-12-05: Needs fixes (round 2): 1. refreshing and paging a result must resend only the query that produced it (D2) 2. each Run All result tab must edit and delete against its own query's collection (D3).
- 2026-12-05: Round 2 fixes made (2.1, 2.2): each result keeps the query that produced it; paging, page size, refresh after writes and export resend that query instead of the editor text, and edits and deletes use its collection. Assumption: export follows the result shown. Round 3 verification follows.
- 2026-12-05: Review round 3 pass 1 (pass): fixed a script result becoming editable and aimed at an earlier query after a cancelled run; a late refresh no longer cancels or replaces a script run; refresh and paging no longer send a write query again, which keeps the old rows on screen; added tests for six surviving mutants.
- 2026-12-05: Review round 3 rerun (pass, 5/5, E2E 95/95): added tests for two surviving mutants (not yet re-verified by pass 1); dismissed the Run All loop-top mutant (equivalent). Escalated as pre-existing: a late refresh after a delete or edit cancels or replaces a newer run; result fields enter the schema cache under the editor's first collection.
- 2026-12-05: Round 3 answers: D1 keep (a write result is not re-run); D2 keep (export follows the result shown); D3 late refresh over a newer run: follow-up, drafted as keep-a-late-refresh-from-interrupting-a-newer-run (not approved); D4 fix here.
- 2026-12-05: Needs fixes (round 3): 1. result field names must be cached for autocomplete under the result's collection (D4). Fixed.
- 2026-12-05: Review round 3 final verify (pass, 5/5, verify and E2E 95/95 at 29b6516): rerun budget used, no further code changes. Dismissed: control-character range mutant (equivalent in effect). Left for the person: custom Default Query suffix now runs in mongosh; queryCollection can throw on non-literal arguments; a silent refresh of a Run All result still shows a spinner; untested refresh of a later Run All result; pre-existing page-size index mismatch on later Run All results.
- 2026-12-05: Round 3 final answers: D1 (custom Default Query suffix runs in mongosh) leave; T1 (four leftovers) follow-up, drafted as tidy-up-query-mode-result-edge-cases-from-the-shell-default-review (not approved).
- 2026-12-05: Status: done: Reviewed round 3: new tabs start in Shell mode and run the whole script; verify and E2E 95/95 passed at 29b6516. Query-mode results now page, refresh, export, edit and delete with their own query. Leftovers are in draft follow-ups.
