<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { aiChatStore, type SendOptions } from '../stores/aiChat.svelte';
  import { settingsStore } from '../stores/settings.svelte';
  import {
    AI_LEVELS,
    clampChatWidth,
    describeShared,
    parseReply,
    type AiAccessLevel,
  } from '../lib/aiChat';
  import type { AiToolCall } from '../lib/contracts';

  interface Props {
    tabId: string;
    getContext: SendOptions['getContext'];
    onInsert: (_query: string) => boolean;
    onClose: () => void;
    /** Width shared by the query panel and the chat. */
    availableWidth?: number;
  }

  let { tabId, getContext, onInsert, onClose, availableWidth = 0 }: Props = $props();

  let draft = $state('');

  // A call moves from the pending list to its reply, so what is expanded is kept here.
  const expanded = new SvelteSet<string>();

  function remember(key: string, open: boolean) {
    if (open) expanded.add(key);
    else expanded.delete(key);
  }

  const width = $derived(clampChatWidth(settingsStore.aiChatWidth, availableWidth));

  function startResize(event: MouseEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;

    function onMouseMove(e: MouseEvent) {
      // The chat is on the right, so moving its left edge leftwards widens it.
      const wanted = startWidth + (startX - e.clientX);
      settingsStore.setAiChatWidth(clampChatWidth(wanted, availableWidth));
    }

    function onMouseUp() {
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    }

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  }

  const chat = $derived(aiChatStore.getChat(tabId));
  const pending = $derived(chat.pendingQuestion !== null);
  const lastIncluded = $derived(
    [...chat.messages].reverse().find((m) => m.role === 'user')?.resultsIncluded ?? null
  );

  async function send() {
    const question = draft.trim();
    if (!question || pending) return;
    draft = '';
    const resets = aiChatStore.resetCount(tabId);
    const ok = await aiChatStore.send(tabId, question, { getContext });
    // A question dropped by New chat does not come back.
    if (!ok && !draft && aiChatStore.resetCount(tabId) === resets) draft = question;
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send();
    }
  }
</script>

