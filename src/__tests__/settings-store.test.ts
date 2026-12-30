import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock localStorage before importing the store (same pattern as keybindings-store.test.ts)
const mockStorage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => mockStorage.get(key) ?? null,
  setItem: (key: string, value: string) => mockStorage.set(key, value),
  removeItem: (key: string) => mockStorage.delete(key),
});

// Must import after mocks are in place
const { settingsStore, DEFAULT_QUERY_SUFFIX } = await import('../stores/settings.svelte');

describe('SettingsStore', () => {
  beforeEach(() => {
    mockStorage.clear();
    settingsStore.resetDefaultQuery();
  });

  describe('effectiveDefaultQuery', () => {
    it('returns DEFAULT_QUERY_SUFFIX when no custom value is set', () => {
      expect(settingsStore.effectiveDefaultQuery).toBe(DEFAULT_QUERY_SUFFIX);
    });

    it('returns DEFAULT_QUERY_SUFFIX when value is empty string', () => {
      settingsStore.setDefaultQuery('');
      expect(settingsStore.effectiveDefaultQuery).toBe(DEFAULT_QUERY_SUFFIX);
    });

    it('returns DEFAULT_QUERY_SUFFIX when value is whitespace only', () => {
      settingsStore.setDefaultQuery('   ');
      expect(settingsStore.effectiveDefaultQuery).toBe(DEFAULT_QUERY_SUFFIX);
    });

    it('returns custom value when set', () => {
      settingsStore.setDefaultQuery('.find({})');
      expect(settingsStore.effectiveDefaultQuery).toBe('.find({})');
    });
  });

  describe('setDefaultQuery', () => {
    it('updates defaultQuery', () => {
      settingsStore.setDefaultQuery('.find({}).limit(10)');
      expect(settingsStore.defaultQuery).toBe('.find({}).limit(10)');
    });

    it('persists value to localStorage', () => {
      settingsStore.setDefaultQuery('.aggregate([])');
      expect(mockStorage.get('dgrid-default-query')).toBe('.aggregate([])');
    });

    it('overwrites a previously saved value', () => {
      settingsStore.setDefaultQuery('.find({})');
      settingsStore.setDefaultQuery('.find({}).sort({ _id: 1 })');
      expect(mockStorage.get('dgrid-default-query')).toBe('.find({}).sort({ _id: 1 })');
      expect(settingsStore.defaultQuery).toBe('.find({}).sort({ _id: 1 })');
    });
  });

  describe('resetDefaultQuery', () => {
    it('clears defaultQuery to empty string', () => {
      settingsStore.setDefaultQuery('.find({})');
      settingsStore.resetDefaultQuery();
      expect(settingsStore.defaultQuery).toBe('');
    });

    it('clears localStorage entry', () => {
      settingsStore.setDefaultQuery('.find({})');
      settingsStore.resetDefaultQuery();
      expect(mockStorage.get('dgrid-default-query')).toBe('');
    });

    it('falls back to DEFAULT_QUERY_SUFFIX after reset', () => {
      settingsStore.setDefaultQuery('.find({})');
      settingsStore.resetDefaultQuery();
      expect(settingsStore.effectiveDefaultQuery).toBe(DEFAULT_QUERY_SUFFIX);
    });
  });

  describe('AI provider settings', () => {
    beforeEach(() => {
      settingsStore.setAiBaseUrl('');
      settingsStore.setAiModel('');
    });

    it.each([
      ['anthropic', 'https://api.anthropic.com/v1'],
      ['openai', 'https://api.openai.com/v1'],
      ['ollama', 'http://localhost:11434/v1'],
    ])('preset %s fills the base URL', (id, url) => {
      settingsStore.applyAiPreset(id);
      expect(settingsStore.aiBaseUrl).toBe(url);
    });

    it('a preset leaves the model as the user has it', () => {
      settingsStore.setAiModel('my-model');
      settingsStore.applyAiPreset('openai');
      expect(settingsStore.aiModel).toBe('my-model');
    });

    it('an unknown preset changes nothing', () => {
      settingsStore.setAiBaseUrl('https://example.com/v1');
      settingsStore.applyAiPreset('nope');
      expect(settingsStore.aiBaseUrl).toBe('https://example.com/v1');
    });

    it('persists base URL and model under new localStorage keys', () => {
      settingsStore.setAiBaseUrl('https://example.com/v1');
      settingsStore.setAiModel('my-model');
      expect(mockStorage.get('dgrid-ai-base-url')).toBe('https://example.com/v1');
      expect(mockStorage.get('dgrid-ai-model')).toBe('my-model');
    });

    it('leaves the default query key alone', () => {
      settingsStore.setDefaultQuery('.find({})');
      settingsStore.setAiBaseUrl('https://example.com/v1');
      expect(mockStorage.get('dgrid-default-query')).toBe('.find({})');
    });
  });

  describe('local agent', () => {
    beforeEach(() => {
      settingsStore.setAiProvider('api');
      settingsStore.setAiAgent('');
      settingsStore.setAiAgentCommand('');
      mockStorage.clear();
    });

    it.each([
      ['nothing is saved', {}, 'agent'],
      ['an API setup is saved', { 'dgrid-ai-base-url': 'https://example.com/v1' }, 'api'],
      ['only a model is saved', { 'dgrid-ai-model': 'm' }, 'api'],
      ['API is chosen', { 'dgrid-ai-provider': 'api' }, 'api'],
      ['the agent is chosen', { 'dgrid-ai-provider': 'agent', 'dgrid-ai-model': 'm' }, 'agent'],
    ])('starts on the right provider when %s', async (_case, saved, provider) => {
      for (const [key, value] of Object.entries(saved)) mockStorage.set(key, value as string);
      vi.resetModules();
      const fresh = await import('../stores/settings.svelte');

      expect(fresh.settingsStore.aiProvider).toBe(provider);
    });

    it('saves the provider and the chosen agent under new keys, and nothing else', () => {
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');

      expect([...mockStorage.entries()].sort()).toEqual([
        ['dgrid-ai-agent', 'claude'],
        ['dgrid-ai-provider', 'agent'],
      ]);
    });

    it('saves a custom command as typed', () => {
      settingsStore.setAiAgent('custom');
      settingsStore.setAiAgentCommand('my-agent --acp');

      expect(mockStorage.get('dgrid-ai-agent-command')).toBe('my-agent --acp');
      expect(settingsStore.aiAgentChoice).toEqual({ kind: 'custom', command: 'my-agent --acp' });
    });

    it('is configured with an agent chosen, whatever the API fields hold', () => {
      settingsStore.setAiProvider('agent');
      expect(settingsStore.aiConfigured).toBe(false);

      settingsStore.setAiAgent('claude');
      expect(settingsStore.aiConfigured).toBe(true);
      expect(settingsStore.aiAgentChoice).toEqual({ kind: 'known', id: 'claude' });
    });

    it('is not configured with a blank custom command', () => {
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('custom');
      settingsStore.setAiAgentCommand('   ');

      expect(settingsStore.aiConfigured).toBe(false);
    });

    it('the API provider needs its URL and model again after switching back', () => {
      settingsStore.setAiAgent('claude');
      settingsStore.setAiProvider('agent');
      settingsStore.setAiProvider('api');

      expect(settingsStore.aiConfigured).toBe(false);
    });
  });
});
