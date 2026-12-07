---
agent: "STOP: run `spx help --skill` and follow it before any work on this spec. Use spx for every store step; never edit the store by hand."
title: Pick the AI model from the provider's model list
type: feature
priority: 3
depends-on: []
parent: ai-chat-for-query-tabs
approved: "Scott Schlesier, 2026-12-06: Load models button fills suggestions on the Model field; every model offered, free text still allowed. Cold read: pass"
status: done
---

A DGrid user setting up AI can load the model names their provider offers and pick one, instead of having to know the exact name.

## Context

The Model field in the AI settings is free text, and presets fill only the base URL. The Anthropic, OpenAI and Ollama presets all have `GET <base URL>/models`. Anthropic and OpenAI refuse it without an API key (HTTP 401); a local Ollama needs none. The Model field sits above the API key field, so a user filling the form top to bottom may reach it while the saved key still belongs to another provider.

## Out of scope

- A model list built into the app.
- Showing prices, context sizes or capabilities, or choosing a default model.
- Saving the loaded list between sessions.

## Acceptance criteria

- [x] The AI settings have a Load models action by the Model field. Using it requests `<base URL>/models`; nothing else (opening the settings, typing, choosing a preset, focusing the field) sends that request. [you]
- [x] The request uses the typed API key if there is one, else the saved key, else none. It does not save a typed key, and does not need a model to be set. [repo]
- [x] The base URL is held to the same rules as chat (https, or http for localhost; no username or password), redirects are not followed, and nothing is sent when the URL fails them. [repo]
- [x] Loaded model IDs are offered on the Model field, sorted by ID, without duplicates. All of them can be seen even when the field already holds a value, and typing narrows them to those containing the typed text, ignoring case. [you]
- [x] Picking a model sets and saves the Model setting as typing it would. A name that is not in the list can still be typed and used. [you]
- [x] Every model the provider returns is offered, including ones that cannot chat; when the provider reports further pages, those are included. [you]
- [x] While loading, the action shows that it is working and cannot be started again. [you]
- [x] When loading fails (unreachable, an HTTP error, or a response with no model list), a message says why, including the provider's own error text when it sends one; the Model field keeps its value and stays editable. An empty list says the provider returned no models. [you]
- [x] Changing the base URL, or saving or clearing the API key, discards the loaded list and any message, and a response still in flight for the old settings is ignored. [you]

## Verification

- `pnpm verify`.
- `cargo test` in `src-tauri/`, against a local fake server: path and key sent, no key, URL rules, redirect not followed, several pages, HTTP error with provider text, malformed and empty responses, sorting and duplicates.
- `pnpm test src/__tests__/components/AiSettings.test.ts`: no request without the action; typed key passed and not saved; suggestions, narrowing and picking; free text; loading, error and empty states; list discarded on settings changes, including a late response.
- E2E: extend `tests/webdriver/specs/ai-chat.e2e.mjs`, with the fake provider also serving `/v1/models`: load, pick a model, and see the next chat request use it.
- Manual (Anthropic and OpenAI are third-party services with no sandbox, and need a real key): with each preset and its key, `pnpm dev`, Load models. Expected: the provider's models are listed, and Test connection succeeds with a picked chat model.

## Design

**Flags:** none. Adds one Tauri command; nothing new is stored. [repo]

**Decisions:**

- Loading is an explicit action, so a saved key is never sent to a newly chosen base URL just by moving through the form. [you]
- Model names are not filtered by guessing which ones can chat; such a filter would go stale. [you]
- The request has the same timeout as chat. [repo]

## Log

- 2026-12-06: Adopted by `dgrid/ai-chat-for-query-tabs`
- 2026-12-06: Approved: Scott Schlesier, 2026-12-06: Load models button fills suggestions on the Model field; every model offered, free text still allowed. Cold read: pass
- 2026-12-06: Started on branch feat/pick-ai-model
- 2026-12-06: Assumed: further pages means has_more with last_id, fetched with after_id (Anthropic's shape); a repeated or missing cursor, or more than 500 pages, is an error rather than a partial list; the chat timeout applies to each page; Ollama's data:null with object:list is an empty list
- 2026-12-06: Assumed: success shows 'N models loaded'; the list opens by itself unless focus has moved to another input; Escape closes the list before the settings; Anthropic's /models is sent the same Bearer auth as chat (a dummy key is read as the API key; success with a real key is unproven until the manual step)
- 2026-12-06: Status: in-review
- 2026-12-06: Review round 1 mutants dismissed: suggesting=false in discard (list is empty anyway), same-URL early return, discard before vs after saving the key, scrollIntoView and arrow preventDefault (not observable in jsdom), 500-page cap value, singular '1 model loaded' wording
- 2026-12-06: Review round 1, second pass, dismissed: mutants swapping message styling (styling only) and capping the list at 20 or 50 (no code caps it; paging is tested)
- 2026-12-06: Review round 1 decisions: D1 take focus only from Load models, the Model field or nothing; D2 filter the arriving list by text typed during the load; D3 on a broken page marker show what loaded with a warning; D4 keep (no cancel); D5 keep (presets all send a data array, checked in docs); D6 also read detail and message error fields, chat included; R1 Anthropic and R2 OpenAI/Ollama risks accepted untested
- 2026-12-06: Status: done: Reviewed round 1: 9/9 criteria verified; D1, D2, D3, D6 applied after the last cold pass and checked by tests, mutation and E2E; D4, D5 kept; Anthropic, OpenAI and Ollama real-provider risks accepted untested
