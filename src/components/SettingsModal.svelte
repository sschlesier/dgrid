<script lang="ts">
  import { keybindingsStore, SHORTCUT_DEFINITIONS } from '../stores/keybindings.svelte';
  import type { ShortcutBinding } from '../stores/keybindings.svelte';
  import { settingsStore, DEFAULT_QUERY_SUFFIX } from '../stores/settings.svelte';
  import { isMac, resolveKey } from '../utils/keyboard';
  import AiSettings from './AiSettings.svelte';

  interface Props {
    onclose: () => void;
  }

  let { onclose }: Props = $props();

  // Active tab
  let activeTab = $state<'general' | 'shortcuts' | 'ai'>(
    settingsStore.settingsRequest ?? 'general'
  );
  settingsStore.settingsRequest = null;

  // Shortcuts tab — editing state
  let editingId = $state<string | null>(null);
  let conflictId = $state<string | null>(null);
  let pendingBinding = $state<ShortcutBinding | null>(null);

  // Category ordering
  const categoryOrder = ['General', 'Tabs', 'Query', 'File', 'Results'];

  // Group definitions by category
  const groupedDefinitions = $derived.by(() => {
    const groups: Record<string, typeof SHORTCUT_DEFINITIONS> = {};
    for (const def of SHORTCUT_DEFINITIONS) {
      if (!groups[def.category]) groups[def.category] = [];
      groups[def.category].push(def);
    }
    // Return in defined order
    return categoryOrder
      .filter((cat) => groups[cat] || staticRows[cat])
      .map((cat) => ({ category: cat, shortcuts: groups[cat] ?? [] }));
  });

  // Check if any shortcut is customized (for Reset All button visibility)
  const hasAnyCustomization = $derived(
    SHORTCUT_DEFINITIONS.some((d) => keybindingsStore.isCustomized(d.id))
  );

  const staticRows: Record<string, Array<{ description: string; keys: string[] }>> = {
    General: [{ description: 'Close dialogs', keys: ['Esc'] }],
    Results: [
      { description: 'Next tree search match', keys: ['Enter'] },
      { description: 'Previous tree search match', keys: ['Shift', 'Enter'] },
      { description: 'Clear tree search', keys: ['Esc'] },
      { description: 'Fold all JSON', keys: ['Ctrl', 'Shift', '['] },
      { description: 'Unfold all JSON', keys: ['Ctrl', 'Shift', ']'] },
    ],
  };

  // General tab — default query setting
  const isDefaultQueryCustomized = $derived(settingsStore.defaultQuery.trim() !== '');

  function handleKeyDown(event: KeyboardEvent) {
    if (editingId && activeTab === 'shortcuts') {
      event.preventDefault();
      event.stopPropagation();

      // Escape cancels editing
      if (event.key === 'Escape') {
        cancelEditing();
        return;
      }

      // Ignore lone modifier keys
      if (['Meta', 'Control', 'Shift', 'Alt'].includes(event.key)) {
        return;
      }

      const binding: ShortcutBinding = {
        key: resolveKey(event),
        ...(event.metaKey || event.ctrlKey ? { meta: true } : {}),
        ...(event.shiftKey && (event.metaKey || event.ctrlKey) ? { shift: true } : {}),
        ...(event.altKey ? { alt: true } : {}),
      };

      // Check for conflict
      const conflict = keybindingsStore.findConflict(editingId, binding);
      if (conflict) {
        conflictId = conflict;
        pendingBinding = binding;
        return;
      }

      applyBinding(editingId, binding);
      return;
    }

    // Normal modal: Escape closes
    if (event.key === 'Escape') {
      onclose();
    }
  }

  function startEditing(id: string) {
    editingId = id;
    conflictId = null;
    pendingBinding = null;
  }

  function cancelEditing() {
    editingId = null;
    conflictId = null;
    pendingBinding = null;
  }

  function applyBinding(id: string, binding: ShortcutBinding) {
    keybindingsStore.setBinding(id, binding);
    editingId = null;
    conflictId = null;
    pendingBinding = null;
  }

  function assignAnyway() {
    if (!editingId || !pendingBinding || !conflictId) return;
    // Remove the conflicting binding first
    keybindingsStore.resetBinding(conflictId);
    applyBinding(editingId, pendingBinding);
  }

  function resetShortcut(id: string) {
    keybindingsStore.resetBinding(id);
    if (editingId === id) cancelEditing();
  }

  function resetAll() {
    keybindingsStore.resetAll();
    cancelEditing();
  }

  function getConflictDescription(): string {
    if (!conflictId) return '';
    const def = SHORTCUT_DEFINITIONS.find((d) => d.id === conflictId);
    return def?.description ?? conflictId;
  }

  // Split a formatted shortcut string into individual key parts for <kbd> rendering
  function splitFormattedKeys(formatted: string): string[] {
    const mac = isMac();
    if (mac) {
      // On Mac, symbols are joined without separator — split into individual characters/groups
      const parts: string[] = [];
      let i = 0;
      while (i < formatted.length) {
        const ch = formatted[i];
        // Modifier symbols are single characters
        if (['⌘', '⇧', '⌥', '⌃'].includes(ch)) {
          parts.push(ch);
          i++;
        } else {
          // The rest is the key name (could be multi-char like 'Esc' or '↵')
          parts.push(formatted.slice(i));
          break;
        }
      }
      return parts;
    } else {
      // On Windows/Linux, keys are separated by '+'
      return formatted.split('+');
    }
  }
