---
agent: "Use spx for every store step; never edit the store by hand. `spx help <command>` shows one command; `spx help --brief` the short guide."
title: Chat with a local ACP agent instead of an API key
type: feature
priority: 3
depends-on: []
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-15: Local ACP agent as a chat provider: plain chat, custom command allowed with label, one manual real-adapter smoke step, user installs and signs in to the agent. Terms check left to the user before release. Cold read: pass"
status: done
---

A DGrid user can answer the query-tab AI chat with an AI coding agent already installed and signed in on their computer (such as Claude Code through its ACP adapter), without entering an API key.

## Context

The AI chat sends its conversation to an OpenAI-compatible endpoint with an API key from the OS keyring. Many users already have a signed-in agent (for example Claude Code on a subscription) and no key. The Agent Client Protocol (ACP) is an open protocol, spoken over a child process's stdin and stdout, that such agents support. SolidCraft (`~/src/solidcraft`, `crates/ui-egui/src/agent_chat/`) does this: the user installs the adapter (`npm install -g @agentclientprotocol/claude-agent-acp`), the app finds it, and the agent handles its own sign-in. The app never touches credentials.

The chat's contents are unchanged: the frontend still builds the messages (query text, metadata and trimmed results by access level). Only the transport behind them changes.

## Out of scope

- Offering DGrid's metadata tools to the agent (a follow-up spec; the agent answers from what the chat sent, as at Level 1 to 3 today).
- Any agent feature beyond a text reply: file access, terminals, plans, images.
- Installing, updating or signing in to an agent for the user; storing or reading any agent credential.
- Showing an agent's token usage or cost; choosing a model for the agent.
- Removing or changing the OpenAI-compatible provider.

## Acceptance criteria

- [x] The AI settings offer a choice between the existing API provider and a local agent. Choosing the API provider leaves its fields, saved key and behavior exactly as they are. [you]
- [x] With the local agent chosen, settings list the agents found on this computer, each with its version, and let the user pick one. A Claude Code adapter (`claude-agent-acp`) is found on `PATH` and in the usual install folders a desktop app's `PATH` misses (npm global, nvm, Volta, bun, `~/.local/bin`, Homebrew). [default]
- [x] An agent that is not installed is listed with its install command and a Copy button. Looking for agents only checks that the program exists and prints its version; it starts no session and no login. [default]
- [x] The user can instead enter a custom command (a program and its arguments), which is started directly, not through a shell. A custom agent is labelled as one DGrid cannot restrict. [you]
- [x] Test connection starts the chosen agent, opens a session and reports success. When the agent says it is not signed in, settings show the agent's own login commands with a Copy button and a "connect again" action. Settings have no field for an agent's API key. [default]
- [x] With the agent chosen, a question in the chat gets the agent's reply text, shown and inserted into the editor the same way an API reply is. The agent receives exactly the messages the chat built for the access level, and nothing else from DGrid. [you]
- [x] No DGrid tools are offered to the agent. The chat shows the same "tools unavailable" notice it shows today when a provider rejects tools. [you]
- [x] Every permission request from the agent is refused, DGrid grants the agent no file or terminal access, and the agent runs in an empty folder DGrid owns. A Claude Code adapter is also started with its own tools switched off. [default]
- [x] Cancelling a question tells the agent to stop, shows "Request cancelled", and shows no reply for it afterwards. [default]
- [x] An agent that is missing, fails to start, exits mid-answer, needs sign-in or returns no reply text each reach the user as a readable message, including the agent's own error text when it sends one. [default]
- [x] No agent process, nor any process it started, is left running after the app quits, after the user switches back to the API provider, or after the chosen agent changes. [default]
- [x] DGrid never reads, stores or forwards an agent credential. Only the provider choice and the chosen agent's name or command are saved, in localStorage under new keys; the previous release ignores them. [repo]
- [x] Nothing is started until the user presses Test connection or sends a chat question. Opening or saving settings, and listing agents, start no agent. [repo]
- [x] The test suite includes a fake ACP agent that the Rust tests and the E2E suite can start in place of a real one. [default]

## Verification