{#snippet toolActivity(
  sendId: string | undefined,
  calls: AiToolCall[],
  unavailable: boolean,
  running: boolean
)}
  {#if unavailable}
    <p class="ai-shares" role="status" data-testid="ai-tools-unavailable">
      Tools are unavailable for this provider.
    </p>
  {/if}
  {#each calls as call (call.id)}
    {@const key = `${sendId}:${call.id}`}
    <details
      class="ai-tool"
      data-testid="ai-tool-call"
      open={expanded.has(key)}
      ontoggle={(e) => remember(key, e.currentTarget.open)}
    >
      <summary>
        <code>{call.name} {call.arguments}</code>
        <span class="ai-tool-status" class:failed={call.ok === false}>
          {#if call.ok === true}
            succeeded
          {:else if call.ok === false}
            failed
          {:else}
            {running ? 'running…' : 'not finished'}
          {/if}
        </span>
      </summary>
      <pre data-testid="ai-tool-result">{call.result ?? 'No result.'}</pre>
    </details>
  {/each}
{/snippet}

<div class="ai-chat" data-testid="ai-chat" style="width: {width}px">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="ai-resize" data-testid="ai-resize" onmousedown={startResize}></div>

  <div class="ai-chat-header">
    <select
      class="ai-level"
      aria-label="Access level"
      value={chat.level}
      onchange={(e) =>
        aiChatStore.setLevel(tabId, Number((e.target as HTMLSelectElement).value) as AiAccessLevel)}
    >
      {#each AI_LEVELS as l (l.level)}
        <option value={l.level}>{l.label}</option>
      {/each}
    </select>
    <button class="ai-btn ai-new-chat" onclick={() => aiChatStore.newChat(tabId)}>New chat</button>
    <button class="ai-close" onclick={onClose} title="Close chat" aria-label="Close chat">×</button>
  </div>

  <div class="ai-toggles">
    <label class="ai-toggle ai-auto-insert">
      <input
        type="checkbox"
        checked={chat.autoInsert}
        onchange={(e) => aiChatStore.setAutoInsert(tabId, (e.target as HTMLInputElement).checked)}
      />
      Auto-insert
    </label>
    <label class="ai-toggle ai-auto-run">
      <input
        type="checkbox"
        checked={chat.autoRun}
        onchange={(e) => aiChatStore.setAutoRun(tabId, (e.target as HTMLInputElement).checked)}
      />
      Auto-run
    </label>
  </div>

  <p class="ai-shares" data-testid="ai-shares">Shares {describeShared(chat.level)}.</p>

  {#if !settingsStore.aiConfigured}
    <div class="ai-empty" data-testid="ai-not-configured">
      <p>No AI provider is configured, so nothing is sent.</p>
      <button class="ai-btn" onclick={() => settingsStore.requestSettings('ai')}>
        Open AI settings
      </button>
    </div>
  {:else}
    <div class="ai-messages" data-testid="ai-messages">
      {#each chat.messages as message, i (i)}
        {@render toolActivity(
          message.sendId,
          message.toolCalls ?? [],
          message.toolsUnavailable ?? false,
          false
        )}
        <div class="ai-message {message.role}">
          {#if message.role === 'assistant'}
            {#each parseReply(message.content) as part, j (j)}
              {#if part.type === 'query'}
                <div class="ai-query">
                  <pre><code>{part.text}</code></pre>
                  <button class="ai-btn ai-insert" onclick={() => onInsert(part.text)}>
                    Insert
                  </button>
                </div>
              {:else}
                <span class="ai-text">{part.text}</span>
              {/if}
            {/each}
          {:else}
            <span class="ai-text">{message.content}</span>
          {/if}
        </div>
      {/each}
      {#if chat.pendingQuestion !== null}
        <div class="ai-message user">
          <span class="ai-text">{chat.pendingQuestion}</span>
        </div>
        {@render toolActivity(chat.sendId, chat.toolCalls, chat.toolsUnavailable, true)}
        <div class="ai-message assistant ai-thinking">Thinking…</div>
      {:else}
        {@render toolActivity(chat.sendId, chat.toolCalls, chat.toolsUnavailable, false)}
      {/if}
    </div>

    {#if lastIncluded}
      <p class="ai-included" data-testid="ai-results-included">
        Results sent: {lastIncluded.included} of {lastIncluded.total} documents (trimmed).
      </p>
    {/if}

    {#if chat.run?.status === 'confirm'}
      <div class="ai-run" role="alert" data-testid="ai-run-confirm">
        <span>Not run yet: this query is not known to be read-only.</span>
        <button class="ai-btn ai-run-yes" onclick={() => aiChatStore.confirmRun(tabId)}>Run</button>
        <button class="ai-btn ai-run-no" onclick={() => aiChatStore.declineRun(tabId)}>
          Don't run
        </button>
      </div>
    {:else if chat.run}
      <p class="ai-shares" role="status" data-testid="ai-not-run">
        The suggested query was not run{chat.run.reason ? `: ${chat.run.reason}` : ''}.
      </p>
    {/if}

    {#if chat.error}
      <p class="ai-error" role="alert" data-testid="ai-error">{chat.error}</p>
    {/if}

    <div class="ai-input-row">
      <textarea
        class="ai-input"
        rows="2"
        placeholder="Ask about this query…"
        bind:value={draft}
        onkeydown={handleKeydown}
      ></textarea>
      {#if pending}
        <button class="ai-btn" onclick={() => aiChatStore.cancel(tabId)}>Cancel</button>
      {:else}
        <button class="ai-btn primary ai-send" onclick={send} disabled={!draft.trim()}>
          Send
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .ai-chat {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
    position: relative;
    flex-shrink: 0;
    box-sizing: border-box;
    padding: var(--space-sm);
    border-left: 1px solid var(--color-border-medium);
    background-color: var(--color-bg-secondary);
    overflow: hidden;
  }

  .ai-resize {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 5px;
    cursor: col-resize;
    transition: background-color var(--transition-fast);
  }

  .ai-resize:hover,
  .ai-resize:active {
    background-color: var(--color-primary);
  }

  .ai-chat-header {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
  }

  .ai-level {
    flex: 1;
    min-width: 0;
    padding: var(--space-xs);
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
    background-color: var(--color-bg-primary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
  }

  .ai-toggles {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-sm);
  }

  .ai-new-chat {
    white-space: nowrap;
  }

  .ai-toggle {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
    white-space: nowrap;
  }

  .ai-close {
    background: none;
    border: none;
    font-size: var(--font-size-lg, 18px);
    color: var(--color-text-secondary);
    cursor: pointer;
  }

  .ai-shares,
  .ai-included {
    margin: 0;
    font-size: var(--font-size-xs, 11px);
    color: var(--color-text-secondary);
  }

  .ai-empty {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--space-sm);
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }

  .ai-empty p {
    margin: 0;
  }

  .ai-messages {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
    overflow-y: auto;
  }

  .ai-message {
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    border-radius: var(--radius-sm);
    white-space: pre-wrap;
    word-break: break-word;
  }

  .ai-message.user {
    align-self: flex-end;
    background-color: var(--color-primary-light);
    color: var(--color-text-primary);
  }

  .ai-message.assistant {
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
  }

  .ai-tool {
    flex-shrink: 0;
    font-size: var(--font-size-xs, 11px);
    color: var(--color-text-secondary);
  }

  .ai-tool summary {
    cursor: pointer;
    word-break: break-word;
  }

  .ai-tool code {
    font-family: var(--font-mono, monospace);
  }

  .ai-tool-status.failed {
    color: var(--color-error, #d73a49);
  }

  .ai-tool pre {
    max-height: 160px;
    margin: var(--space-xs) 0 0;
    padding: var(--space-xs);
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--font-mono, monospace);
    background-color: var(--color-bg-primary);
    border-radius: var(--radius-sm);
  }

  .ai-thinking {
    color: var(--color-text-secondary);
  }

  .ai-query {
    margin: var(--space-xs) 0;
  }

  .ai-query pre {
    margin: 0 0 var(--space-xs);
    padding: var(--space-xs);
    overflow-x: auto;
    font-family: var(--font-mono, monospace);
    background-color: var(--color-bg-secondary);
    border-radius: var(--radius-sm);
  }

  .ai-run {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-xs);
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    color: var(--color-warning-text);
    background-color: var(--color-warning-light);
    border: 1px solid var(--color-warning);
    border-radius: var(--radius-sm);
  }

  .ai-run span {
    flex-basis: 100%;
  }

  .ai-input-row {
    display: flex;
    gap: var(--space-xs);
    align-items: flex-end;
  }

  .ai-input {
    flex: 1;
    resize: none;
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    font-family: inherit;
    color: var(--color-text-primary);
    background-color: var(--color-bg-primary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
  }

  .ai-btn {
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
    background-color: var(--color-bg-primary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    cursor: pointer;
  }

  .ai-btn:hover:not(:disabled) {
    background-color: var(--color-bg-hover);
  }

  .ai-btn:disabled {
    opacity: 0.5;
  }

  .ai-error {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-error, #d73a49);
  }
</style>
