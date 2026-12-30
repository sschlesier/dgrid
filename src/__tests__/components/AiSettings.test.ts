import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';

const mockInvoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  Channel: class {},
}));

const mockStorage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => mockStorage.get(key) ?? null,
  setItem: (key: string, value: string) => mockStorage.set(key, value),
  removeItem: (key: string) => mockStorage.delete(key),
});

const { default: AiSettings } = await import('../../components/AiSettings.svelte');
const { default: SettingsModal } = await import('../../components/SettingsModal.svelte');
const { settingsStore } = await import('../../stores/settings.svelte');

/** Simulates the backend: whether a key is saved, and what ai_chat does. */
function backend(options: {
  keySaved: boolean;
  chat?: () => Promise<string>;
  models?: () => Promise<string[]>;
  incomplete?: boolean;
}) {
  let keySaved = options.keySaved;
  mockInvoke.mockImplementation(async (command: string) => {
    switch (command) {
      case 'has_ai_api_key':
        return keySaved;
      case 'set_ai_api_key':
        keySaved = true;
        return undefined;
      case 'clear_ai_api_key':
        keySaved = false;
        return undefined;
      case 'ai_chat':
        return options.chat ? options.chat() : 'ok';
      case 'list_ai_models':
        return {
          models: options.models ? await options.models() : MODELS,
          incomplete: options.incomplete ?? false,
        };
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
}

const MODELS = ['claude-big', 'claude-small', 'gpt-test'];

function modelCalls() {
  return mockInvoke.mock.calls.filter(([command]) => command === 'list_ai_models');
}

function offered() {
  return screen
    .queryAllByRole('option')
    .filter((o) => o.closest('[role="listbox"]'))
    .map((o) => o.textContent?.trim());
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const loadButton = () => screen.getByRole('button', { name: 'Load models' });
const modelField = () => screen.getByLabelText('Model');

function chatCalls() {
  return mockInvoke.mock.calls.filter(([command]) => command === 'ai_chat');
}

describe('AiSettings', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockStorage.clear();
    settingsStore.setAiProvider('api');
    settingsStore.setAiBaseUrl('');
    settingsStore.setAiModel('');
    mockStorage.clear();
  });

  it('shows that a key is saved without showing the key', async () => {
    backend({ keySaved: true });
    render(AiSettings);

    expect(await screen.findByTestId('ai-key-status')).toHaveTextContent('API key saved');
    expect(screen.queryByLabelText('API key')).not.toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it('shows the key input when no key is saved', async () => {
    backend({ keySaved: false });
    render(AiSettings);

    expect(await screen.findByLabelText('API key')).toHaveAttribute('type', 'password');
  });

  it('saves a typed key through the backend only, never localStorage', async () => {
    backend({ keySaved: false });
    render(AiSettings);

    await fireEvent.input(await screen.findByLabelText('API key'), {
      target: { value: 'sk-secret' },
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('set_ai_api_key', { apiKey: 'sk-secret' })
    );
    expect(await screen.findByTestId('ai-key-status')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('sk-secret')).not.toBeInTheDocument();
    expect([...mockStorage.values()].join('\n')).not.toContain('sk-secret');
  });

  it('replace shows an empty key input and saves the new key', async () => {
    backend({ keySaved: true });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    const input = screen.getByLabelText('API key');
    expect(input).toHaveValue('');
    await fireEvent.input(input, { target: { value: 'sk-new' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith('set_ai_api_key', { apiKey: 'sk-new' })
    );
    expect(await screen.findByTestId('ai-key-status')).toBeInTheDocument();
  });

  it('clear removes the saved key', async () => {
    backend({ keySaved: true });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));

    await waitFor(() => expect(mockInvoke).toHaveBeenCalledWith('clear_ai_api_key'));
    expect(await screen.findByLabelText('API key')).toBeInTheDocument();
  });

  it('keeps the key marked saved and shows an error when clearing fails', async () => {
    backend({ keySaved: true });
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === 'has_ai_api_key') return true;
      if (command === 'clear_ai_api_key') throw 'Failed to remove the API key';
      throw new Error(`unexpected command ${command}`);
    });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Clear' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to remove the API key');
    expect(screen.getByTestId('ai-key-status')).toBeInTheDocument();
  });

  it('cancelling a replace restores the saved state', async () => {
    backend({ keySaved: true });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    await fireEvent.input(screen.getByLabelText('API key'), { target: { value: 'sk-draft' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.getByTestId('ai-key-status')).toBeInTheDocument();
    expect(mockInvoke).not.toHaveBeenCalledWith('set_ai_api_key', expect.anything());
  });

  it('disables Save key until a key is typed', async () => {
    backend({ keySaved: false });
    render(AiSettings);

    const save = await screen.findByRole('button', { name: 'Save key' });
    expect(save).toBeDisabled();
    await fireEvent.input(screen.getByLabelText('API key'), { target: { value: 'sk-1' } });
    expect(save).toBeEnabled();
  });

  it('choosing a preset fills the base URL and keeps model and key', async () => {
    backend({ keySaved: true });
    settingsStore.setAiModel('my-model');
    render(AiSettings);
    await screen.findByTestId('ai-key-status');

    await fireEvent.change(screen.getByLabelText('Provider preset'), {
      target: { value: 'ollama' },
    });

    expect(screen.getByLabelText('Base URL')).toHaveValue('http://localhost:11434/v1');
    expect(screen.getByLabelText('Model')).toHaveValue('my-model');
    expect(screen.getByTestId('ai-key-status')).toBeInTheDocument();
  });

  it('still shows the preset when the base URL has a trailing slash', async () => {
    backend({ keySaved: false });
    settingsStore.setAiBaseUrl('https://api.openai.com/v1/');
    render(AiSettings);

    expect(screen.getByLabelText('Provider preset')).toHaveValue('openai');
  });

  it('keeps fields editable after choosing a preset', async () => {
    backend({ keySaved: false });
    render(AiSettings);

    await fireEvent.change(screen.getByLabelText('Provider preset'), {
      target: { value: 'openai' },
    });
    await fireEvent.input(screen.getByLabelText('Base URL'), {
      target: { value: 'https://proxy.example.com/v1' },
    });

    expect(screen.getByLabelText('Base URL')).toHaveValue('https://proxy.example.com/v1');
    expect(mockStorage.get('dgrid-ai-base-url')).toBe('https://proxy.example.com/v1');
  });

  it('Test connection sends one request with the form values and shows success', async () => {
    backend({ keySaved: true });
    settingsStore.setAiBaseUrl('https://api.openai.com/v1');
    settingsStore.setAiModel('gpt-test');
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));

    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent('Connection successful');
    expect(chatCalls()).toHaveLength(1);
    const request = chatCalls()[0][1].request;
    expect(request.baseUrl).toBe('https://api.openai.com/v1');
    expect(request.model).toBe('gpt-test');
    expect(request.apiKey).toBeUndefined();
    expect(request.messages).toHaveLength(1);
  });

  it('Test connection uses a typed key over the saved one', async () => {
    backend({ keySaved: true });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Replace' }));
    await fireEvent.input(screen.getByLabelText('API key'), { target: { value: 'sk-typed' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

    await screen.findByTestId('ai-test-result');
    expect(chatCalls()[0][1].request.apiKey).toBe('sk-typed');
  });

  it('Test connection shows the readable error on failure', async () => {
    backend({
      keySaved: true,
      chat: () => Promise.reject('AI provider returned HTTP 401: Incorrect API key provided'),
    });
    render(AiSettings);

    await fireEvent.click(await screen.findByRole('button', { name: 'Test connection' }));

    expect(await screen.findByTestId('ai-test-result')).toHaveTextContent(
      'AI provider returned HTTP 401: Incorrect API key provided'
    );
  });

  it('opening and saving settings make no provider call', async () => {
    backend({ keySaved: false });
    render(AiSettings);

    await fireEvent.input(await screen.findByLabelText('Base URL'), {
      target: { value: 'https://api.openai.com/v1' },
    });
    await fireEvent.input(screen.getByLabelText('Model'), { target: { value: 'gpt-test' } });
    await fireEvent.input(screen.getByLabelText('API key'), { target: { value: 'sk-1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await screen.findByTestId('ai-key-status');

    expect(chatCalls()).toHaveLength(0);
  });

  it('is reachable from the Settings modal AI tab', async () => {
    backend({ keySaved: false });
    render(SettingsModal, { props: { onclose: vi.fn() } });

    await fireEvent.click(screen.getByRole('button', { name: 'AI' }));

    expect(await screen.findByTestId('ai-settings')).toBeInTheDocument();
    expect(chatCalls()).toHaveLength(0);
  });

  describe('Load models', () => {
    async function loaded(options: Partial<Parameters<typeof backend>[0]> = {}) {
      backend({ keySaved: true, ...options });
      const view = render(AiSettings);
      await screen.findByTestId('ai-key-status');
      await fireEvent.click(loadButton());
      await screen.findByRole('listbox');
      return view;
    }

    it('requests nothing until the action is used', async () => {
      backend({ keySaved: true });
      render(AiSettings);
      await screen.findByTestId('ai-key-status');

      await fireEvent.change(screen.getByLabelText('Provider preset'), {
        target: { value: 'openai' },
      });
      await fireEvent.input(screen.getByLabelText('Base URL'), {
        target: { value: 'https://example.com/v1' },
      });
      await fireEvent.focus(modelField());
      await fireEvent.click(modelField());
      await fireEvent.input(modelField(), { target: { value: 'gpt' } });
      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });

      expect(modelCalls()).toHaveLength(0);
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('requests the models for the base URL, with no model set and no typed key', async () => {
      settingsStore.setAiBaseUrl('https://api.openai.com/v1');
      await loaded();

      expect(modelCalls()).toHaveLength(1);
      expect(modelCalls()[0][1].request).toEqual({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: undefined,
      });
      expect(offered()).toEqual(MODELS);
      expect(screen.getByTestId('ai-models-result')).toHaveTextContent('3 models loaded');
    });

    it('passes a typed key without saving it', async () => {
      backend({ keySaved: false });
      render(AiSettings);

      await fireEvent.input(await screen.findByLabelText('API key'), {
        target: { value: ' sk-typed ' },
      });
      await fireEvent.click(loadButton());
      await screen.findByRole('listbox');

      expect(modelCalls()[0][1].request.apiKey).toBe('sk-typed');
      expect(mockInvoke).not.toHaveBeenCalledWith('set_ai_api_key', expect.anything());
    });

    it('shows every model although the field holds a value, and narrows on typing', async () => {
      settingsStore.setAiModel('gpt-test');
      await loaded();
      expect(offered()).toEqual(MODELS);

      await fireEvent.input(modelField(), { target: { value: 'LAUDE-S' } });
      expect(offered()).toEqual(['claude-small']);

      await fireEvent.blur(modelField());
      await fireEvent.focus(modelField());
      expect(offered()).toEqual(MODELS);
    });

    it('picking a model sets and saves it', async () => {
      await loaded();

      await fireEvent.click(screen.getByRole('option', { name: 'claude-small' }));

      expect(modelField()).toHaveValue('claude-small');
      expect(mockStorage.get('dgrid-ai-model')).toBe('claude-small');
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();

      await fireEvent.click(modelField());
      expect(offered()).toEqual(MODELS);
    });

    it('typing reopens the narrowed list after a pick or Escape', async () => {
      await loaded();

      await fireEvent.click(screen.getByRole('option', { name: 'gpt-test' }));
      await fireEvent.input(modelField(), { target: { value: 'big' } });
      expect(offered()).toEqual(['claude-big']);

      await fireEvent.keyDown(modelField(), { key: 'Escape' });
      await fireEvent.input(modelField(), { target: { value: 'small' } });
      expect(offered()).toEqual(['claude-small']);
    });

    it('ignores the case of the model ID when narrowing', async () => {
      backend({ keySaved: false, models: async () => ['Llama-Big', 'other'] });
      render(AiSettings);
      await fireEvent.click(loadButton());
      await screen.findByRole('listbox');

      await fireEvent.input(modelField(), { target: { value: 'llama-b' } });

      expect(offered()).toEqual(['Llama-Big']);
    });

    it('leaves the arrow keys to the field when nothing is loaded', async () => {
      backend({ keySaved: false });
      render(AiSettings);
      const press = createEvent.keyDown(modelField(), { key: 'ArrowDown' });

      await fireEvent(modelField(), press);

      expect(press.defaultPrevented).toBe(false);
    });

    it('picks with the arrow keys and Enter', async () => {
      await loaded();

      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      await fireEvent.keyDown(modelField(), { key: 'ArrowUp' });
      await fireEvent.keyDown(modelField(), { key: 'Enter' });

      expect(modelField()).toHaveValue(MODELS[0]);
      expect(mockStorage.get('dgrid-ai-model')).toBe(MODELS[0]);
    });

    it('Escape closes the suggestions before it closes the settings', async () => {
      backend({ keySaved: false });
      const onclose = vi.fn();
      render(SettingsModal, { props: { onclose } });
      await fireEvent.click(screen.getByRole('button', { name: 'AI' }));
      await fireEvent.click(loadButton());
      await screen.findByRole('listbox');

      await fireEvent.keyDown(modelField(), { key: 'Escape' });
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(onclose).not.toHaveBeenCalled();

      await fireEvent.keyDown(modelField(), { key: 'Escape' });
      expect(onclose).toHaveBeenCalled();
    });

    it('keeps a typed name that is not in the list', async () => {
      await loaded();

      await fireEvent.input(modelField(), { target: { value: 'my-own-model' } });
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      await fireEvent.blur(modelField());

      expect(modelField()).toHaveValue('my-own-model');
      expect(mockStorage.get('dgrid-ai-model')).toBe('my-own-model');
    });

    it('does not take focus from a field the user has moved to', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(AiSettings);
      await fireEvent.click(loadButton());
      screen.getByLabelText('Base URL').focus();

      response.resolve(MODELS);

      expect(await screen.findByTestId('ai-models-result')).toHaveTextContent('3 models loaded');
      expect(screen.getByLabelText('Base URL')).toHaveFocus();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('does not take focus from a button the user has moved to', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(AiSettings);
      await fireEvent.click(loadButton());
      screen.getByRole('button', { name: 'Test connection' }).focus();

      response.resolve(MODELS);

      await screen.findByTestId('ai-models-result');
      expect(screen.getByRole('button', { name: 'Test connection' })).toHaveFocus();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('opens the list when only the settings dialog holds focus', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(SettingsModal, { props: { onclose: vi.fn() } });
      await fireEvent.click(screen.getByRole('button', { name: 'AI' }));
      await fireEvent.click(loadButton());
      screen.getByRole('dialog').focus();

      response.resolve(MODELS);

      await screen.findByRole('listbox');
      expect(modelField()).toHaveFocus();
    });

    it('narrows the arriving list to text typed during the load', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(AiSettings);
      await fireEvent.click(loadButton());
      modelField().focus();
      await fireEvent.input(modelField(), { target: { value: 'small' } });

      response.resolve(MODELS);

      await screen.findByRole('listbox');
      expect(offered()).toEqual(['claude-small']);
    });

    it('offers a partial list and warns that it may be incomplete', async () => {
      await loaded({ incomplete: true });

      expect(offered()).toEqual(MODELS);
      expect(screen.getByTestId('ai-models-result')).toHaveTextContent(
        '3 models loaded. The list may be incomplete'
      );
    });

    it('shows that it is working and cannot be started twice', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(AiSettings);

      await fireEvent.click(loadButton());
      const busy = screen.getByRole('button', { name: 'Loading…' });
      expect(busy).toBeDisabled();
      await fireEvent.click(busy);
      expect(modelCalls()).toHaveLength(1);

      response.resolve(MODELS);
      await screen.findByRole('listbox');
      expect(loadButton()).toBeEnabled();
    });

    it('says why loading failed and leaves the field as it was', async () => {
      settingsStore.setAiModel('keep-me');
      backend({
        keySaved: false,
        models: () => Promise.reject('AI provider returned HTTP 401: invalid x-api-key'),
      });
      render(AiSettings);

      await fireEvent.click(loadButton());

      expect(await screen.findByTestId('ai-models-result')).toHaveTextContent(
        'AI provider returned HTTP 401: invalid x-api-key'
      );
      expect(modelField()).toHaveValue('keep-me');
      expect(modelField()).toBeEnabled();
      expect(loadButton()).toBeEnabled();
    });

    it('says when the provider returned no models', async () => {
      backend({ keySaved: false, models: async () => [] });
      render(AiSettings);

      await fireEvent.click(loadButton());

      expect(await screen.findByTestId('ai-models-result')).toHaveTextContent(
        'The provider returned no models'
      );
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    const settingsChanges: [string, () => Promise<void>][] = [
      [
        'typing in the base URL',
        async () => {
          await fireEvent.input(screen.getByLabelText('Base URL'), {
            target: { value: 'https://other.example.com/v1' },
          });
        },
      ],
      [
        'choosing a preset',
        async () => {
          await fireEvent.change(screen.getByLabelText('Provider preset'), {
            target: { value: 'ollama' },
          });
        },
      ],
      [
        'saving a key',
        async () => {
          await fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
          await fireEvent.input(screen.getByLabelText('API key'), { target: { value: 'sk-2' } });
          await fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
          await screen.findByTestId('ai-key-status');
        },
      ],
      [
        'clearing the key',
        async () => {
          await fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
          await screen.findByLabelText('API key');
        },
      ],
    ];

    it.each(settingsChanges)('discards the list and message after %s', async (_name, change) => {
      await loaded();

      await change();
      await fireEvent.focus(modelField());

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByTestId('ai-models-result')).not.toBeInTheDocument();
    });

    it.each(settingsChanges)('ignores a late response after %s', async (_name, change) => {
      const response = deferred<string[]>();
      backend({ keySaved: true, models: () => response.promise });
      render(AiSettings);
      await screen.findByTestId('ai-key-status');
      await fireEvent.click(loadButton());

      await change();
      expect(loadButton()).toBeEnabled();
      response.resolve(MODELS);
      await response.promise;
      await fireEvent.focus(modelField());

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByTestId('ai-models-result')).not.toBeInTheDocument();
    });

    it('ignores a late failure from old settings while a new load runs', async () => {
      const first = deferred<string[]>();
      const second = deferred<string[]>();
      const responses = [first, second];
      backend({ keySaved: false, models: () => responses.shift()!.promise });
      render(AiSettings);
      await fireEvent.click(loadButton());
      await fireEvent.input(screen.getByLabelText('Base URL'), {
        target: { value: 'https://other.example.com/v1' },
      });
      await fireEvent.click(loadButton());

      first.reject('old failure');
      // A macrotask, so the component has handled the rejection before the assertions.
      await new Promise((resolve) => setTimeout(resolve));

      expect(screen.getByRole('button', { name: 'Loading…' })).toBeDisabled();
      expect(screen.queryByTestId('ai-models-result')).not.toBeInTheDocument();
      second.resolve(['new-model']);
      await screen.findByRole('listbox');
      expect(offered()).toEqual(['new-model']);
    });

    it('moves focus to the field when it opens the list', async () => {
      await loaded();

      expect(modelField()).toHaveFocus();
    });

    it('closes the list when the field loses focus', async () => {
      await loaded();

      await fireEvent.blur(modelField());

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('keeps focus in the field while the list is pressed', async () => {
      await loaded();
      const press = createEvent.mouseDown(screen.getByRole('option', { name: 'claude-small' }));

      await fireEvent(screen.getByRole('option', { name: 'claude-small' }), press);

      expect(press.defaultPrevented).toBe(true);
    });

    it('Enter after typing keeps the typed name, not an earlier highlight', async () => {
      await loaded();

      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      await fireEvent.input(modelField(), { target: { value: 'claude' } });
      await fireEvent.keyDown(modelField(), { key: 'Enter' });

      expect(modelField()).toHaveValue('claude');
    });

    it('arrow keys reopen a closed list and stop at its ends', async () => {
      await loaded();
      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      await fireEvent.keyDown(modelField(), { key: 'Escape' });

      await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      expect(offered()).toEqual(MODELS);
      expect(modelField()).not.toHaveAttribute('aria-activedescendant');

      for (let i = 0; i < MODELS.length + 2; i++) {
        await fireEvent.keyDown(modelField(), { key: 'ArrowDown' });
      }
      expect(modelField()).toHaveAttribute(
        'aria-activedescendant',
        `ai-model-option-${MODELS.length - 1}`
      );

      for (let i = 0; i < MODELS.length + 2; i++) {
        await fireEvent.keyDown(modelField(), { key: 'ArrowUp' });
      }
      expect(modelField()).toHaveAttribute('aria-activedescendant', 'ai-model-option-0');
    });

    it('keeps the list when the current preset is chosen again', async () => {
      settingsStore.setAiBaseUrl('https://api.openai.com/v1');
      await loaded();

      await fireEvent.change(screen.getByLabelText('Provider preset'), {
        target: { value: 'openai' },
      });
      await fireEvent.focus(modelField());

      expect(offered()).toEqual(MODELS);
    });

    it('drops the old list and message while loading again', async () => {
      const second = deferred<string[]>();
      const responses = [Promise.resolve(MODELS), second.promise];
      await loaded({ models: () => responses.shift()! });

      await fireEvent.click(loadButton());
      await fireEvent.focus(modelField());

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByTestId('ai-models-result')).not.toBeInTheDocument();
    });

    it('does not take focus from the preset the user has moved to', async () => {
      const response = deferred<string[]>();
      backend({ keySaved: false, models: () => response.promise });
      render(AiSettings);
      await fireEvent.click(loadButton());
      screen.getByLabelText('Provider preset').focus();

      response.resolve(MODELS);

      await screen.findByTestId('ai-models-result');
      expect(screen.getByLabelText('Provider preset')).toHaveFocus();
    });
  });

  describe('local agent', () => {
    const CLAUDE = {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      version: '0.9.1',
      path: '/bin/claude-agent-acp',
      installCommand: 'npm install -g @agentclientprotocol/claude-agent-acp',
      loginCommands: ['claude auth login'],
    };
    const MISSING = { ...CLAUDE, installed: false, version: null, path: null };
    const READY = {
      status: 'ready',
      agentName: 'claude-agent-acp',
      agentVersion: '0.9.1',
      message: null,
      loginCommands: [],
    };

    function agentBackend(options: { agents: object[]; test?: () => object }) {
      mockInvoke.mockImplementation(async (command: string) => {
        switch (command) {
          case 'has_ai_api_key':
            return false;
          case 'list_ai_agents':
            return options.agents;
          case 'test_ai_agent':
            return options.test ? options.test() : READY;
          default:
            throw new Error(`unexpected command ${command}`);
        }
      });
    }

    const started = () =>
      mockInvoke.mock.calls.filter(([c]) => ['ai_chat', 'test_ai_agent'].includes(c));

    beforeEach(() => {
      settingsStore.setAiProvider('api');
      settingsStore.setAiAgent('');
      settingsStore.setAiAgentCommand('');
      mockStorage.clear();
      vi.stubGlobal('navigator', {
        clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
    });

    it('keeps the API provider fields when the API provider is chosen', async () => {
      agentBackend({ agents: [CLAUDE] });
      render(AiSettings);

      expect(screen.getByLabelText('Answer with')).toHaveValue('api');
      expect(screen.getByLabelText('Base URL')).toBeInTheDocument();
      expect(screen.getByLabelText('Model')).toBeInTheDocument();
      expect(await screen.findByLabelText('API key')).toBeInTheDocument();
      expect(screen.queryByTestId('ai-agent-settings')).not.toBeInTheDocument();
      expect(mockInvoke).not.toHaveBeenCalledWith('list_ai_agents');
    });

    it('choosing the agent lists the found agents with versions and picks one', async () => {
      agentBackend({ agents: [CLAUDE] });
      render(AiSettings);

      await fireEvent.change(screen.getByLabelText('Answer with'), { target: { value: 'agent' } });

      const row = await screen.findByTestId('ai-agent-found');
      expect(row).toHaveTextContent('Claude Code');
      expect(row).toHaveTextContent('0.9.1');
      expect(settingsStore.aiProvider).toBe('agent');
      expect(settingsStore.aiAgent).toBe('claude');
      expect(screen.queryByLabelText('Base URL')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('API key')).not.toBeInTheDocument();
      expect(document.querySelector('input[type="password"]')).toBeNull();
    });

    it('lists an agent that is not installed with its install command and a Copy button', async () => {
      agentBackend({ agents: [MISSING] });
      settingsStore.setAiProvider('agent');
      render(AiSettings);

      const row = await screen.findByTestId('ai-agent-missing');
      expect(row).toHaveTextContent('not installed');
      expect(row).toHaveTextContent(MISSING.installCommand);
      await fireEvent.click(within(row).getByRole('button', { name: 'Copy' }));

      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(MISSING.installCommand);
    });

    it('labels a custom command as one DGrid cannot restrict', async () => {
      agentBackend({ agents: [CLAUDE] });
      settingsStore.setAiProvider('agent');
      render(AiSettings);

      await fireEvent.click(await screen.findByTestId('ai-agent-custom-radio'));
      await fireEvent.input(screen.getByLabelText('Agent command'), {
        target: { value: 'my-agent --acp' },
      });

      expect(screen.getByTestId('ai-agent-custom-note')).toHaveTextContent(
        'DGrid cannot restrict a custom agent'
      );
      expect(settingsStore.aiAgentChoice).toEqual({ kind: 'custom', command: 'my-agent --acp' });
    });

    it('tests the chosen agent and reports success', async () => {
      agentBackend({ agents: [CLAUDE] });
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');
      render(AiSettings);

      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

      expect(await screen.findByTestId('ai-test-result')).toHaveTextContent(
        'Connection successful (claude-agent-acp 0.9.1)'
      );
      expect(mockInvoke).toHaveBeenCalledWith('test_ai_agent', {
        agent: { kind: 'known', id: 'claude' },
      });
    });

    it('shows the agents login commands when it is not signed in, and connects again', async () => {
      let signedIn = false;
      agentBackend({
        agents: [CLAUDE],
        test: () =>
          signedIn
            ? READY
            : {
                status: 'signInRequired',
                agentName: null,
                agentVersion: null,
                message: 'Authentication required',
                loginCommands: ['claude auth login'],
              },
      });
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');
      render(AiSettings);

      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

      const signIn = await screen.findByTestId('ai-agent-sign-in');
      expect(signIn).toHaveTextContent('claude auth login');
      expect(signIn).toHaveTextContent('Authentication required');
      await fireEvent.click(within(signIn).getByRole('button', { name: 'Copy' }));
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('claude auth login');

      signedIn = true;
      await fireEvent.click(within(signIn).getByRole('button', { name: 'Connect again' }));
      expect(await screen.findByTestId('ai-test-result')).toHaveTextContent(
        'Connection successful'
      );
      expect(screen.queryByTestId('ai-agent-sign-in')).not.toBeInTheDocument();
    });

    it('drops a test result that arrives after the agent was changed', async () => {
      const slow = deferred<object>();
      agentBackend({ agents: [CLAUDE], test: () => slow.promise as unknown as object });
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');
      render(AiSettings);
      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

      await fireEvent.click(await screen.findByTestId('ai-agent-custom-radio'));
      slow.resolve(READY);
      await Promise.resolve();
      await Promise.resolve();

      expect(screen.queryByTestId('ai-test-result')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    });

    it('shows a failed test as a readable message', async () => {
      mockInvoke.mockImplementation(async (command: string) => {
        if (command === 'list_ai_agents') return [CLAUDE];
        if (command === 'has_ai_api_key') return false;
        throw 'The agent ended before it could start. It printed: boom';
      });
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');
      render(AiSettings);

      await fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));

      expect(await screen.findByTestId('ai-test-result')).toHaveTextContent(
        'The agent ended before it could start. It printed: boom'
      );
    });

    it('cannot test with no agent chosen', async () => {
      agentBackend({ agents: [MISSING] });
      settingsStore.setAiProvider('agent');
      render(AiSettings);
      await screen.findByTestId('ai-agent-missing');

      expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
    });

    it('opening, listing and changing settings start no agent', async () => {
      agentBackend({ agents: [CLAUDE] });
      settingsStore.setAiProvider('agent');
      render(AiSettings);
      await screen.findByTestId('ai-agent-found');

      await fireEvent.click(screen.getByRole('button', { name: 'Look again' }));
      await fireEvent.click(await screen.findByTestId('ai-agent-custom-radio'));
      await fireEvent.input(screen.getByLabelText('Agent command'), { target: { value: 'x' } });
      await fireEvent.change(screen.getByLabelText('Answer with'), { target: { value: 'api' } });

      expect(started()).toEqual([]);
    });

    it('switching provider stops a question in flight', async () => {
      const { aiChatStore } = await import('../../stores/aiChat.svelte');
      const cancelAll = vi.spyOn(aiChatStore, 'cancelAll');
      agentBackend({ agents: [CLAUDE] });
      render(AiSettings);

      await fireEvent.change(screen.getByLabelText('Answer with'), { target: { value: 'agent' } });

      expect(cancelAll).toHaveBeenCalled();
      cancelAll.mockRestore();
    });

    it('says the chat goes to the agents service under the users own account', async () => {
      agentBackend({ agents: [CLAUDE] });
      settingsStore.setAiProvider('agent');
      render(AiSettings);

      expect(await screen.findByTestId('ai-agent-settings')).toHaveTextContent(
        "go to the agent's service under your own account"
      );
    });
  });
});
