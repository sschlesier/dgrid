---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Configure an AI provider and send chat requests from the backend
type: feature
priority: 3
depends-on: []
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-06: Provider settings with presets, whole-reply OpenAI-compatible chat command, Test connection; https or loopback http only. Key in keyring only. Cold read: pass; one verification gap fixed"
status: done
---

A user can point DGrid at an OpenAI-compatible AI provider with a base URL, model and API key, and the app can send a conversation to it and get the assistant's reply back, as the foundation for the AI query chat.

## Context

Nothing in DGrid talks to an AI provider today. The query chat (a follow-up spec) needs a configured provider and a backend command to call. One OpenAI-compatible chat client covers hosted providers, Claude through Anthropic's compatible endpoint, and local servers such as Ollama. This spec adds no chat UI.

## Out of scope

- The chat panel, access levels, and what query, metadata or results are put in a request (the chat spec).
- Tool calls and any provider feature beyond plain chat messages.
- A native Anthropic client; more than one configured provider.

## Acceptance criteria

- [x] Settings has an AI section with fields for base URL, model and API key, and a preset picker offering Anthropic, OpenAI and local Ollama. Choosing a preset fills the base URL (`https://api.anthropic.com/v1`, `https://api.openai.com/v1`, `http://localhost:11434/v1`) and leaves model and key as the user has them; every field stays editable afterwards. [you]
- [x] The API key is stored only in the OS keyring (the mock store in E2E mode). It is never written to `connections.json`, localStorage or any other file, and the settings UI never shows a saved key back: it shows that one is set, and offers to replace or clear it. [repo]
- [x] Base URL and model are saved in localStorage as new keys; existing stored data is unchanged. [default]
- [x] A backend command takes a list of role/content messages and returns the assistant's reply text from `POST <base URL>/chat/completions`, authenticated with the stored key. [you]
- [x] The command fails with a validation error, and sends nothing, when the base URL or model is unset, or when the base URL is not `https`, with `http` allowed only for a loopback host. [you]
- [x] An HTTP error from the provider, an unreachable host and a response with no reply text each reach the caller as an error carrying a readable message, including the provider's own error message when it sends one. [default]
- [x] A request in flight can be cancelled; a cancelled request returns a cancelled result and the app makes no further calls for it. [default]
- [x] A Test connection button in the AI settings sends one minimal chat request using the values currently in the form (the typed key if one was entered, else the saved key) and shows success, or the same readable error as above. It follows the same URL rule and sends nothing when the form fails it. [you]
- [x] The app makes a request to the provider only when the chat command is invoked or the user presses Test connection; opening or saving settings sends nothing. [repo]

## Verification

- `pnpm verify`
- `cargo test` in `src-tauri/`: against a local fake provider, the request has the path, bearer key, model and messages; the reply text is returned; unset URL or model, a non-loopback `http` URL, 401 with a provider message, a malformed body, a refused connection and a cancel each give the stated result and the fake receives nothing for the validation cases.
- `pnpm test`: preset selection fills the URL and leaves model and key; a settings test shows the key is not in localStorage after saving and that base URL and model persist; an API client test shows the command wrapper maps errors to `ApiError`.
- A component test (`@testing-library/svelte`) for the AI settings section: saved key is not shown, replace and clear work, Test connection shows success and failure, and opening or saving settings makes no provider call.

## Design

**Flags:**

- **public API (internal IPC):** adds an IPC command and a request/response type in `src/lib/contracts.ts`, mirrored in Rust. [repo]
- **data migration:** none; new localStorage keys only, which the previous release ignores. [repo]

**Decisions:**

- The key lives under the same keyring service as connection passwords, with its own account name, and uses the existing mock store in E2E mode. [repo]
- Replies are returned whole, not streamed. [you]
- Presets fill the base URL only. They don't fill a model, because model names change often. [default]

## Boundaries

Stop and ask if: the work needs a request to leave the app other than the chat command.

## Log

- 2026-12-06: Approved: Scott Schlesier, 2026-12-06: Provider settings with presets, whole-reply OpenAI-compatible chat command, Test connection; https or loopback http only. Key in keyring only. Cold read: pass; one verification gap fixed
- 2026-12-06: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-06: Started on branch feat/ai-provider-chat-backend
- 2026-12-06: Status: in-review
- 2026-12-06: Review round 1 triage: dismissed response body size cap (outbound request to a user-configured endpoint, one local user, 120s timeout); dismissed blocking keyring call in async command (existing connection handlers do the same); dismissed missing E2E (spec Verification lists none; Test connection needs a fake provider); fixed the rest
- 2026-12-06: Review round 1 re-verify: added tests for the surviving mutants (password-only URL, valid roles, key store/clear logic, clear failure, cancel replace); dismissed equivalent mutants (empty base URL and no-host checks: url::parse already rejects them) and the cosmetic empty provider message
- 2026-12-06: Review decisions (round 1, Scott Schlesier): D1 keep no redirects; D2 leave Test connection without cancel; D3 loopback by name (localhost, 127.x, ::1); R1 accepted unnoticed keyring-delete failure when the key is unreadable
- 2026-12-06: Status: done: Reviewed round 1: all 9 criteria verified; D1-D3 kept as built, R1 accepted
