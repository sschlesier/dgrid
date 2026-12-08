---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Let the AI chat call metadata tools
type: feature
priority: 3
depends-on: [ai-chat-for-a-query-tab-with-three-levels-of-data-access]
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-06: Tool loop and five metadata tools at Levels 2-3, connection-wide without per-call approval; forced final answer after 8 rounds; text-only history; one retry without tools on 400/422 naming tools; cargo test MongoDB harness in scope. Cold read: pass"
status: done
---

In a chat at Level 2 or above, the assistant can look up databases, collections, field types, indexes and collection stats itself, instead of being limited to the metadata sent up front.

## Context

At Level 2 the chat sends the tab's database's collection names and the tab's collection's fields and types, and nothing else. The assistant cannot ask for another collection's fields. Letting it call tools needs a loop in the backend: the model asks for a tool, the app runs it and sends the result back, and the model carries on until it replies. This spec adds that loop and the metadata tools. The two follow-up specs (result detail, and read-only database queries) reuse the loop.

## Out of scope

- Tools that read result documents (separate spec) or run queries against the data (separate spec).
- Any tool that writes to the database.
- Letting the assistant reach a connection other than the tab's.

## Acceptance criteria

- [x] At Level 2 and Level 3 the assistant may call these tools: list databases, list collections of a database, get the field names and types of a collection, list a collection's indexes, and get a collection's stats (document count and size). At Level 1 it is offered no tools. [you]
- [x] The tools reach any database on the connection the tab had when the question was sent, and no other connection. A call that names a database or collection that does not exist, asks for stats that can't be obtained, or has bad arguments or an unknown tool name, returns an error result to the model, not empty or zero values. Stats for a view or a time-series collection give the document count alone, saying the size is not available. [you]
- [x] No tool changes data or settings, and no tool result contains a value from a document; they return metadata only. The one exception: at Level 3, which already shares documents, an error result carries MongoDB's error message, which can quote document values. At Level 2 it carries only the error code and name. [you]
- [x] Tool calls the model requests are run and their results returned to it until it replies without a tool call. After 8 tool rounds in one send, one last request is made with no tools offered, and its reply is the answer. [you]
- [x] Each tool result is trimmed to a size cap (at most 200 names or fields, 50 indexes, and 20,000 characters in all), with a marker telling the model what was cut. [you]
- [x] Every tool call appears in the chat as it happens, with the tool name, its arguments and whether it succeeded, and can be expanded to show the result sent to the model. The calls stay visible in the conversation after the reply. After a send that fails or is cancelled they stay visible with the error until the next send, New chat or lowering the level. [you]
- [x] Later sends in the same chat carry the conversation text only, not earlier tool calls or their results. [you]
- [x] A tool failure is returned to the model as an error result and does not fail the whole send. A cancel stops the loop, and no further tool call or provider request is made. [you]
- [x] If the first request of a send fails with HTTP 400 or 422 and an error message that mentions tools or functions, the chat retries once without tools and shows that tools are unavailable for this provider. Any other failure is reported as it is today. The next send offers tools again. [you]
- [x] What the chat says Level 2 and Level 3 share includes that the assistant can look up databases, collections, fields, indexes and stats anywhere on the tab's connection. [repo]
- [x] The level rules from the chat spec still hold: lowering the level clears the conversation, and a lower level never receives tools or data from a higher one. [repo]
- [x] `cargo test` can run tests against a real, throwaway MongoDB, locally and in CI, with no server the developer has to start by hand. [you]
- [x] At most 20 tool calls are run in one send; each further call gets an error result saying the limit was reached. Lookups that read a collection have a 30-second server time limit. [you]

## Verification

- `pnpm verify` (includes `cargo test`).
- `cargo test` with a fake provider and a throwaway MongoDB: a scripted tool call gets its result returned and a final reply comes back; each tool's result; no document values in any result; a missing database or collection and bad arguments become error results; after 8 rounds a final request offers no tools; trimming at each cap with its marker; a cancel mid-loop; a provider that rejects tools gets one retry without tools, and other errors get none; no tools in the request at Level 1.
- `pnpm test`: the chat shows each tool call with name, arguments, success and expandable result, including after a failed send; later sends carry no tool results; the level descriptions.
- E2E: `node scripts/run-tauri-e2e.mjs --spec tests/webdriver/specs/ai-chat.e2e.mjs`, extended so the fake provider requests a schema lookup for a second collection at Level 2. The chat shows the call, and the fake's recorded follow-up request contains that collection's fields.