</script>

<svelte:window onkeydown={handleKeyDown} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-overlay" onclick={onclose} onkeydown={() => {}}>
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    onclick={(e) => e.stopPropagation()}
    onkeydown={() => {}}
  >
    <div class="modal-header">
      <h2>Settings</h2>
      <button class="close-btn" onclick={onclose} title="Close">
        <svg width="20" height="20" viewBox="0 0 20 20" fill="currentColor">
          <path
            d="M6 6L14 14M14 6L6 14"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            fill="none"
          />
        </svg>
      </button>
    </div>

    <div class="modal-tabs">
      <button
        class="tab-btn"
        class:active={activeTab === 'general'}
        onclick={() => {
          activeTab = 'general';
          cancelEditing();
        }}
      >
        General
      </button>
      <button
        class="tab-btn"
        class:active={activeTab === 'shortcuts'}
        onclick={() => {
          activeTab = 'shortcuts';
          cancelEditing();
        }}
      >
        Keyboard Shortcuts
      </button>
      <button
        class="tab-btn"
        class:active={activeTab === 'ai'}
        onclick={() => {
          activeTab = 'ai';
          cancelEditing();
        }}
      >
        AI
      </button>
    </div>

    {#if activeTab === 'general'}
      <div class="modal-content">
        <div class="setting-group">
          <label class="setting-label" for="default-query-input">Default query suffix</label>
          <p class="setting-description">
            Pre-fills new query tabs after <code>db.&lt;collection&gt;</code>. Leave blank to use
            the default.
          </p>
          <div class="setting-input-row">
            <input
              id="default-query-input"
              class="setting-input"
              type="text"
              value={settingsStore.defaultQuery}
              placeholder={DEFAULT_QUERY_SUFFIX}
              oninput={(e) => settingsStore.setDefaultQuery((e.target as HTMLInputElement).value)}
              spellcheck={false}
            />
            {#if isDefaultQueryCustomized}
              <button
                class="reset-btn-inline"
                onclick={() => settingsStore.resetDefaultQuery()}
                title="Reset to default"
              >
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                  <path
                    d="M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .656-.834ZM8 2.5a5.487 5.487 0 0 0-4.131 1.869l1.204 1.204A.25.25 0 0 1 4.896 6H1.25A.25.25 0 0 1 1 5.75V2.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-1.49.178A5.5 5.5 0 0 0 8 2.5Z"
                  />
                </svg>
              </button>
            {/if}
          </div>
          <p class="setting-hint">
            Example: <code>.find({'{}'}).sort({'{ _id: -1 }'})</code> or
            <code>.aggregate([{'{ $match: {} }'}])</code>. Not validated — fix mistakes in the
            editor.
          </p>
        </div>
      </div>

      <div class="modal-footer">
        <p class="hint">Press <kbd>Escape</kbd> to close</p>
      </div>
    {:else if activeTab === 'ai'}
      <AiSettings />

      <div class="modal-footer">
        <p class="hint">Press <kbd>Escape</kbd> to close</p>
      </div>
    {:else}
      <div class="modal-content">
        {#each groupedDefinitions as group}
          <div class="shortcut-group">
            <h3>{group.category}</h3>
            <div class="shortcut-list">
              {#each group.shortcuts as def}
                {@const isEditing = editingId === def.id}
                {@const isConflict = editingId === def.id && conflictId !== null}
                {@const isCustom = keybindingsStore.isCustomized(def.id)}
                {@const formatted = keybindingsStore.getFormatted(def.id)}
                {@const parts = splitFormattedKeys(formatted)}
                <div class="shortcut-row" class:editing={isEditing} class:conflict={isConflict}>
                  <span class="shortcut-description">{def.description}</span>
                  <span class="shortcut-actions">
                    {#if isEditing}
                      {#if conflictId && pendingBinding}
                        <span class="conflict-info">
                          <span class="conflict-text">
                            Conflicts with "{getConflictDescription()}"
                          </span>
                          <button class="conflict-btn assign-btn" onclick={assignAnyway}>
                            Assign
                          </button>
                          <button class="conflict-btn" onclick={cancelEditing}> Cancel </button>
                        </span>
                      {:else}
                        <span class="capture-zone" data-testid="capture-zone">
                          Press shortcut...
                        </span>
                        <button class="cancel-edit-btn" onclick={cancelEditing} title="Cancel">
                          <svg width="14" height="14" viewBox="0 0 20 20" fill="currentColor">
                            <path
                              d="M6 6L14 14M14 6L6 14"
                              stroke="currentColor"
                              stroke-width="1.5"
                              stroke-linecap="round"
                              fill="none"
                            />
                          </svg>
                        </button>
                      {/if}
                    {:else}
                      <!-- svelte-ignore a11y_click_events_have_key_events -->
                      <!-- svelte-ignore a11y_no_static_element_interactions -->
                      <span
                        class="shortcut-keys clickable"
                        class:customized={isCustom}
                        onclick={() => startEditing(def.id)}
                        data-testid="shortcut-keys-{def.id}"
                        title="Click to edit"
                      >
                        {#each parts as keyPart, i}
                          <kbd>{keyPart}</kbd>
                          {#if i < parts.length - 1}
                            <span class="key-separator">+</span>
                          {/if}
                        {/each}
                      </span>
                      {#if isCustom}
                        <button
                          class="reset-btn"
                          onclick={() => resetShortcut(def.id)}
                          title="Reset to default"
                          data-testid="reset-{def.id}"
                        >
                          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                            <path
                              d="M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .656-.834ZM8 2.5a5.487 5.487 0 0 0-4.131 1.869l1.204 1.204A.25.25 0 0 1 4.896 6H1.25A.25.25 0 0 1 1 5.75V2.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-1.49.178A5.5 5.5 0 0 0 8 2.5Z"
                            />
                          </svg>
                        </button>
                      {/if}
                    {/if}
                  </span>
                </div>
              {/each}

              {#if staticRows[group.category]}
                {#each staticRows[group.category] as row}
                  <div class="shortcut-row static">
                    <span class="shortcut-description">{row.description}</span>
                    <span class="shortcut-actions">
                      <span class="shortcut-keys static">
                        {#each row.keys as keyPart, i}
                          <kbd>{keyPart}</kbd>
                          {#if i < row.keys.length - 1}
                            <span class="key-separator">+</span>
                          {/if}
                        {/each}
                      </span>
                    </span>
                  </div>
                {/each}
              {/if}
            </div>
          </div>
        {/each}
      </div>

      <div class="modal-footer">
        {#if hasAnyCustomization}
          <button class="reset-all-btn" onclick={resetAll} data-testid="reset-all-btn">
            Reset All Defaults
          </button>
        {/if}
        <p class="hint">Click a shortcut to edit &middot; Press <kbd>Escape</kbd> to close</p>
      </div>
    {/if}
  </div>
</div>

<style>
  .modal-overlay {
    position: fixed;
    inset: 0;
    background-color: var(--color-bg-overlay);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: var(--z-modal-backdrop);
    animation: fadeIn 0.15s ease-out;
  }

  @keyframes fadeIn {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }

  .modal {
    background-color: var(--color-bg-primary);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-lg);
    width: 100%;
    max-width: 520px;
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    animation: slideUp 0.2s ease-out;
    z-index: var(--z-modal);
  }

  @keyframes slideUp {
    from {
      opacity: 0;
      transform: translateY(20px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-md) var(--space-lg);
    border-bottom: 1px solid var(--color-border-light);
  }

  .modal-header h2 {
    font-size: var(--font-size-lg);
    font-weight: var(--font-weight-semibold);
  }

  .close-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    color: var(--color-text-secondary);
    border-radius: var(--radius-md);
    transition: all var(--transition-fast);
  }

  .close-btn:hover {
    background-color: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  /* Tab bar */
  .modal-tabs {
    display: flex;
    border-bottom: 1px solid var(--color-border-light);
    padding: 0 var(--space-lg);
    gap: var(--space-xs);
  }

  .tab-btn {
    padding: var(--space-sm) var(--space-xs);
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-medium);
    color: var(--color-text-secondary);
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    cursor: pointer;
    transition:
      color var(--transition-fast),
      border-color var(--transition-fast);
  }

  .tab-btn:hover {
    color: var(--color-text-primary);
  }

  .tab-btn.active {
    color: var(--color-primary);
    border-bottom-color: var(--color-primary);
  }

  /* General tab */
  .modal-content {
    padding: var(--space-lg);
    overflow-y: auto;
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

  .setting-description {
    font-size: var(--font-size-sm);
    color: var(--color-text-secondary);
    margin: 0;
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

  .setting-input::placeholder {
    color: var(--color-text-muted);
  }

  .setting-hint {
    font-size: var(--font-size-xs);
    color: var(--color-text-muted);
    margin: 0;
  }

  .setting-hint code {
    font-family: var(--font-mono, monospace);
    font-size: var(--font-size-xs);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-light);
    border-radius: var(--radius-sm);
    padding: 1px 4px;
  }

  .setting-description code {
    font-family: var(--font-mono, monospace);
    font-size: var(--font-size-xs);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-light);
    border-radius: var(--radius-sm);
    padding: 1px 4px;
  }

  .reset-btn-inline {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    color: var(--color-text-muted);
    border: 1px solid var(--color-border-light);
    border-radius: var(--radius-sm);
    background-color: var(--color-bg-secondary);
    transition: all var(--transition-fast);
  }

  .reset-btn-inline:hover {
    background-color: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  /* Shortcuts tab */
  .shortcut-group {
    margin-bottom: var(--space-lg);
  }

  .shortcut-group:last-child {
    margin-bottom: 0;
  }

  .shortcut-group h3 {
    font-size: var(--font-size-sm);
    font-weight: var(--font-weight-semibold);
    color: var(--color-text-muted);
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin-bottom: var(--space-sm);
  }

  .shortcut-list {
    display: flex;
    flex-direction: column;
    gap: var(--space-xs);
  }

  .shortcut-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-xs) var(--space-xs);
    border-radius: var(--radius-sm);
    min-height: 36px;
  }

  .shortcut-row.editing {
    background-color: var(--color-bg-secondary);
  }

  .shortcut-row.conflict {
    background-color: var(--color-warning-light);
  }

  .shortcut-row.static {
    opacity: 0.6;
  }

  .shortcut-description {
    font-size: var(--font-size-sm);
    color: var(--color-text-primary);
  }

  .shortcut-actions {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
  }

  .shortcut-keys {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .shortcut-keys.clickable {
    cursor: pointer;
    padding: 2px 4px;
    border-radius: var(--radius-sm);
    transition: background-color var(--transition-fast);
  }

  .shortcut-keys.clickable:hover {
    background-color: var(--color-bg-hover);
  }

  .shortcut-keys.customized kbd {
    background-color: var(--color-primary-light);
    border-color: var(--color-primary);
  }

  kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    padding: 2px 6px;
    font-family: var(--font-mono);
    font-size: var(--font-size-xs);
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    box-shadow: 0 1px 0 var(--color-border-medium);
    color: var(--color-text-primary);
  }

  .key-separator {
    font-size: var(--font-size-xs);
    color: var(--color-text-muted);
  }

  .capture-zone {
    font-size: var(--font-size-sm);
    color: var(--color-primary);
    font-style: italic;
    animation: pulse 1.5s ease-in-out infinite;
  }

  @keyframes pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.5;
    }
  }

  .cancel-edit-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    color: var(--color-text-muted);
    border-radius: var(--radius-sm);
    transition: all var(--transition-fast);
  }

  .cancel-edit-btn:hover {
    background-color: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  .conflict-info {
    display: flex;
    align-items: center;
    gap: var(--space-xs);
    font-size: var(--font-size-xs);
  }

  .conflict-text {
    color: var(--color-warning-text, var(--color-text-secondary));
  }

  .conflict-btn {
    padding: 2px var(--space-sm);
    font-size: var(--font-size-xs);
    border-radius: var(--radius-sm);
    border: 1px solid var(--color-border-medium);
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background-color var(--transition-fast);
  }

  .conflict-btn:hover {
    background-color: var(--color-bg-hover);
  }

  .conflict-btn.assign-btn {
    background-color: var(--color-primary);
    color: var(--color-primary-text);
    border-color: var(--color-primary);
  }

  .conflict-btn.assign-btn:hover {
    background-color: var(--color-primary-hover);
  }

  .reset-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    color: var(--color-text-muted);
    border-radius: var(--radius-sm);
    transition: all var(--transition-fast);
    opacity: 0;
  }

  .shortcut-row:hover .reset-btn {
    opacity: 1;
  }

  .reset-btn:hover {
    background-color: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  .modal-footer {
    padding: var(--space-sm) var(--space-lg);
    border-top: 1px solid var(--color-border-light);
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--space-xs);
  }

  .reset-all-btn {
    padding: var(--space-xs) var(--space-md);
    font-size: var(--font-size-xs);
    color: var(--color-text-secondary);
    background: none;
    border: 1px solid var(--color-border-medium);
    border-radius: var(--radius-sm);
    cursor: pointer;
    transition: all var(--transition-fast);
  }

  .reset-all-btn:hover {
    background-color: var(--color-bg-hover);
    color: var(--color-text-primary);
  }

  .hint {
    font-size: var(--font-size-xs);
    color: var(--color-text-muted);
  }

  .hint kbd {
    margin: 0 2px;
  }
</style>
