// User-facing settings store — persisted to localStorage

import { AI_LEVELS, CHAT_WIDTH_DEFAULT, type AiAccessLevel } from '../lib/aiChat';

const DEFAULT_QUERY_KEY = 'dgrid-default-query';

// The suffix that follows db.<collection> in new query tabs.
// This is also shown as the input placeholder when the user has not set a custom value.
export const DEFAULT_QUERY_SUFFIX = '.find({}).sort({ _id: -1 })';

function loadDefaultQuery(): string {
  try {
    return localStorage.getItem(DEFAULT_QUERY_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveDefaultQuery(value: string): void {
  try {
    localStorage.setItem(DEFAULT_QUERY_KEY, value);
  } catch {
    // Ignore storage errors
  }
}

const AI_BASE_URL_KEY = 'dgrid-ai-base-url';
const AI_MODEL_KEY = 'dgrid-ai-model';
const AI_AUTO_INSERT_KEY = 'dgrid-ai-auto-insert';
const AI_DEFAULT_LEVEL_KEY = 'dgrid-ai-default-level';
const AI_AUTO_RUN_KEY = 'dgrid-ai-auto-run';
const AI_CHAT_WIDTH_KEY = 'dgrid-ai-chat-width';

export interface AiPreset {
  id: string;
  label: string;
  baseUrl: string;
}

// Presets fill only the base URL; model names change too often to preset.
export const AI_PRESETS: readonly AiPreset[] = [
  { id: 'anthropic', label: 'Anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'ollama', label: 'Local Ollama', baseUrl: 'http://localhost:11434/v1' },
];

function loadString(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function saveString(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors
  }
}

function loadAccessLevel(): AiAccessLevel {
  const stored = loadString(AI_DEFAULT_LEVEL_KEY);
  return AI_LEVELS.find((l) => String(l.level) === stored)?.level ?? 1;
}

function loadChatWidth(): number {
  const stored = Number(loadString(AI_CHAT_WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 ? stored : CHAT_WIDTH_DEFAULT;
}

class SettingsStore {
  /** The chat panel's chosen width, shared by all tabs. A small window shows less. */
  aiChatWidth = $state<number>(loadChatWidth());

  aiBaseUrl = $state<string>(loadString(AI_BASE_URL_KEY));
  aiModel = $state<string>(loadString(AI_MODEL_KEY));
  aiAutoInsert = $state<boolean>(loadString(AI_AUTO_INSERT_KEY) === 'true');
  aiDefaultLevel = $state<AiAccessLevel>(loadAccessLevel());
  // A release without auto-run can turn auto-insert off and leave the auto-run key behind.
  aiAutoRun = $state<boolean>(
    loadString(AI_AUTO_RUN_KEY) === 'true' && loadString(AI_AUTO_INSERT_KEY) === 'true'
  );

  /** Set to ask the header to open the settings modal on a tab; the modal clears it. */
  settingsRequest = $state<'ai' | null>(null);

  requestSettings(tab: 'ai'): void {
    this.settingsRequest = tab;
  }

  get aiConfigured(): boolean {
    return this.aiBaseUrl.trim() !== '' && this.aiModel.trim() !== '';
  }

  setAiAutoInsert(value: boolean): void {
    this.aiAutoInsert = value;
    saveString(AI_AUTO_INSERT_KEY, String(value));
    if (!value) this.setAiAutoRun(false);
  }

  setAiAutoRun(value: boolean): void {
    this.aiAutoRun = value;
    saveString(AI_AUTO_RUN_KEY, String(value));
    if (value) this.setAiAutoInsert(true);
  }

  setAiChatWidth(value: number): void {
    this.aiChatWidth = value;
    saveString(AI_CHAT_WIDTH_KEY, String(value));
  }

  setAiDefaultLevel(value: AiAccessLevel): void {
    this.aiDefaultLevel = value;
    saveString(AI_DEFAULT_LEVEL_KEY, String(value));
  }

  setAiBaseUrl(value: string): void {
    this.aiBaseUrl = value;
    saveString(AI_BASE_URL_KEY, value);
  }

  setAiModel(value: string): void {
    this.aiModel = value;
    saveString(AI_MODEL_KEY, value);
  }

  /** Fill the base URL from a preset; model and key are left as they are. */
  applyAiPreset(id: string): void {
    const preset = AI_PRESETS.find((p) => p.id === id);
    if (preset) this.setAiBaseUrl(preset.baseUrl);
  }

  // Raw value from storage — may be empty string when unset.
  defaultQuery = $state<string>(loadDefaultQuery());

  // Effective value used when opening a new tab. Falls back to the built-in
  // default when the user has left the field blank.
  get effectiveDefaultQuery(): string {
    return this.defaultQuery.trim() || DEFAULT_QUERY_SUFFIX;
  }

  setDefaultQuery(value: string): void {
    this.defaultQuery = value;
    saveDefaultQuery(value);
  }

  resetDefaultQuery(): void {
    this.setDefaultQuery('');
  }
}

// Persist the load-time rule, so a leftover key cannot turn auto-run back on later.
if (loadString(AI_AUTO_INSERT_KEY) !== 'true' && loadString(AI_AUTO_RUN_KEY) === 'true') {
  saveString(AI_AUTO_RUN_KEY, 'false');
}

// Singleton instance

export const settingsStore = new SettingsStore();
