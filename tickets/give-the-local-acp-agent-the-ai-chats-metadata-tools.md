---
agent: "Use spx for every store step; never edit the store by hand. `spx help <command>` shows one command; `spx help --brief` the short guide."
title: Give the local ACP agent the AI chat's metadata tools
type: feature
priority: 3
depends-on: [chat-with-a-local-acp-agent-instead-of-an-api-key, let-the-ai-chat-call-metadata-tools]
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-15: Local ACP agents get the metadata tools via a stdio MCP server over a private Unix socket (following SolidCraft); final answer only as the reply; every agent, no per-call prompt; macOS and Linux, Windows later; one manual real-adapter step. Cold read: pass (run before the final review answers)"
stage: started
status: done
---

A DGrid user who answers the AI chat with a local ACP agent gets the same database lookups at Levels 2 and 3 as one using an API provider.

## Context

With an API provider, the assistant can call five metadata tools (list databases, list collections, get fields, list indexes, get collection stats). With a local agent no tool is offered, and a chat at Level 2 or 3 shows the "tools unavailable" notice.

ACP lets the client name MCP servers in `session/new`, and every agent must support the stdio kind: the agent starts the named program and talks MCP to it. SolidCraft (https://github.com/tangency-labs/solidcraft, `crates/ui-egui/src/agent_chat/`) reaches its own tools this way: the program it names is its own binary, which forwards each call to the running app, authenticated by a per-launch token in a file only the user can read. The token never passes through the agent. It recognises a permission request for its own tool by the exact tool name (`mcp__<server>__<tool>`) and kind, and starts the Claude Code adapter with `strictMcpConfig`.

The adapter's version 0.118.0 words an MCP permission request differently (its title is `server: tool`), so SolidCraft's title check alone would refuse DGrid's tools there.

DGrid refuses every permission request today.

## Out of scope

- New tools, or changes to what the existing tools return. That includes running queries and reading loaded results, which have their own specs.
- Keeping an agent or its session alive between questions.
- Tools for MCP clients DGrid did not start.
- The draft MCP-over-ACP extension.
- Tools for a local agent on Windows.
- Any other agent feature: file access, terminals, the agent's own tools, the user's own MCP servers.

## Acceptance criteria

- [x] On macOS and Linux, at Levels 2 and 3, a local agent is offered the same tools an API provider is offered for that question, with the same names, arguments, results, caps and error-message rule. At Level 1 it is offered none. [you]
- [x] The agent reaches the tools through a stdio MCP server, a program of DGrid's own that forwards each call to the running app. Starting it opens no window and no second copy of the app. [you]
- [x] An agent's call is answered from the tab's connection as it was when the question was sent, and runs in the running app: neither the agent nor the MCP server is given the connection string or a password. [repo]
- [x] The MCP server reaches the app over a Unix socket that only the same user can open. A call is accepted only with that question's secret, which is never passed to the agent in its messages, arguments or environment. [you]
- [x] No tool is reachable once the question has ended, and no socket, secret or MCP server process is left behind, including after a cancel, an agent crash or quitting the app. DGrid opens no network listener. [repo]
- [x] A permission request for one of DGrid's tools is allowed once, without asking the user; it is recognised only by DGrid's exact server and tool name. Every other permission request is still refused. [default]
- [x] When the agent calls DGrid tools, the reply is only the text it writes after its last call; earlier text is not shown, inserted or run. [you]
- [x] On Windows a local agent is offered no tools, and the chat shows the "tools unavailable" notice as it does today. [you]
- [x] The agent's calls appear in the chat as an API provider's calls do: name and arguments when started, then success or failure with the result. [repo]
- [x] One question runs at most 20 tool calls; a call past that returns the same "limit reached" error an API provider gets, and the question continues. [repo]
- [x] A call with an unknown tool, bad arguments, a disconnected connection or a MongoDB error returns an error result to the agent and does not fail the question. [repo]
- [x] Cancelling a question stops the agent and any tool call in progress, and shows "Request cancelled". [repo]
- [x] When an agent answers without ever starting the MCP server, the chat shows the "tools unavailable" notice. [repo]
- [x] The fake ACP agent can start the named MCP server, list and call its tools, and can act as an agent that ignores it. [default]

## Verification

- `pnpm verify`
- `cargo test` in `src-tauri/`: with the fake ACP agent and a throwaway MongoDB, the offered tool list per level; a call returns the seeded database's metadata; the call limit; the error cases; the reply holding only the text after the last call; a DGrid tool permitted and any other request refused; a wrong secret rejected; socket permissions; nothing left after the question ends, cancels or the agent crashes; the unavailable notice; the cleanup run when the app quits; the MCP server program answering without opening the app.
- The fake agent words its permission requests both as SolidCraft expects and as adapter 0.118.0 sends them.
- A test of the Windows behavior (no tools, notice shown) that runs on any platform; the Windows build still compiles in the release workflow.
- `node scripts/run-tauri-e2e.mjs --spec tests/webdriver/specs/ai-chat.e2e.mjs`, extended: at Level 2 with the fake agent, the agent lists collections of the seeded database, the chat shows the call and the reply uses its result.
- Manual, once before release (a real signed-in Claude Code cannot be faked, and it alone proves the adapter starts the server and names the tools as DGrid expects): with `claude-agent-acp` chosen, ask at Level 2 which collections the database has. Expect a tool call in the chat, the right names in the reply, and no file or command access.

## Design

**Decisions:**

- Follow SolidCraft: a stdio MCP server that calls back into the running app. [you]
- The callback uses a Unix socket, where SolidCraft uses a loopback TCP port. [you]
- Every agent is offered the tools, custom commands included, with no approval per call, as with an API provider. [you]
- macOS and Linux first; Windows is left for a later spec. [you]
- The call limit of 20 applies; the API provider's limit of 8 tool rounds does not, because the agent runs its own loop. [default]
- Tool time counts toward the existing 300 second answer limit. [repo]

## Boundaries

Stop and ask if: the tools cannot be offered without a network listener, or without loosening any other restriction on the agent.

Don't touch: the API provider's request path.

## Log

- 2026-12-15: Approved: Scott Schlesier, 2026-12-15: Local ACP agents get the metadata tools via a stdio MCP server over a private Unix socket (following SolidCraft); final answer only as the reply; every agent, no per-call prompt; macOS and Linux, Windows later; one manual real-adapter step. Cold read: pass (run before the final review answers)
- 2026-12-19: Started on branch feat/give-the-local-acp-agent-metadata-tools
- 2026-12-19: Assumptions: the MCP server is the DGrid binary run as --mcp-tools <folder>; if the socket cannot be made, the agent gets no tools and the chat shows the notice; a permission is DGrid's when the title is mcp__dgrid__<tool> or, as claude-agent-acp 0.118.0 words it, 'dgrid: <tool>', with kind other or none and every other name agreeing; the limit message is repeated in acp/lookups.rs so the API request path stays unedited (ai.rs changes only a constant's visibility).
- 2026-12-19: Local results: pnpm type-check, lint, test (1242), build, cargo clippy and cargo test pass; ai-chat E2E 11/11 alone (one run beside lint, tsc and Vitest timed out waiting for field names in the API-provider test). Not done: the manual real-adapter step (claude-agent-acp is not installed here) and a Windows build (release workflow only). Quit cleanup is tested at the registry and socket-close level, not by quitting the app.
- 2026-12-19: Status: in-review
- 2026-12-19: Manual real-adapter step run on 2026-12-19 with claude-agent-acp 0.95.0 (/Users/scotts/.local/bin/claude-agent-acp-wrapper), driven by a temporary uncommitted E2E spec at Level 2 against a throwaway MongoDB: the adapter started the server, list_collections ran and succeeded, the reply named both collections, no other tool call shown. To repeat after the user updates the adapter.
- 2026-12-19: Review pass 1 (round 1): all 14 criteria verified. Fixed: tests added for unreported calls, the agent's own tools, permission after cancel, unfinished calls, toolName disagreement, ping, socket removal on cancel and the long temp folder. Dismissed: surviving mutants at client.rs:275 (timing race), client.rs:334 (masked by the cut after the result), bridge.rs:89 (listen failure cannot be provoked), bridge.rs:249, mcp.rs:80, lib.rs exit code (trivial), acp/mod.rs quit wiring (testing it would end other tests' agents), commands/ai.rs:97 and :131 (covered by E2E); code review's unfinished-result relabel, late result delivery and long comment line.
- 2026-12-19: Manual real-adapter step repeated on claude-agent-acp 0.118.1 after the user's update, same temporary spec: list_collections ran and succeeded, the reply named both collections, tools not reported unavailable, no other tool call shown.
- 2026-12-19: Review pass 1, second run: all 14 criteria verified. Fixed: the quit cleanup is now run by a test, the reply cut at a reported call is tested, fake agent header rewrapped. Dismissed: lookups.rs:121 (the cancelled agent only gets a discarded error; no call can run), lib.rs exit code (trivial), code review's empty-result 'unfinished' inference (results are always JSON), no timeout reading the secret (same user only, bounded by the question), lazy-start notice (criterion 13 asks for it). Note: with the user's defaultMode auto the adapter sends no permission request; the verifier forced default mode and the request was recognised and allowed.
- 2026-12-19: Review pass 1, third run: all 14 criteria verified; mutation cut short at the user's prompting on run time (not run: offer() tool names, tools_ignored branch, returned tool_calls, run_mcp_tools, tool_server(); mcp.rs:57 exit mutant appears to hang the server test). Fixed: bounded server wait and a call without arguments. Dismissed: lookups.rs:121 (nearly equivalent), client.rs:275 drain (timing race, raised as a risk), cargo test --lib needing the binary built (the assert says why).
- 2026-12-20: Review round 1 answers: D1 match the API provider (a cancelled lookup stays unfinished, no end event); D2 fail the question with the reason when the tool channel cannot be made. Accepted risks (Valid while: the agent is started under strictMcpConfig and only the Unix tool path exists): R1 a custom agent's own server named dgrid could be allowed once; R2 text before an unreported call could slip into the reply (a race across two pipes); R3 an agent with other permission wording gets every lookup refused; R4 Windows build unchecked until the release workflow; R5 Linux AppImage untried; R6 a dgrid-mcp-* temp folder stays after a DGrid crash.
- 2026-12-20: Status: done: Reviewed round 1: all 14 criteria verified; 2 decisions fixed, 6 risks accepted; manual real-adapter step passed on 0.95.0 and 0.118.1; Windows build unchecked until the release workflow
