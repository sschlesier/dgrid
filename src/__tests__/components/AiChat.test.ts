import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const mockInvoke = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
  Channel: class {
    onmessage: ((_event: unknown) => void) | null = null;
  },
}));

const mockStorage = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => mockStorage.get(key) ?? null,
  setItem: (key: string, value: string) => mockStorage.set(key, value),
  removeItem: (key: string) => mockStorage.delete(key),
});

const { default: AiChat } = await import('../../components/AiChat.svelte');
const { aiChatStore } = await import('../../stores/aiChat.svelte');
const { settingsStore } = await import('../../stores/settings.svelte');

const TAB = 'tab-1';

const runAll = vi.fn();

function renderChat(onInsert = vi.fn().mockReturnValue(true)) {
  let text = '';
  aiChatStore.attachPanel(TAB, {
    insert: (query) => {
      text = query;
      return onInsert(query);
    },
    getText: () => text,
    isRunning: () => false,
    runAll,
  });
  const view = render(AiChat, {
    tabId: TAB,
    getContext: () => ({ queryText: 'db.users.find({})' }),
    onInsert,
    onClose: vi.fn(),
  });
  return { ...view, onInsert };
}

async function ask(text: string) {
  await fireEvent.input(screen.getByPlaceholderText('Ask about this query…'), {
    target: { value: text },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Send' }));
}

const answer = (reply: string) => ({ reply, toolCalls: [], toolsUnavailable: false });

describe('AiChat', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    aiChatStore.discard(TAB);
    settingsStore.setAiBaseUrl('http://localhost:11434/v1');
    settingsStore.setAiProvider('api');
    settingsStore.setAiModel('m');
    settingsStore.setAiAutoInsert(false);
  });

  it('starts at Level 1 and says what the level shares', () => {
    renderChat();
    expect(screen.getByLabelText('Access level')).toHaveProperty('value', '1');
    expect(screen.getByTestId('ai-shares').textContent).toContain('the query text in the editor');
  });

  it('updates what is shared when the level changes', async () => {
    renderChat();
    await fireEvent.change(screen.getByLabelText('Access level'), { target: { value: '3' } });
    expect(screen.getByTestId('ai-shares').textContent).toContain('loaded results');
  });

  it('lowering the level clears the conversation; raising keeps it', async () => {
    mockInvoke.mockResolvedValue(answer('an answer'));
    renderChat();
    await ask('hello');
    await screen.findByText('an answer');

    await fireEvent.change(screen.getByLabelText('Access level'), { target: { value: '2' } });
    expect(screen.getByText('an answer')).toBeTruthy();

    await fireEvent.change(screen.getByLabelText('Access level'), { target: { value: '1' } });
    expect(screen.queryByText('an answer')).toBeNull();
  });

  it('with no provider configured, explains how to open settings and sends nothing', async () => {
    settingsStore.setAiModel('');
    renderChat();
    expect(screen.getByTestId('ai-not-configured')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Ask about this query…')).toBeNull();

    await fireEvent.click(screen.getByRole('button', { name: 'Open AI settings' }));
    expect(settingsStore.settingsRequest).toBe('ai');
    expect(mockInvoke).not.toHaveBeenCalled();
    settingsStore.settingsRequest = null;
  });

  it('offers Insert on tagged blocks only', async () => {
    mockInvoke.mockResolvedValue(
      answer('Plain:\n```js\ndb.a.find()\n```\nUse <dgrid-query>db.b.find()</dgrid-query>')
    );
    const { onInsert } = renderChat();
    await ask('help');
    await screen.findByText('db.b.find()');

    const inserts = screen.getAllByRole('button', { name: 'Insert' });
    expect(inserts).toHaveLength(1);
    await fireEvent.click(inserts[0]);
    expect(onInsert).toHaveBeenCalledExactlyOnceWith('db.b.find()');
  });

  it('auto-inserts the first tagged block when the chat toggle is on', async () => {
    mockInvoke.mockResolvedValue(
      answer('<dgrid-query>db.a.find()</dgrid-query> <dgrid-query>db.b.find()</dgrid-query>')
    );
    const { onInsert } = renderChat();
    await fireEvent.click(screen.getByLabelText('Auto-insert'));
    await ask('help');
    await waitFor(() => expect(onInsert).toHaveBeenCalledExactlyOnceWith('db.a.find()'));
  });

  it('the chat toggle starts at the setting and only changes that chat', async () => {
    settingsStore.setAiAutoInsert(true);
    renderChat();
    expect((screen.getByLabelText('Auto-insert') as HTMLInputElement).checked).toBe(true);
    await fireEvent.click(screen.getByLabelText('Auto-insert'));
    expect(settingsStore.aiAutoInsert).toBe(true);
    expect(aiChatStore.getChat('other-tab').autoInsert).toBe(true);
  });

  it('asks before running a write, and runs it on Run', async () => {
    runAll.mockClear();
    mockInvoke.mockResolvedValue(answer('<dgrid-query>db.a.deleteMany({})</dgrid-query>'));
    renderChat();
    await fireEvent.click(screen.getByLabelText('Auto-run'));
    expect((screen.getByLabelText('Auto-insert') as HTMLInputElement).checked).toBe(true);

    await ask('clear it');
    await screen.findByTestId('ai-run-confirm');
    expect(runAll).not.toHaveBeenCalled();

    await fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(runAll).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ai-run-confirm')).toBeNull();
  });

  it("says the query was not run after Don't run", async () => {
    runAll.mockClear();
    mockInvoke.mockResolvedValue(answer('<dgrid-query>db.a.deleteMany({})</dgrid-query>'));
    renderChat();
    await fireEvent.click(screen.getByLabelText('Auto-run'));
    await ask('clear it');

    await fireEvent.click(await screen.findByRole('button', { name: "Don't run" }));

    expect(screen.getByTestId('ai-not-run').textContent).toContain('was not run');
    expect(runAll).not.toHaveBeenCalled();
  });

  it('New chat clears the conversation and keeps the unsent text', async () => {
    mockInvoke.mockResolvedValue(answer('an answer'));
    renderChat();
    await ask('hello');
    await screen.findByText('an answer');
    const input = screen.getByPlaceholderText('Ask about this query…') as HTMLTextAreaElement;
    await fireEvent.input(input, { target: { value: 'not sent yet' } });

    await fireEvent.click(screen.getByRole('button', { name: 'New chat' }));

    expect(screen.queryByText('an answer')).toBeNull();
    expect(input.value).toBe('not sent yet');
  });

  it('New chat does not put a cancelled question back in the input', async () => {
    let resolve!: (response: unknown) => void;
    mockInvoke.mockImplementation((command: string) =>
      command === 'ai_chat' ? new Promise((r) => (resolve = r)) : Promise.resolve()
    );
    renderChat();
    await ask('hello');

    await fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    resolve(answer('late'));
    // Let the abandoned send finish, which is when the question would come back.
    await new Promise((r) => setTimeout(r, 0));

    const input = screen.getByPlaceholderText('Ask about this query…') as HTMLTextAreaElement;
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeTruthy());
    expect(input.value).toBe('');
  });

  it('sends on Enter, but not on Shift+Enter', async () => {
    mockInvoke.mockResolvedValue(answer('an answer'));
    renderChat();
    const input = screen.getByPlaceholderText('Ask about this query…');
    await fireEvent.input(input, { target: { value: 'hello' } });

    await fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(mockInvoke).not.toHaveBeenCalled();

    await fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByText('an answer');
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('shows a failure as an error and does not insert', async () => {
    mockInvoke.mockRejectedValue('provider unreachable');
    const { onInsert } = renderChat();
    await ask('help');
    expect((await screen.findByTestId('ai-error')).textContent).toContain('provider unreachable');
    expect(onInsert).not.toHaveBeenCalled();
  });

  it('shows each tool call with its arguments, outcome and expandable result', async () => {
    mockInvoke.mockResolvedValue({
      reply: 'done',
      toolsUnavailable: false,
      toolCalls: [
        {
          id: 1,
          name: 'get_fields',
          arguments: '{"collection":"orders"}',
          ok: true,
          result: 'THE-FIELDS',
        },
        { id: 2, name: 'list_indexes', arguments: '{}', ok: false, result: 'THE-ERROR' },
      ],
    });
    renderChat();
    await ask('look');

    const calls = await screen.findAllByTestId('ai-tool-call');
    expect(calls[0].querySelector('summary')).toHaveTextContent(
      'get_fields {"collection":"orders"} succeeded'
    );
    expect(calls[1].querySelector('summary')).toHaveTextContent('list_indexes {} failed');
    expect(calls[0]).not.toHaveAttribute('open');
    expect(calls[0].querySelector('pre')).toHaveTextContent('THE-FIELDS');
  });

  it('keeps the calls visible with the error after a failed send', async () => {
    mockInvoke.mockImplementation(
      (command: string, args: { onEvent: { onmessage: (_event: unknown) => void } }) => {
        if (command !== 'ai_chat') return Promise.resolve();
        args.onEvent.onmessage({ type: 'toolStart', id: 1, name: 'get_fields', arguments: '{}' });
        return Promise.reject('provider unreachable');
      }
    );
    renderChat();
    await ask('look');

    expect(await screen.findByTestId('ai-error')).toHaveTextContent('provider unreachable');
    expect(screen.getByTestId('ai-tool-call')).toHaveTextContent('not finished');
  });

  it('says when tools are unavailable for the provider', async () => {
    mockInvoke.mockResolvedValue({ reply: 'done', toolCalls: [], toolsUnavailable: true });
    renderChat();
    await ask('look');

    expect(await screen.findByTestId('ai-tools-unavailable')).toHaveTextContent(
      'Tools are unavailable for this provider.'
    );
  });

  it.each(['2', '3'])('says at Level %s that the assistant can look things up', async (level) => {
    renderChat();
    await fireEvent.change(screen.getByLabelText('Access level'), { target: { value: level } });

    expect(screen.getByTestId('ai-shares')).toHaveTextContent(
      'look up databases, collections, fields, indexes and stats anywhere on this tab’s connection'
    );
  });

  it('shows a tool call while the reply is still pending', async () => {
    let emit!: (_event: unknown) => void;
    mockInvoke.mockImplementation(
      (command: string, args: { onEvent: { onmessage: (_event: unknown) => void } }) => {
        if (command !== 'ai_chat') return Promise.resolve();
        emit = args.onEvent.onmessage;
        return new Promise(() => {});
      }
    );
    renderChat();
    await ask('look');

    emit({ type: 'toolStart', id: 1, name: 'get_fields', arguments: '{}' });

    const call = await screen.findByTestId('ai-tool-call');
    expect(call).toHaveTextContent('get_fields {} running…');
    emit({ type: 'toolEnd', id: 1, ok: true, result: 'r' });
    await waitFor(() => expect(call).toHaveTextContent('succeeded'));
  });

  it('keeps an expanded result open when the reply arrives', async () => {
    const call = { id: 1, name: 'get_fields', arguments: '{}', ok: true, result: 'r' };
    let resolve!: (response: unknown) => void;
    mockInvoke.mockImplementation(
      (command: string, args: { onEvent: { onmessage: (_event: unknown) => void } }) => {
        if (command !== 'ai_chat') return Promise.resolve();
        args.onEvent.onmessage({ type: 'toolStart', id: 1, name: 'get_fields', arguments: '{}' });
        return new Promise((r) => (resolve = r));
      }
    );
    renderChat();
    await ask('look');
    const pending = (await screen.findByTestId('ai-tool-call')) as HTMLDetailsElement;
    pending.open = true;
    await fireEvent(pending, new Event('toggle'));

    resolve({ reply: 'done', toolCalls: [call], toolsUnavailable: false });

    await screen.findByText('done');
    expect(screen.getByTestId('ai-tool-call')).toHaveAttribute('open');
  });

  it('leaves a collapsed result closed when the reply arrives', async () => {
    const call = { id: 1, name: 'get_fields', arguments: '{}', ok: true, result: 'r' };
    let resolve!: (response: unknown) => void;
    mockInvoke.mockImplementation(
      (command: string, args: { onEvent: { onmessage: (_event: unknown) => void } }) => {
        if (command !== 'ai_chat') return Promise.resolve();
        args.onEvent.onmessage({ type: 'toolStart', id: 1, name: 'get_fields', arguments: '{}' });
        return new Promise((r) => (resolve = r));
      }
    );
    renderChat();
    await ask('look');
    const pending = (await screen.findByTestId('ai-tool-call')) as HTMLDetailsElement;
    pending.open = true;
    await fireEvent(pending, new Event('toggle'));
    pending.open = false;
    await fireEvent(pending, new Event('toggle'));

    resolve({ reply: 'done', toolCalls: [call], toolsUnavailable: false });

    await screen.findByText('done');
    expect(screen.getByTestId('ai-tool-call')).not.toHaveAttribute('open');
  });

  it('expands a call in one reply without opening the same call id in another', async () => {
    const call = { id: 1, name: 'get_fields', arguments: '{}', ok: true, result: 'r' };
    let sends = 0;
    mockInvoke.mockImplementation((command: string) => {
      if (command !== 'ai_chat') return Promise.resolve();
      sends += 1;
      return Promise.resolve({
        reply: `reply ${sends}`,
        toolCalls: [call],
        toolsUnavailable: false,
      });
    });
    renderChat();
    await ask('one');
    await screen.findByText('reply 1');
    await ask('two');
    await screen.findByText('reply 2');

    const [first, second] = screen.getAllByTestId('ai-tool-call') as HTMLDetailsElement[];
    first.open = true;
    await fireEvent(first, new Event('toggle'));

    expect(first).toHaveAttribute('open');
    expect(second).not.toHaveAttribute('open');
  });
});