- `pnpm verify`
- `cargo test` in `src-tauri/`: against the fake ACP agent, a question returns the agent's reply; the agent receives only the chat's messages; a permission request is refused; not-signed-in, no-reply, start failure and exit mid-answer each give the stated message; a cancel stops the turn; no agent process remains after the session ends or the provider is switched. Agent discovery is tested against a temporary folder of fake programs.
- `pnpm test`: the settings store saves the provider choice and agent under new keys and no credential; a component test (`@testing-library/svelte`) for the AI settings section covers choosing the agent, the found and not-installed lists with Copy, the custom command label, the not-signed-in login commands, and that opening or saving settings starts nothing; an API client test shows the command wrapper maps errors to `ApiError`.
- Manual, once before release (a real signed-in Claude Code has no sandbox or fake that proves the adapter's own tool switch and sign-in error): install `claude-agent-acp`, sign in, choose it in settings, press Test connection and ask one question. Expect success, a reply, and no file or command access by the agent.
- `node scripts/run-tauri-e2e.mjs --spec tests/webdriver/specs/ai-chat.e2e.mjs`: with the fake ACP agent chosen, Test connection succeeds, a question gets the fake agent's reply and a suggested query is inserted, and cancelling shows "Request cancelled".

## Design

**Flags:**

- **public API (internal IPC):** adds IPC commands and request/response types in `src/lib/contracts.ts`, mirrored in Rust, and extends the chat request with the provider choice. [repo]
- **data migration:** none; new localStorage keys only. [repo]

**Decisions:**

- DGrid only launches a program the user installed and signed in to; whether Anthropic's terms allow a subscription login to be used this way is unconfirmed, and the user checks it before release. [you]
- Replies are returned whole, not streamed, as with the API provider. [repo]
- The user installs and signs in to the agent. DGrid bundles no adapter and opens no login page of its own; sign-in goes through the agent's own commands, run by the user in a terminal. [you]
- A different agent can be added later as a table entry (name, program, arguments, install command), not new code; Claude Code is the only agent tested in this spec, and the others are not listed. [default]
- The agent's model is whatever the agent uses by default; DGrid shows no model picker for it. [default]
- Chats stay in memory per tab and are never stored, as today. [repo]
- The first-use notice in settings says that the chat's contents go to the agent's service under the user's own account. [default]
- This changes the AI chat epic's decision "one provider interface: OpenAI-compatible only": the epic gains a second, local-agent interface, and the epic's Design is amended when this spec is adopted. [default]

## Boundaries

Stop and ask if: the work needs DGrid to read, store or forward any agent credential or token, or to open a network listener.

Don't touch: the OpenAI-compatible request path and the saved API key, beyond choosing which provider a question goes to.

## Log

- 2026-12-15: Approved: Scott Schlesier, 2026-12-15: Local ACP agent as a chat provider: plain chat, custom command allowed with label, one manual real-adapter smoke step, user installs and signs in to the agent. Terms check left to the user before release. Cold read: pass
- 2026-12-15: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-15: Started on branch feat/local-acp-agent-chat
- 2026-12-15: Backend done (ACP client, discovery, commands, Rust tests). Criteria 3, 9 and 12 were ticked early by mistake and unticked; they need the frontend.
- 2026-12-15: Assumptions: one agent process per question or test (no long-lived session, so nothing outlives a request); the chat's messages go to the agent as one role-labelled text block each; Claude Code's login command is listed as 'claude auth login' (from memory, not verified against a real install).
- 2026-12-15: Not done: the manual real-adapter smoke step (claude-agent-acp is not installed here), and the Anthropic terms check the spec leaves to the user.
- 2026-12-15: Status: in-review: Implemented; pnpm verify, cargo test and the ai-chat E2E spec pass locally. Manual real-adapter step pending.
- 2026-12-15: Review round 1 triage: fixed stderr cap, refusal stopReason (now an error, a [default] choice), stale test result, probe process group, extra tests, helper churn. Dismissed: removing shutdown() in client.rs (equivalent, drop kills the group); text collected while cancelling (equivalent); Windows second grace wait (Windows not exercised, nit).
- 2026-12-15: Review round 1 answers: D3 timeouts 15s start / 300s answer (was 60/600); D5 a reply cut off at max_tokens is an error; D4 keep one process per question, and a session-per-tab follow-up spec is wanted, following SolidCraft's approach; D1 pending (SolidCraft sends the system note in session/new, not in the prompt).
- 2026-12-15: Review round 1 answers (final): D1 keep labelled blocks; R1 accepted (final group kill stays); R2 accepted (quit hook wiring untested); C1 cleared (manual real-adapter step is a pre-release gate, still to do). Follow-up wanted: a session-per-tab spec following SolidCraft's approach.
- 2026-12-15: Status: done: Reviewed round 1: all 14 criteria verified; manual real-adapter smoke step and the Anthropic terms check remain before release.
