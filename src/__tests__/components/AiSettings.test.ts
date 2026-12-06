import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const mockInvoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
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
function backend(options: { keySaved: boolean; chat?: () => Promise<string> }) {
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
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
}

function chatCalls() {
  return mockInvoke.mock.calls.filter(([command]) => command === 'ai_chat');
}

describe('AiSettings', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockStorage.clear();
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
});