## Design

**Flags:**

- **public API (internal IPC):** the chat command's request and response change to carry the tool scope and the tool calls and results. [repo]
- **data migration:** none. [repo]

**Decisions:**

- The tools report the same information the sidebar and completion get today (fields are sampled; indexes give name, keys, unique, sparse and expiry). [repo]
- The initial Level 2 context from the chat spec is kept, so the model starts with the tab's collection already described and calls tools only for more. [default]
- Tool calls run without asking the user first; choosing Level 2 or higher is the consent, for every database on the connection. [you]
- Tool calls within one model turn run one after another, not in parallel. [default]
- Document keys that are themselves data are reported as field names. [you]
- Disconnecting during a send makes its later tool calls fail. [you]
- A 422 list of validation errors counts as the error message for the retry without tools. [you]

## Boundaries

Stop and ask if: a tool result would need to include a value from a document, or the loop would need to send anything beyond metadata to the provider. Sampling documents inside the app to learn field names and types is expected, and so are the Level 3 error messages above.

## Log

- 2026-12-06: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-06: Approved: Scott Schlesier, 2026-12-06: Tool loop and five metadata tools at Levels 2-3, connection-wide without per-call approval; forced final answer after 8 rounds; text-only history; one retry without tools on 400/422 naming tools; cargo test MongoDB harness in scope. Cold read: pass
- 2026-12-06: Started on branch ai-chat-metadata-tools
- 2026-12-06: Assumption: tool errors pass on only MongoDB's error code and name, never its message, which can quote document values
- 2026-12-06: Assumption: stats come only from $collStats (summed over shards), so views and time-series collections without a count give an error result, with no count_documents fallback
- 2026-12-06: Assumption: disconnecting during a send makes later tool calls return an error; a database counts as existing only when it lists collections
- 2026-12-06: Assumption: a 422 validation list (detail[].loc/msg) counts as the provider's error message for the retry-without-tools rule
- 2026-12-06: Assumption: document keys that are themselves data (dynamic maps) are reported as field names, as the Level 2 context already does
- 2026-12-06: Status: in-review
- 2026-12-06: Review round 1 dismissed: surviving mutants in ai_tools describe()'s fallback arm (no way to provoke that error kind) and the <= at the exact 20,000-character boundary (equivalent in effect)
- 2026-12-06: Review round 1 dismissed: surviving mutants dropping the name sorts (order is not a criterion) and the failed-call styling (cosmetic; the text is tested)
- 2026-12-07: Review round 1 dismissed: no test pins the cancel token being registered before the keychain read (the command needs Tauri state; checked by reading)
- 2026-12-07: Amended: PR review round 1, user's answers: error messages at Level 3, count-only stats for views and time-series, 20-call cap with 30s time limit
- 2026-12-07: Needs fixes (round 1): 1. D2 full error messages at Level 3. 2. D3 count fallback for views and time-series. 3. D4 cap of 20 calls per send. 4. R1 server time limit on lookups. 5. T1 keep an expanded result open when the reply arrives.
- 2026-12-07: Status: in-review
- 2026-12-07: Review round 2, user decided D7: keep only the final turn's text as the reply; text written alongside a tool call is not shown
- 2026-12-07: Review round 2: dismissed the unrun 'Stats are not available' arm in ai_tools.rs; it needs a server returning no collStats, and the summing function behind it is unit-tested. The per-reply expand test was added after the last allowed verify rerun; checked by reintroducing the fault
- 2026-12-07: Review round 2: the risk of a provider rejecting its own echoed reply fields was already accepted by the user (R2, round 1)
- 2026-12-07: Review round 2, user decided: D8 keep the 2,500-character cut on error messages; D9 keep failing the send on a non-object tool call; D10 keep retrying only on JSON error messages; C2 confirmed cleared
- 2026-12-07: Status: done: Reviewed round 2: 13/13 criteria verified, pnpm verify and the AI chat E2E spec pass, open decisions answered
