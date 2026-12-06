<script lang="ts">
  import { onMount } from 'svelte';
  import { aiChat, clearAiApiKey, hasAiApiKey, setAiApiKey } from '../api/client';
  import { AI_PRESETS, settingsStore } from '../stores/settings.svelte';

  let keySaved = $state(false);
  let replacing = $state(false);
  let typedKey = $state('');
  let keyError = $state<string | null>(null);

  let testing = $state(false);
  let testResult = $state<{ ok: boolean; message: string } | null>(null);

  const showKeyInput = $derived(!keySaved || replacing);
  const selectedPreset = $derived(
    AI_PRESETS.find((p) => p.baseUrl === settingsStore.aiBaseUrl.trim().replace(/\/+$/, ''))?.id ??
      ''
  );

  onMount(async () => {
    try {
      keySaved = await hasAiApiKey();
    } catch {
      keySaved = false;
    }
  });

  async function saveKey() {
    const key = typedKey.trim();
    if (!key) return;
    keyError = null;
    try {
      await setAiApiKey(key);
      keySaved = true;
      replacing = false;
      typedKey = '';
    } catch (e) {
      keyError = e instanceof Error ? e.message : String(e);
    }
  }

  async function clearKey() {
    keyError = null;
    try {
      await clearAiApiKey();
      keySaved = false;
      replacing = false;
      typedKey = '';
    } catch (e) {
      keyError = e instanceof Error ? e.message : String(e);
    }
  }

  function startReplace() {
    replacing = true;
    typedKey = '';
  }

  function cancelReplace() {
    replacing = false;
    typedKey = '';
  }

  async function testConnection() {
    testing = true;
    testResult = null;
    try {
      await aiChat({
        baseUrl: settingsStore.aiBaseUrl,
        model: settingsStore.aiModel,
        messages: [{ role: 'user', content: 'Reply with the single word: ok' }],
        apiKey: typedKey.trim() || undefined,
      });
      testResult = { ok: true, message: 'Connection successful' };
    } catch (e) {
      testResult = { ok: false, message: e instanceof Error ? e.message : String(e) };
    } finally {
      testing = false;
    }
  }
</script>

<div class="modal-content" data-testid="ai-settings">
  <div class="setting-group">
    <label class="setting-label" for="ai-preset">Provider preset</label>
    <select
      id="ai-preset"
      class="setting-input"
      value={selectedPreset}
      onchange={(e) => settingsStore.applyAiPreset((e.target as HTMLSelectElement).value)}
    >
      <option value="">Custom</option>
      {#each AI_PRESETS as preset (preset.id)}
        <option value={preset.id}>{preset.label}</option>
      {/each}
    </select>
    <p class="setting-hint">
      Any OpenAI-compatible endpoint works. A preset fills the base URL only.
    </p>
  </div>

  <div class="setting-group">
    <label class="setting-label" for="ai-base-url">Base URL</label>
    <input
      id="ai-base-url"
      class="setting-input"
      type="text"
      value={settingsStore.aiBaseUrl}
      placeholder="https://api.openai.com/v1"
      oninput={(e) => settingsStore.setAiBaseUrl((e.target as HTMLInputElement).value)}
      spellcheck={false}
    />
    <p class="setting-hint">Must be https, or http for localhost.</p>
  </div>

  <div class="setting-group">
    <label class="setting-label" for="ai-model">Model</label>
    <input
      id="ai-model"
      class="setting-input"
      type="text"
      value={settingsStore.aiModel}
      oninput={(e) => settingsStore.setAiModel((e.target as HTMLInputElement).value)}
      spellcheck={false}
    />
  </div>

  <div class="setting-group">
    <label class="setting-label" for="ai-api-key">API key</label>
    {#if showKeyInput}
      <div class="setting-input-row">
        <input
          id="ai-api-key"
          class="setting-input"
          type="password"
          autocomplete="off"
          bind:value={typedKey}
          spellcheck={false}
        />
        <button class="action-btn" onclick={saveKey} disabled={!typedKey.trim()}>Save key</button>
        {#if replacing}
          <button class="action-btn" onclick={cancelReplace}>Cancel</button>
        {/if}
      </div>
    {:else}
      <div class="setting-input-row">
        <span class="key-status" data-testid="ai-key-status">API key saved</span>
        <button class="action-btn" onclick={startReplace}>Replace</button>
        <button class="action-btn" onclick={clearKey}>Clear</button>
      </div>
    {/if}
    {#if keyError}
      <p class="ai-error" role="alert">{keyError}</p>
    {/if}
    <p class="setting-hint">Stored in the OS keyring. Never shown again once saved.</p>
  </div>

  <div class="setting-group">
    <label class="setting-label auto-insert-label">
      <input
        type="checkbox"
        checked={settingsStore.aiAutoInsert}
        onchange={(e) => settingsStore.setAiAutoInsert((e.target as HTMLInputElement).checked)}
        data-testid="ai-auto-insert"
      />
      Insert suggested queries automatically
    </label>
    <p class="setting-hint">
      When on, the first tagged query in a reply replaces the editor text. Undo restores it. Each
      chat can override this.
    </p>
  </div>

  <div class="setting-group">
    <div class="setting-input-row">
      <button class="action-btn" onclick={testConnection} disabled={testing}>
        {testing ? 'Testing…' : 'Test connection'}
      </button>
    </div>
    {#if testResult}
      <p
        class={testResult.ok ? 'ai-success' : 'ai-error'}
        role="status"
        data-testid="ai-test-result"
      >
        {testResult.message}
      </p>
    {/if}
  </div>
</div>

<style>
  .modal-content {
    padding: var(--space-lg);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-md);
  }

  .setting-group {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }

  .setting-label {
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-semibold);
    color: var(--color-text-primary);
  }

  .setting-input-row {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
  }

  .setting-input {
    flex: 1;
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    font-family: var(--font-mono, monospace);
    color: var(--color-text-primary);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    transition: border-color var(--transition-fast);
  }

  .setting-input:focus {
    outline: none;
    border-color: var(--color-primary);
  }

  .setting-hint {
    font-size: var(--font-size-xs);
    color: var(--color-text-muted);
    margin: 0;
  }

  .key-status {
    flex: 1;
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
  }

  .action-btn {
    padding: var(--space-xs) var(--space-sm);
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    transition: all var(--transition-fast);
  }

  .action-btn:hover:not(:disabled) {
    background-color: var(--color-bg-hover);
  }

  .action-btn:disabled {
    opacity: 0.5;
  }

  .auto-insert-label {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
  }

  .ai-error {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-error, #d73a49);
  }

  .ai-success {
    margin: 0;
    font-size: var(--font-size-sm);
    color: var(--color-success, #2da44e);
  }
</style>
