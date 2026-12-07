---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Resize the AI chat, start a new chat, auto-run, and chat defaults
type: feature
priority: 3
depends-on: []
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-06: Draggable chat width, New chat, Auto-run (read-only runs at once, anything else needs confirmation), default level and auto-insert/auto-run settings. Cold read: pass"
status: done
---

A DGrid user can widen or narrow the AI chat, start over in a tab, have a suggested query run as well as inserted (confirming anything that is not read-only), and choose what new chats start with.

## Context

The chat panel has a fixed width of 340px. The only ways to clear a conversation are lowering the access level or closing the tab. Auto-insert has a setting and a per-chat toggle; nothing the assistant writes is run. Every chat starts at Level 1.

## Out of scope

- Running anything that is not shown to be read-only without the user confirming it.
- Saving conversations, or keeping several conversations per tab.
- Level 4 and tool calls (their own specs).
- Whether the chat panel stays open when switching tabs.

## Acceptance criteria

- [x] Dragging the chat panel's left edge changes its width, between 280px and a maximum that leaves the query panel at least 400px; in a window too small for both, 280px wins. [default]
- [x] The width is one value for all tabs and is kept after closing the chat, switching tabs and restarting the app. A saved width too large for the window is limited to what fits. [default]
- [x] The chat has a New chat action that clears the tab's conversation and error, cancels a request in flight, drops a queued insert, and puts the level and both toggles back to the defaults. The text typed but not sent stays. It does not ask for confirmation and does not change the editor or results. [default]
- [x] The chat has an Auto-run toggle beside Auto-insert, and the AI settings have a matching default, off. Auto-run implies auto-insert: turning Auto-run on turns Auto-insert on, and turning Auto-insert off turns Auto-run off. [default]
- [x] With Auto-run on, when a reply's first tagged query is inserted and every statement in it is read-only, it runs at once, as if the user had pressed Run All, including appearing in query history. [you]
- [x] Read-only means every statement is understood by the app's query parser as find, findOne, count, distinct, aggregate without `$out` or `$merge`, getIndexes or explain of a read, with no text left over that the parser ignored. For anything else, including free-form scripts, the chat shows that it needs confirmation and offers Run and Don't run. Run executes it as Run All would; otherwise it stays in the editor, not run. [you]
- [x] A queued insert applied when the user returns to a tab is neither run nor offered for confirmation. [you]
- [x] A reply that arrives while the tab already has a run in progress is not run, and a pending confirmation is withdrawn when the editor text changes, a new message is sent, the conversation is cleared, Auto-run is turned off, the tab's connection or database changes, or the user runs a query in the tab. A reply that arrives after the connection or database changed while it was pending is inserted but neither run nor offered. The chat says the query was not run. [you]
- [x] With Auto-run off, nothing the assistant writes is executed. [repo]
- [x] The AI settings have a default access level (1, 2 or 3; initially 1) next to the auto-insert and auto-run defaults. [you]
- [x] A chat takes the three defaults when it starts (first use in a tab, or New chat). Changing a default later does not alter a chat that has messages. [default]

## Verification

- `pnpm verify`.
- `pnpm test`: width limits and persistence; New chat, including during a pending request, with a queued insert and with a pending confirmation; the toggle implications; the read-only check for each allowed operation, each write operation, `$out`/`$merge` at top level and nested, mixed multi-statement text, trailing text such as a second statement on the same line or `.forEach(...)`, and non-query scripts; confirm and decline; each way a confirmation is withdrawn; no run for a queued insert or during a run; defaults applied to new chats and not to chats with messages.
- E2E: extend `tests/webdriver/specs/ai-chat.e2e.mjs` with the fake provider: set defaults, see a new chat use them, have a read query inserted and run, have a delete inserted and held for confirmation with the seeded data unchanged, decline it, confirm a second one and see the data change, and start a new chat. Drag the panel edge and check the width survives a reload.

## Design

**Flags:** none. New settings are additive localStorage keys; the existing auto-insert key keeps its meaning. [repo]

**Decisions:**

- Auto-run is an opt-in exception to the epic's rule that nothing the assistant writes runs on its own: reads run at once, everything else only after the user confirms. The epic's Design is updated when this is approved. [you]
- The read-only check fails closed: when in doubt, ask. [default]

## Boundaries

Stop and ask if: anything outside the read-only list would need to run without confirmation.

## Log

- 2026-12-06: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-06: Approved: Scott Schlesier, 2026-12-06: Draggable chat width, New chat, Auto-run (read-only runs at once, anything else needs confirmation), default level and auto-insert/auto-run settings. Cold read: pass
- 2026-12-06: Started on branch feat/ai-chat-autorun-and-defaults
- 2026-12-06: Assumption (fail closed): database-level db.aggregate, .pretty() and .toArray() need confirmation; comment-only blocks are not statements and do not block auto-run.
- 2026-12-06: Assumptions: an unused chat (nothing sent or changed) follows the current defaults; paging counts as the user running a query; auto-run sets the Run button to Run All, as pressing it does.
- 2026-12-06: Status: in-review
- 2026-12-06: Review round 1: dismissed as equivalent mutants the explain-args, count-argument-limit, confirmRun isRunning and conditional-detach checks; each is already enforced elsewhere.
- 2026-12-06: Review round 1, second verify: dismissed as equivalent the single-db count and confirmRun isRunning mutants; stored-width validity mutant is minor since the shown width is clamped.
- 2026-12-06: Review round 1, third verify passed; the later test-only commit was not cold-verified. Dismissed the single-db count and stored-width mutants as equivalent or clamped.
- 2026-12-06: Amended: Review D2: a reply is not run after the connection or database changed while it was pending
- 2026-12-06: Review answers: D1 commented-out code gets its own ticket; D3 chat runs leave the Run button mode alone (replaces that assumption); D4 left; D5 toolbar wraps; D6 kept; D7 New chat fixes the defaults; C1 confirmed. Fixes after these answers were not cold-verified (rerun limit).
- 2026-12-06: Status: done: Reviewed round 1: 11/11 criteria verified, review decisions applied, pnpm verify and 21 E2E spec files pass
