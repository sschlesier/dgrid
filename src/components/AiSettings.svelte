<script lang="ts">
  import { onMount, tick } from 'svelte';
  import {
    aiChat,
    clearAiApiKey,
    hasAiApiKey,
    listAiAgents,
    listAiModels,
    setAiApiKey,
    testAiAgent,
  } from '../api/client';
  import {
    AI_PRESETS,
    CUSTOM_AGENT,
    settingsStore,
    type AiProvider,
  } from '../stores/settings.svelte';
  import { aiChatStore } from '../stores/aiChat.svelte';
  import { AI_LEVELS, describeShared, type AiAccessLevel } from '../lib/aiChat';
  import type { AiAgentInfo, AiAgentTestResult } from '../lib/contracts';

  let keySaved = $state(false);
  let replacing = $state(false);
  let typedKey = $state('');
  let keyError = $state<string | null>(null);

  let testing = $state(false);
  let testResult = $state<{ ok: boolean; message: string } | null>(null);

  let models = $state<string[]>([]);
  let loadingModels = $state(false);
  let modelsResult = $state<{ ok: boolean; message: string } | null>(null);
  let suggesting = $state(false);
  let modelFilter = $state('');
  let highlighted = $state(-1);
  let modelInput = $state<HTMLInputElement>();
  let loadButton = $state<HTMLButtonElement>();
  let typedSinceLoad = false;
  /** Bumped to make a response still in flight stale. */
  let modelsGeneration = 0;

  const matches = $derived(
    models.filter((id) => id.toLowerCase().includes(modelFilter.toLowerCase()))
  );
  const listOpen = $derived(suggesting && matches.length > 0);

  const showKeyInput = $derived(!keySaved || replacing);
  const selectedPreset = $derived(
    AI_PRESETS.find((p) => p.baseUrl === settingsStore.aiBaseUrl.trim().replace(/\/+$/, ''))?.id ??
      ''
  );

  let agents = $state<AiAgentInfo[]>([]);
  let loadingAgents = $state(false);
  let agentsError = $state<string | null>(null);
  let agentTest = $state<
    | { status: 'ok'; message: string }
    | { status: 'sign-in'; result: AiAgentTestResult }
    | { status: 'error'; message: string }
    | null
  >(null);
  let copied = $state<string | null>(null);

  const agentMode = $derived(settingsStore.aiProvider === 'agent');
  const canTest = $derived(agentMode ? settingsStore.aiAgentChoice !== null : true);

  onMount(async () => {
    if (settingsStore.aiProvider === 'agent') void loadAgents();
    try {
      keySaved = await hasAiApiKey();
    } catch {
      keySaved = false;
    }
  });

  /** Look for installed agents. Only checks that the programs exist and prints their versions. */
  async function loadAgents() {
    loadingAgents = true;
    agentsError = null;
    try {
      agents = await listAiAgents();
      // A saved agent that is no longer installed stays chosen, so settings show it as missing.
      const chosen = settingsStore.aiAgent;
      if (!chosen) {
        const first = agents.find((a) => a.installed);
        if (first) settingsStore.setAiAgent(first.id);
      }
    } catch (e) {
      agentsError = e instanceof Error ? e.message : String(e);
    } finally {
      loadingAgents = false;
    }
  }

  /** A question in flight was sent to the previous choice, so it is stopped. */
  function providerChanged() {
    aiChatStore.cancelAll();
    testResult = null;
    agentTest = null;
    agentTestGeneration++;
    testing = false;
  }

  function chooseProvider(value: AiProvider) {
    if (value === settingsStore.aiProvider) return;
    settingsStore.setAiProvider(value);
    providerChanged();
    if (value === 'agent') void loadAgents();
  }

  function chooseAgent(id: string) {
    if (id === settingsStore.aiAgent) return;
    settingsStore.setAiAgent(id);
    providerChanged();
  }

  function typeAgentCommand(value: string) {
    settingsStore.setAiAgentCommand(value);
    providerChanged();
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied = text;
    } catch {
      copied = null;
    }
  }

  /** Bumped when the choice changes, so a test still running for the old choice is dropped. */
  let agentTestGeneration = 0;

  async function testAgent() {
    const agent = settingsStore.aiAgentChoice;
    if (!agent) return;
    const generation = ++agentTestGeneration;
    testing = true;
    agentTest = null;
    try {
      const result = await testAiAgent(agent);
      if (generation !== agentTestGeneration) return;
      if (result.status === 'signInRequired') {
        agentTest = { status: 'sign-in', result };
      } else {
        const who = [result.agentName, result.agentVersion].filter(Boolean).join(' ');
        agentTest = {
          status: 'ok',
          message: who ? `Connection successful (${who})` : 'Connection successful',
        };
      }
    } catch (e) {
      if (generation !== agentTestGeneration) return;
      agentTest = { status: 'error', message: e instanceof Error ? e.message : String(e) };
    } finally {
      if (generation === agentTestGeneration) testing = false;
    }
  }

  async function saveKey() {
    const key = typedKey.trim();
    if (!key) return;
    keyError = null;
    try {
      await setAiApiKey(key);
      discardModels();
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
      discardModels();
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

  function discardModels() {
    modelsGeneration++;
    models = [];
    loadingModels = false;
    modelsResult = null;
    suggesting = false;
  }

  function setBaseUrl(value: string) {
    if (value === settingsStore.aiBaseUrl) return;
    settingsStore.setAiBaseUrl(value);
    discardModels();
  }

  function choosePreset(id: string) {
    const before = settingsStore.aiBaseUrl;
    settingsStore.applyAiPreset(id);
    if (settingsStore.aiBaseUrl !== before) discardModels();
  }

  async function loadModels() {
    discardModels();
    const generation = modelsGeneration;
    loadingModels = true;
    typedSinceLoad = false;
    try {
      const { models: ids, incomplete } = await listAiModels({
        baseUrl: settingsStore.aiBaseUrl,
        apiKey: typedKey.trim() || undefined,
      });
      if (generation !== modelsGeneration) return;
      models = ids;
      if (ids.length === 0) {
        modelsResult = { ok: false, message: 'The provider returned no models' };
        return;
      }
      const count = ids.length === 1 ? '1 model loaded' : `${ids.length} models loaded`;
      modelsResult = incomplete
        ? {
            ok: false,
            message: `${count}. The list may be incomplete: the provider's paging did not reach a last page.`,
          }
        : { ok: true, message: count };
      offerModels();
    } catch (e) {
      if (generation !== modelsGeneration) return;
      modelsResult = { ok: false, message: e instanceof Error ? e.message : String(e) };
    } finally {
      if (generation === modelsGeneration) loadingModels = false;
    }
  }

  /** Open the suggestions, unless the user has moved on to another control. */
  function offerModels() {
    const active = document.activeElement;
    // A container of the button (the dialog or body) holds focus when no control does.
    const stayed = !active || active === modelInput || active.contains(loadButton ?? null);
    if (!stayed) return;
    modelInput?.focus();
    showModels(typedSinceLoad ? settingsStore.aiModel : '');
  }

  function showModels(filter: string) {
    if (models.length === 0) return;
    modelFilter = filter;
    highlighted = -1;
    suggesting = true;
  }

  function showAllModels() {
    showModels('');
  }

  function typeModel(value: string) {
    typedSinceLoad = true;
    settingsStore.setAiModel(value);
    modelFilter = value;
    highlighted = -1;
    suggesting = true;
  }

  function pickModel(id: string) {
    settingsStore.setAiModel(id);
    suggesting = false;
  }

  async function highlight(index: number) {
    highlighted = Math.max(0, Math.min(index, matches.length - 1));
    await tick();
    document.getElementById(`ai-model-option-${highlighted}`)?.scrollIntoView?.({
      block: 'nearest',
    });
  }

  function handleModelKeyDown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (models.length === 0) return;
      event.preventDefault();
      if (!listOpen) showAllModels();
      else highlight(highlighted + (event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter' && listOpen && highlighted >= 0) {
      event.preventDefault();
      pickModel(matches[highlighted]);
    } else if (event.key === 'Escape' && listOpen) {
      // Close only the suggestions; the settings modal also closes on Escape.
      event.preventDefault();
      event.stopPropagation();
      suggesting = false;
    }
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
    <label class="setting-label" for="ai-provider">Answer with</label>
    <select
      id="ai-provider"
      class="setting-input"
      value={settingsStore.aiProvider}
      onchange={(e) => chooseProvider((e.target as HTMLSelectElement).value as AiProvider)}
    >
      <option value="api">An API provider</option>
      <option value="agent">A local agent</option>
    </select>
  </div>

  {#if agentMode}
    <div class="setting-group" data-testid="ai-agent-settings">
      <span class="setting-label" id="ai-agent-label">Local agent</span>
      <p class="setting-hint">
        The chat's contents go to the agent's service under your own account. DGrid never sees or
        stores the agent's credentials. The agent is given no file or terminal access. At Levels 2
        and 3 it can use DGrid's database lookups (not yet on Windows).
      </p>
      <div class="agent-list" role="radiogroup" aria-labelledby="ai-agent-label">
        {#each agents as agent (agent.id)}
          {#if agent.installed}
            <label class="agent-row" data-testid="ai-agent-found">
              <input
                type="radio"
                name="ai-agent"
                checked={settingsStore.aiAgent === agent.id}
                onchange={() => chooseAgent(agent.id)}
              />
              <span>{agent.name}</span>
              <span class="setting-hint">{agent.version ?? 'version unknown'}</span>
            </label>
          {:else}
            <div class="agent-row missing" data-testid="ai-agent-missing">
              <span>{agent.name}</span>
              <span class="setting-hint">not installed</span>
              <code class="agent-command">{agent.installCommand}</code>
              <button class="action-btn" onclick={() => copy(agent.installCommand)}
                >{copied === agent.installCommand ? 'Copied' : 'Copy'}</button
              >
            </div>
          {/if}
        {/each}
        <label class="agent-row">
          <input
            type="radio"
            name="ai-agent"
            data-testid="ai-agent-custom-radio"
            checked={settingsStore.aiAgent === CUSTOM_AGENT}
            onchange={() => chooseAgent(CUSTOM_AGENT)}
          />
          <span>Custom command</span>
        </label>
      </div>
      {#if settingsStore.aiAgent === CUSTOM_AGENT}
        <input
          id="ai-agent-command"
          class="setting-input"
          type="text"
          aria-label="Agent command"
          value={settingsStore.aiAgentCommand}
          placeholder="program --argument"
          oninput={(e) => typeAgentCommand((e.target as HTMLInputElement).value)}
          spellcheck={false}
        />
        <p class="setting-hint" data-testid="ai-agent-custom-note">
          Started directly, not through a shell. DGrid cannot restrict a custom agent: it may use
          tools of its own.
        </p>
      {/if}
      <div class="setting-input-row">
        <button class="action-btn" onclick={loadAgents} disabled={loadingAgents}>
          {loadingAgents ? 'Looking…' : 'Look again'}
        </button>
      </div>
      {#if agentsError}
        <p class="ai-error" role="alert">{agentsError}</p>
      {/if}
    </div>
  {/if}

  {#if !agentMode}
    <div class="setting-group">
      <label class="setting-label" for="ai-preset">Provider preset</label>
      <select
        id="ai-preset"
        class="setting-input"
        value={selectedPreset}
        onchange={(e) => choosePreset((e.target as HTMLSelectElement).value)}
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
        oninput={(e) => setBaseUrl((e.target as HTMLInputElement).value)}
        spellcheck={false}
      />
      <p class="setting-hint">Must be https, or http for localhost.</p>
    </div>

    <div class="setting-group">
      <label class="setting-label" for="ai-model">Model</label>
      <div class="setting-input-row">
        <div class="model-field">
          <input
            id="ai-model"
            class="setting-input"
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={listOpen}
            aria-controls="ai-model-options"
            aria-activedescendant={listOpen && highlighted >= 0
              ? `ai-model-option-${highlighted}`
              : undefined}
            autocomplete="off"
            bind:this={modelInput}
            value={settingsStore.aiModel}
            oninput={(e) => typeModel((e.target as HTMLInputElement).value)}
            onfocus={showAllModels}
            onclick={() => !listOpen && showAllModels()}
            onblur={() => (suggesting = false)}
            onkeydown={handleModelKeyDown}
            spellcheck={false}
          />
          {#if listOpen}
            <!-- Keeps focus in the input while the list is clicked or scrolled. -->
            <ul
              id="ai-model-options"
              class="model-options"
              role="listbox"
              aria-label="Models"
              onmousedown={(e) => e.preventDefault()}
            >
              {#each matches as id, index (id)}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <li
                  id="ai-model-option-{index}"
                  class="model-option"
                  class:highlighted={index === highlighted}
                  role="option"
                  tabindex="-1"
                  aria-selected={id === settingsStore.aiModel}
                  onclick={() => pickModel(id)}
                >
                  {id}
                </li>
              {/each}
            </ul>
          {/if}
        </div>
        <button
          class="action-btn"
          bind:this={loadButton}
          onclick={loadModels}
          disabled={loadingModels}
        >
          {loadingModels ? 'Loading…' : 'Load models'}
        </button>
      </div>
      {#if modelsResult}
        <p
          class={modelsResult.ok ? 'setting-hint' : 'ai-error'}
          role="status"
          data-testid="ai-models-result"
        >
          {modelsResult.message}
        </p>
      {/if}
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
  {/if}

  <div class="setting-group">
    <label class="setting-label" for="ai-default-level">Default access level</label>
    <select
      id="ai-default-level"
      class="setting-input"
      value={settingsStore.aiDefaultLevel}
      onchange={(e) =>
        settingsStore.setAiDefaultLevel(
          Number((e.target as HTMLSelectElement).value) as AiAccessLevel
        )}
    >
      {#each AI_LEVELS as l (l.level)}
        <option value={l.level}>{l.label}</option>
      {/each}
    </select>
    <p class="setting-hint">
      New chats start here and share {describeShared(settingsStore.aiDefaultLevel)}.
    </p>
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
      When on, the first tagged query in a reply replaces the editor text. Undo restores it. Sets
      how new chats start; each chat can change it.
    </p>
  </div>

  <div class="setting-group">
    <label class="setting-label auto-insert-label">
      <input
        type="checkbox"
        checked={settingsStore.aiAutoRun}
        onchange={(e) => settingsStore.setAiAutoRun((e.target as HTMLInputElement).checked)}
        data-testid="ai-auto-run"
      />
      Run suggested queries automatically
    </label>
    <p class="setting-hint">
      Also inserts them. A query that only reads runs at once; anything else waits for you to
      confirm it. Sets how new chats start; each chat can change it.
    </p>
  </div>

  <div class="setting-group">
    <div class="setting-input-row">
      <button
        class="action-btn"
        onclick={agentMode ? testAgent : testConnection}
        disabled={testing || !canTest}
      >
        {testing ? 'Testing…' : 'Test connection'}
      </button>
    </div>
    {#if agentMode && agentTest}
      {#if agentTest.status === 'sign-in'}
        <div class="sign-in" role="status" data-testid="ai-agent-sign-in">
          <p class="ai-error">
            The agent is not signed in{agentTest.result.message
              ? `: ${agentTest.result.message}`
              : ''}.
          </p>
          {#if agentTest.result.loginCommands.length > 0}
            <p class="setting-hint">Run this in a terminal, then connect again:</p>
            {#each agentTest.result.loginCommands as command (command)}
              <div class="agent-row">
                <code class="agent-command">{command}</code>
                <button class="action-btn" onclick={() => copy(command)}
                  >{copied === command ? 'Copied' : 'Copy'}</button
                >
              </div>
            {/each}
          {:else}
            <p class="setting-hint">Sign in with the agent's own sign-in, then connect again.</p>
          {/if}
          <div class="setting-input-row">
            <button class="action-btn" onclick={testAgent} disabled={testing}>Connect again</button>
          </div>
        </div>
      {:else}
        <p
          class={agentTest.status === 'ok' ? 'ai-success' : 'ai-error'}
          role="status"
          data-testid="ai-test-result"
        >
          {agentTest.message}
        </p>
      {/if}
    {/if}
    {#if !agentMode && testResult}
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

  .model-field {
    position: relative;
    display: flex;
    flex: 1;
    min-width: 0;
  }

  .model-options {
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    z-index: 10;
    max-height: 200px;
    overflow-y: auto;
    margin: 2px 0 0;
    padding: 0;
    list-style: none;
    font-size: var(--font-size-sm);
    font-family: var(--font-mono, monospace);
    color: var(--color-text-primary);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  }

  .model-option {
    padding: var(--space-xs) var(--space-sm);
    cursor: pointer;
    overflow-wrap: anywhere;
  }

  .model-option[aria-selected='true'] {
    font-weight: var(--font-weight-semibold);
  }

  .model-option:hover,
  .model-option.highlighted {
    background-color: var(--color-bg-hover);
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

  .agent-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }

  .agent-row {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
  }

  .agent-row.missing {
    flex-wrap: wrap;
  }

  .agent-command {
    font-family: var(--font-mono, monospace);
    font-size: var(--font-size-xs);
    padding: 2px var(--space-xs);
    background-color: var(--color-bg-secondary);
    border-radius: var(--radius-sm);
    overflow-wrap: anywhere;
  }

  .sign-in {
    display: flex;
    flex-direction: column;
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
