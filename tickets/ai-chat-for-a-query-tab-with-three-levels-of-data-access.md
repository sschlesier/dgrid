---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: AI chat for a query tab with three levels of data access
type: feature
priority: 3
depends-on: [configure-an-ai-provider-and-send-chat-requests-from-the-backend]
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-06: Per-tab in-memory chat with three access levels (query, +metadata with types, +trimmed results), tagged insert with optional auto-insert and undo; tool calling out of scope. Trim limits 20 docs/100 chars/5 items/20k chars. Cold read: pass; tab-collection decision added"
status: done
---

A user can chat with an AI about the query in a tab, choosing how much the assistant can see (the query only, plus collection metadata, plus the loaded results), and can put the assistant's suggested query into the editor.

## Context

The provider settings and the backend chat command come from the dependency. This spec adds the chat panel and decides what is sent. Editor completion today knows field names only, with no types, so the metadata level needs the schema sampling extended.

## Out of scope

- Any tool the assistant can call, including queries the assistant runs against the database. A later spec adds tool calling, and with it the way the assistant asks for more metadata or untruncated result details.
- Saving conversations beyond the life of a tab; streaming replies; running a suggested query for the user.

## Acceptance criteria

- [x] Each query tab has a chat opened from the query panel. Each tab's conversation is separate, is kept in memory only, and is discarded when the tab or app closes. [you]
- [x] Each chat has an access level selector with Level 1 (query text), Level 2 (adds metadata) and Level 3 (adds loaded results). A new chat starts at Level 1. The chat shows what the current level shares. [you]
- [x] Lowering the level clears the conversation; raising it keeps the conversation. [you]
- [x] Every send builds its context from the state at that moment: the editor's text at Level 1; plus, at Level 2, the collection names of the tab's database and the field names with types of the tab's collection; plus, at Level 3, the results currently loaded for the tab. Nothing from a higher level is sent at a lower level. [you]
- [x] Sampled collection schema also reports each field's type or types, as an additive field of the existing response. Editor completion behaves as before. [you]
- [x] Results sent at Level 3 are the current page only, trimmed as follows: at most 20 documents; any string longer than 100 characters cut with a marker giving the original length; arrays cut after 5 items with a marker giving the original count; the whole results payload capped at 20,000 characters. The model is told the results are truncated, and the chat shows how many documents were included. [default]
- [x] The assistant is instructed to wrap any query it wants inserted in a dedicated tag, and only content inside that tag is insertable. The chat renders a tagged block as code with an Insert action that replaces the editor text. Untagged code blocks have no Insert action. [you]
- [x] An AI setting controls auto-insert, off by default. When on, the first tagged block of a reply replaces the editor text as soon as the reply arrives, and one Undo in the editor restores the previous text. The chat has a toggle that overrides the setting for that chat only, and starts at the setting's value. [you]
- [x] Nothing the assistant writes is executed; running a query stays an explicit user action. [repo]
- [x] With no provider configured, the chat shows how to open the AI settings and sends nothing. [default]
- [x] A request failure or cancel appears in the chat as an error and leaves the conversation and editor unchanged; a request in flight can be cancelled. [default]
- [x] In an E2E run against a fake provider, a user configures it, asks at Level 1 and sees the reply, inserts a tagged query, and the fake provider's recorded requests show the level's content: the query only at Level 1, with collection metadata at Level 2, with trimmed results at Level 3. [you]

## Verification

- `pnpm verify`; `cargo test` in `src-tauri/`.
- `cargo test`: schema sampling returns types, including a field with mixed types, and the existing field list is unchanged.
- `pnpm test` / component tests: level selector and the lowering-clears rule; the context builder per level, including that Level 1 carries no metadata or results and Level 2 carries no results; the truncation rules at their limits (documents, string length, array length, total cap, markers); tag parsing for zero, one and several tagged blocks and for untagged code blocks; Insert and auto-insert replace the editor text with the first tagged block, and Undo restores it; the per-chat override; the no-provider state; error and cancel leave the editor unchanged.
- E2E: `node scripts/run-tauri-e2e.mjs --spec tests/webdriver/specs/ai-chat.e2e.mjs`, using a fake provider the E2E runner starts on loopback, which records the requests it receives. The fake provider and the chat selectors are part of this spec's work.

## Design

**Flags:**

- **public API (internal IPC):** the schema response gains an additive types field; previous consumers ignore it. [repo]
- **data migration:** none; the auto-insert setting is a new localStorage key. [repo]

**Decisions:**

- Level 2 metadata is the tab's database's collection names plus fields and types for the tab's collection only. Fields of other collections the query mentions are not sent, for now. [you]
- Results trimming is aggressive on purpose; getting detail that trimming cut is left to the later tool-calling spec. [you]
- Insertable content is marked with a dedicated tag that parses cleanly. The system prompt tells the model to use it for anything it wants inserted. [you]
- A tab has no collection of its own, so "the tab's collection" is the collection its current query text targets. When none can be determined, Level 2 sends the collection names only. [default]
- Each request carries the conversation text plus one fresh context snapshot for the current level, not the snapshots of earlier turns. [default]
- A shell-mode tab works the same: the editor's text is the query, and the results are what the tab shows. [default]

## Boundaries

Stop and ask if: a level would need to send more than this spec lists, or the work needs the assistant to cause any database call.

## Log

- 2026-12-06: Approved: Scott Schlesier, 2026-12-06: Per-tab in-memory chat with three access levels (query, +metadata with types, +trimmed results), tagged insert with optional auto-insert and undo; tool calling out of scope. Trim limits 20 docs/100 chars/5 items/20k chars. Cold read: pass; tab-collection decision added
- 2026-12-06: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-06: Started on branch feat/ai-chat-query-tab
- 2026-12-06: Status: in-review: implemented; verify, cargo test and E2E pass
- 2026-12-06: Status: in-review
- 2026-12-06: Review round 1: dismissed finding 3 (a single document over the 20,000-character cap sends no documents and the chat says 0 of N); the spec's cap and its included-count display allow it
- 2026-12-06: Review round 1: dismissed the formatting-only hunk in src/stores/app.svelte.ts; the repo's pre-commit prettier reformats the file whenever it is staged, so it cannot be reverted without skipping the hook
- 2026-12-06: Review round 1 decisions: D1 queue an auto-insert for a tab that is not shown and apply it when the tab is shown (commit 85a0fb1); D2 keep sending '(none known)' when the database's collections are not loaded; D3 keep '?' for fields with no sampled type; D4 at Level 3 send the current page of every result tab of a multi-query run, labelled, under the one 20,000-character cap (commit 85a0fb1); R1 accepted: trimValue has no depth limit, bounded by 20 documents and the cap
- 2026-12-06: Needs fixes (round 1): 1. E2E for the tab-switch queue of an auto-insert (D1). 2. E2E for Level 3 across the result tabs of a Run All run (D4).
- 2026-12-06: Review round 1 fixes: 1. E2E applies an auto-insert that arrived while another tab was shown (fails with the queue disabled). 2. E2E checks Level 3 across the result tabs of a Run All run.
- 2026-12-06: Review round 2: dismissed the second-queued-insert overwrite note (a send is blocked while one is pending and a shown tab applies its queue, so no failing sequence exists); added the missing unit tests and a real-WebKit Undo check in the tab-switch E2E
- 2026-12-06: Status: done: Reviewed round 2: all 12 criteria verified; D1-D4 decided, R1 accepted; E2E covers the tab-switch queue and Run All at Level 3
