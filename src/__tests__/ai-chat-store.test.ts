import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../api/client', () => ({
  AiChatCancelledError: class AiChatCancelledError extends Error {
    constructor() {
      super('AI request was cancelled');
    }
  },
  aiChat: vi.fn(),
  cancelAiChat: vi.fn().mockResolvedValue(undefined),
}));

import * as api from '../api/client';
import { aiChatStore } from '../stores/aiChat.svelte';
import { settingsStore } from '../stores/settings.svelte';

const aiChat = vi.mocked(api.aiChat);
const answer = (reply: string) => ({ reply, toolCalls: [], toolsUnavailable: false });

const context = () => ({
  queryText: 'db.users.find({})',
  database: 'shop',
  collectionNames: ['users', 'orders'],
  collection: 'users',
  fields: [{ name: 'age', types: ['int'] }],
  results: [{ documents: [{ name: 'Alice' }] }],
});

const lastSentUserMessage = () => {
  const request = aiChat.mock.calls.at(-1)![0];
  return request.messages.at(-1)!.content;
};

let detachers: (() => void)[] = [];

/** A stand-in for the query panel: an editor, and whether a query is running. */
function attachPanel(tabId = 't1') {
  const panel = {
    text: '',
    running: false,
    insert: vi.fn((query: string) => {
      panel.text = query;
      return true;
    }),
    getText: () => panel.text,
    isRunning: () => panel.running,
    runAll: vi.fn(),
  };
  detachers.push(aiChatStore.attachPanel(tabId, panel));
  return panel;
}

function withInsert(insert: (query: string) => boolean) {
  detachers.push(
    aiChatStore.attachPanel('t1', {
      insert,
      getText: () => '',
      isRunning: () => false,
      runAll: vi.fn(),
    })
  );
  return { getContext: context };
}

describe('aiChatStore', () => {
  beforeEach(() => {
    detachers.forEach((detach) => detach());
    detachers = [];
    aiChat.mockReset();
    for (const id of ['t1', 't2']) aiChatStore.discard(id);
    settingsStore.setAiBaseUrl('http://localhost:11434/v1');
    settingsStore.setAiProvider('api');
    settingsStore.setAiModel('m');
    settingsStore.setAiAutoInsert(false);
    settingsStore.setAiDefaultLevel(1);
  });

  it('starts each chat at Level 1 with its own conversation', async () => {
    aiChat.mockResolvedValue(answer('hi'));
    await aiChatStore.send('t1', 'hello', { getContext: context });
    expect(aiChatStore.getChat('t1').messages).toHaveLength(2);
    expect(aiChatStore.getChat('t2').messages).toHaveLength(0);
    expect(aiChatStore.getChat('t2').level).toBe(1);
  });

  it('keeps the conversation when the level is raised and clears it when lowered', async () => {
    aiChat.mockResolvedValue(answer('hi'));
    await aiChatStore.send('t1', 'hello', { getContext: context });
    aiChatStore.setLevel('t1', 3);
    expect(aiChatStore.getChat('t1').messages).toHaveLength(2);
    aiChatStore.setLevel('t1', 2);
    expect(aiChatStore.getChat('t1').messages).toHaveLength(0);
    expect(aiChatStore.getChat('t1').level).toBe(2);
  });

  it('sends the earlier turns with a later question, with one snapshot', async () => {
    aiChat.mockResolvedValueOnce(answer('first answer'));
    await aiChatStore.send('t1', 'first question', { getContext: context });
    aiChat.mockResolvedValueOnce(answer('second answer'));
    await aiChatStore.send('t1', 'second question', { getContext: context });

    const sent = aiChat.mock.calls.at(-1)![0].messages;
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(sent[1].content).toBe('first question');
    expect(sent[2].content).toBe('first answer');
    expect(sent[3].content).toContain('second question');
    expect(sent.filter((m) => m.content.includes('Query in the editor')).length).toBe(1);
  });

  it('records how many result documents were sent with a question', async () => {
    aiChatStore.setLevel('t1', 3);
    aiChat.mockResolvedValue(answer('ok'));
    await aiChatStore.send('t1', 'q', { getContext: context });
    expect(aiChatStore.getChat('t1').messages[0].resultsIncluded).toEqual({
      included: 1,
      total: 1,
    });
  });

  it('builds the context at the current level at send time', async () => {
    aiChat.mockResolvedValue(answer('ok'));
    await aiChatStore.send('t1', 'q1', { getContext: context });
    expect(lastSentUserMessage()).not.toContain('orders');
    expect(lastSentUserMessage()).not.toContain('Alice');

    aiChatStore.setLevel('t1', 2);
    await aiChatStore.send('t1', 'q2', { getContext: context });
    expect(lastSentUserMessage()).toContain('orders');
    expect(lastSentUserMessage()).not.toContain('Alice');

    aiChatStore.setLevel('t1', 3);
    await aiChatStore.send('t1', 'q3', { getContext: () => ({ ...context(), queryText: 'NEW' }) });
    expect(lastSentUserMessage()).toContain('Alice');
    expect(lastSentUserMessage()).toContain('NEW');
  });

  it('sends nothing without a configured provider', async () => {
    settingsStore.setAiModel('');
    const ok = await aiChatStore.send('t1', 'hello', { getContext: context });
    expect(ok).toBe(false);
    expect(aiChat).not.toHaveBeenCalled();
  });

  it('shows a failure as an error and leaves the conversation unchanged', async () => {
    aiChat.mockResolvedValueOnce(answer('first'));
    await aiChatStore.send('t1', 'a', { getContext: context });
    aiChat.mockRejectedValueOnce(new Error('boom'));
    const onAutoInsert = vi.fn();
    const ok = await aiChatStore.send('t1', 'b', withInsert(onAutoInsert));
    expect(ok).toBe(false);
    const chat = aiChatStore.getChat('t1');
    expect(chat.error).toBe('boom');
    expect(chat.messages).toHaveLength(2);
    expect(chat.pendingQuestion).toBeNull();
    expect(onAutoInsert).not.toHaveBeenCalled();
  });

  it('shows a non-Error rejection as its text', async () => {
    aiChat.mockRejectedValueOnce('provider unreachable');
    await aiChatStore.send('t1', 'a', { getContext: context });
    expect(aiChatStore.getChat('t1').error).toBe('provider unreachable');
  });

  it('cancels a request in flight without changing the conversation', async () => {
    let reject!: (e: Error) => void;
    aiChat.mockReturnValueOnce(new Promise((_, r) => (reject = r)));
    const sending = aiChatStore.send('t1', 'a', { getContext: context });
    expect(aiChatStore.getChat('t1').pendingQuestion).toBe('a');
    aiChatStore.cancel('t1');
    reject(new api.AiChatCancelledError());
    await sending;
    expect(api.cancelAiChat).toHaveBeenCalled();
    const chat = aiChatStore.getChat('t1');
    expect(chat.messages).toHaveLength(0);
    expect(chat.error).toBe('Request cancelled');
    expect(chat.pendingQuestion).toBeNull();
  });

  describe('a request that is no longer wanted', () => {
    it('lowering the level mid-request cancels it, and its late reply is not appended', async () => {
      aiChatStore.setLevel('t1', 2);
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const onAutoInsert = vi.fn();
      settingsStore.setAiAutoInsert(true);
      const sending = aiChatStore.send('t1', 'a', withInsert(onAutoInsert));

      aiChatStore.setLevel('t1', 1);
      expect(api.cancelAiChat).toHaveBeenCalled();
      resolve(answer('<dgrid-query>db.a.find()</dgrid-query>'));
      await sending;

      const chat = aiChatStore.getChat('t1');
      expect(chat.messages).toHaveLength(0);
      expect(chat.pendingQuestion).toBeNull();
      expect(onAutoInsert).not.toHaveBeenCalled();
    });

    it('a reply arriving after the tab is discarded is dropped', async () => {
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const onAutoInsert = vi.fn();
      settingsStore.setAiAutoInsert(true);
      const sending = aiChatStore.send('t1', 'a', withInsert(onAutoInsert));

      aiChatStore.discard('t1');
      resolve(answer('<dgrid-query>db.a.find()</dgrid-query>'));
      await sending;

      expect(aiChatStore.getChat('t1').messages).toHaveLength(0);
      expect(onAutoInsert).not.toHaveBeenCalled();
    });

    it('an error arriving after a cancel does not replace the cancel message', async () => {
      let reject!: (e: Error) => void;
      aiChat.mockReturnValueOnce(new Promise((_, r) => (reject = r)));
      const sending = aiChatStore.send('t1', 'a', { getContext: context });
      aiChatStore.cancel('t1');
      reject(new Error('late failure'));
      await sending;
      expect(aiChatStore.getChat('t1').error).toBe('Request cancelled');
    });

    it('ignores a second send while one is pending', async () => {
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const first = aiChatStore.send('t1', 'a', { getContext: context });
      expect(await aiChatStore.send('t1', 'b', { getContext: context })).toBe(false);
      expect(aiChat).toHaveBeenCalledTimes(1);
      resolve(answer('ok'));
      await first;
    });
  });

  describe('auto-insert', () => {
    const reply =
      'Try <dgrid-query>db.a.find()</dgrid-query> or <dgrid-query>db.b.find()</dgrid-query>';

    it('queues an insert that found no editor, and hands it over once', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer(reply));
      const onAutoInsert = vi.fn().mockReturnValue(false);
      await aiChatStore.send('t1', 'q', withInsert(onAutoInsert));
      expect(aiChatStore.takePendingInsert('t1')).toBe('db.a.find()');
      expect(aiChatStore.takePendingInsert('t1')).toBeNull();
    });

    it('queues the insert when no callback is given', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer(reply));
      await aiChatStore.send('t1', 'q', { getContext: context });
      expect(aiChatStore.takePendingInsert('t1')).toBe('db.a.find()');
    });

    it('queues nothing when the insert was applied', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer(reply));
      const onAutoInsert = vi.fn().mockReturnValue(true);
      await aiChatStore.send('t1', 'q', withInsert(onAutoInsert));
      expect(aiChatStore.takePendingInsert('t1')).toBeNull();
    });

    it('does nothing by default', async () => {
      aiChat.mockResolvedValue(answer(reply));
      const onAutoInsert = vi.fn();
      await aiChatStore.send('t1', 'q', withInsert(onAutoInsert));
      expect(onAutoInsert).not.toHaveBeenCalled();
    });

    it('inserts the first tagged block when the setting is on', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer(reply));
      const onAutoInsert = vi.fn();
      await aiChatStore.send('t1', 'q', withInsert(onAutoInsert));
      expect(onAutoInsert).toHaveBeenCalledExactlyOnceWith('db.a.find()');
    });

    it('does not insert untagged code', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer('```js\ndb.a.find()\n```'));
      const onAutoInsert = vi.fn();
      await aiChatStore.send('t1', 'q', withInsert(onAutoInsert));
      expect(onAutoInsert).not.toHaveBeenCalled();
    });

    it('a per-chat override beats the setting for that chat only', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChatStore.setAutoInsert('t1', false);
      expect(aiChatStore.getChat('t1').autoInsert).toBe(false);
      expect(aiChatStore.getChat('t2').autoInsert).toBe(true);
    });
  });

  describe('auto-run', () => {
    const tagged = (query: string) => `<dgrid-query>${query}</dgrid-query>`;
    const DELETE = 'db.users.deleteMany({})';

    async function suggest(query: string) {
      aiChat.mockResolvedValueOnce(answer(tagged(query)));
      await aiChatStore.send('t1', 'q', { getContext: context });
    }

    async function pendingDelete() {
      const panel = attachPanel();
      aiChatStore.setAutoRun('t1', true);
      await suggest(DELETE);
      expect(aiChatStore.getChat('t1').run).toEqual({ status: 'confirm', text: DELETE });
      return panel;
    }

    const notRun = () => expect(aiChatStore.getChat('t1').run).toEqual({ status: 'not-run' });

    it('runs an inserted read-only query at once', async () => {
      const panel = attachPanel();
      aiChatStore.setAutoRun('t1', true);
      await suggest('db.users.find({})');
      expect(panel.text).toBe('db.users.find({})');
      expect(panel.runAll).toHaveBeenCalledTimes(1);
      expect(aiChatStore.getChat('t1').run).toBeNull();
    });

    it('offers nothing for an empty tagged query', async () => {
      const panel = attachPanel();
      aiChatStore.setAutoRun('t1', true);
      await suggest('');
      expect(aiChatStore.getChat('t1').run).toBeNull();
      expect(panel.runAll).not.toHaveBeenCalled();
    });

    it('clears an older "not run" notice when the next reply arrives', async () => {
      await pendingDelete();
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const sending = aiChatStore.send('t1', 'another', { getContext: context });
      notRun();
      resolve(answer('no query this time'));
      await sending;
      expect(aiChatStore.getChat('t1').run).toBeNull();
    });

    it('executes nothing when auto-run is off', async () => {
      const panel = attachPanel();
      aiChatStore.setAutoInsert('t1', true);
      await suggest('db.users.find({})');
      await suggest(DELETE);
      expect(panel.runAll).not.toHaveBeenCalled();
      expect(aiChatStore.getChat('t1').run).toBeNull();
    });

    it('holds a write until Run, then runs it once', async () => {
      const panel = await pendingDelete();
      expect(panel.runAll).not.toHaveBeenCalled();
      aiChatStore.confirmRun('t1');
      aiChatStore.confirmRun('t1');
      expect(panel.runAll).toHaveBeenCalledTimes(1);
      expect(aiChatStore.getChat('t1').run).toBeNull();
    });

    it('leaves a declined query in the editor, not run', async () => {
      const panel = await pendingDelete();
      aiChatStore.declineRun('t1');
      aiChatStore.confirmRun('t1');
      expect(panel.runAll).not.toHaveBeenCalled();
      expect(panel.text).toBe(DELETE);
      notRun();
    });

    it('does not run, or offer to run, while the tab already has a run in progress', async () => {
      const panel = attachPanel();
      panel.running = true;
      aiChatStore.setAutoRun('t1', true);
      for (const query of ['db.users.find({})', DELETE]) {
        await suggest(query);
        expect(aiChatStore.getChat('t1').run).toMatchObject({ status: 'not-run' });
      }
      expect(panel.runAll).not.toHaveBeenCalled();
    });

    it('says nothing about running when nothing was pending', async () => {
      aiChat.mockResolvedValue(answer('no query'));
      aiChatStore.setLevel('t1', 2);
      await aiChatStore.send('t1', 'a', { getContext: context });
      await aiChatStore.send('t1', 'b', { getContext: context });
      expect(aiChatStore.getChat('t1').run).toBeNull();
      aiChatStore.setLevel('t1', 1);
      expect(aiChatStore.getChat('t1').run).toBeNull();
      aiChatStore.newChat('t1');
      expect(aiChatStore.getChat('t1').run).toBeNull();
    });

    it('neither runs nor offers a queued insert', async () => {
      aiChatStore.setAutoRun('t1', true);
      await suggest(DELETE);
      expect(aiChatStore.getChat('t1').error).toBeNull();
      const panel = attachPanel();
      expect(aiChatStore.takePendingInsert('t1')).toBe(DELETE);
      expect(aiChatStore.getChat('t1').run).toBeNull();
      expect(panel.runAll).not.toHaveBeenCalled();
    });

    it('applies the reply to the panel shown when it arrives', async () => {
      const first = attachPanel();
      aiChatStore.setAutoRun('t1', true);
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const sending = aiChatStore.send('t1', 'q', { getContext: context });
      detachers.pop()!();
      const second = attachPanel();
      resolve(answer(tagged('db.users.find({})')));
      await sending;
      expect(first.insert).not.toHaveBeenCalled();
      expect(second.runAll).toHaveBeenCalledTimes(1);
    });

    it('withdraws the confirmation when the editor text changes', async () => {
      await pendingDelete();
      aiChatStore.editorChanged('t1', DELETE);
      expect(aiChatStore.getChat('t1').run?.status).toBe('confirm');
      aiChatStore.editorChanged('t1', `${DELETE} `);
      notRun();
    });

    it('will not run text other than what was asked about', async () => {
      const panel = await pendingDelete();
      panel.text = 'db.orders.deleteMany({})';
      aiChatStore.confirmRun('t1');
      expect(panel.runAll).not.toHaveBeenCalled();
      notRun();
    });

    it('withdraws the confirmation when a new message is sent', async () => {
      await pendingDelete();
      aiChat.mockReturnValueOnce(new Promise(() => {}));
      void aiChatStore.send('t1', 'another', { getContext: context });
      notRun();
    });

    it('withdraws the confirmation on New chat', async () => {
      await pendingDelete();
      aiChatStore.newChat('t1');
      expect(aiChatStore.getChat('t1').messages).toHaveLength(0);
      notRun();
    });

    it('withdraws the confirmation when lowering the level clears the conversation', async () => {
      aiChatStore.setLevel('t1', 2);
      await pendingDelete();
      aiChatStore.setLevel('t1', 1);
      notRun();
    });

    it.each([
      ['Auto-run', () => aiChatStore.setAutoRun('t1', false)],
      ['Auto-insert', () => aiChatStore.setAutoInsert('t1', false)],
    ])('withdraws the confirmation when %s is turned off', async (_name, turnOff) => {
      await pendingDelete();
      turnOff();
      notRun();
    });

    it('ties the two toggles together', () => {
      aiChatStore.setAutoRun('t1', true);
      expect(aiChatStore.getChat('t1')).toMatchObject({ autoInsert: true, autoRun: true });
      aiChatStore.setAutoRun('t1', false);
      expect(aiChatStore.getChat('t1')).toMatchObject({ autoInsert: true, autoRun: false });
      aiChatStore.setAutoRun('t1', true);
      aiChatStore.setAutoInsert('t1', false);
      expect(aiChatStore.getChat('t1')).toMatchObject({ autoInsert: false, autoRun: false });
    });

    it('ties the two defaults together', () => {
      settingsStore.setAiAutoRun(true);
      expect(settingsStore.aiAutoInsert).toBe(true);
      expect(aiChatStore.getChat('t1').autoRun).toBe(true);
      settingsStore.setAiAutoInsert(false);
      expect(settingsStore.aiAutoRun).toBe(false);
    });
  });

  describe('defaults', () => {
    it('a chat takes the defaults when it starts', () => {
      settingsStore.setAiDefaultLevel(3);
      settingsStore.setAiAutoInsert(true);
      expect(aiChatStore.getChat('t1')).toMatchObject({ level: 3, autoInsert: true });
    });

    it('New chat fixes the defaults of that moment', () => {
      settingsStore.setAiDefaultLevel(2);
      aiChatStore.newChat('t1');
      settingsStore.setAiDefaultLevel(3);
      expect(aiChatStore.getChat('t1').level).toBe(2);
    });

    it('a chat that was only looked at follows a changed default', () => {
      expect(aiChatStore.getChat('t1').level).toBe(1);
      settingsStore.setAiDefaultLevel(2);
      expect(aiChatStore.getChat('t1').level).toBe(2);
    });

    it('changing a default does not alter a chat that has messages', async () => {
      aiChat.mockResolvedValue(answer('hi'));
      await aiChatStore.send('t1', 'hello', { getContext: context });
      settingsStore.setAiDefaultLevel(3);
      settingsStore.setAiAutoInsert(true);
      expect(aiChatStore.getChat('t1')).toMatchObject({ level: 1, autoInsert: false });
      expect(aiChatStore.getChat('t2')).toMatchObject({ level: 3, autoInsert: true });
    });
  });

  describe('new chat', () => {
    it('clears the conversation and error, and returns to the defaults', async () => {
      aiChat.mockResolvedValueOnce(answer('hi')).mockRejectedValueOnce(new Error('boom'));
      aiChatStore.setLevel('t1', 3);
      aiChatStore.setAutoInsert('t1', true);
      await aiChatStore.send('t1', 'a', { getContext: context });
      await aiChatStore.send('t1', 'b', { getContext: context });
      settingsStore.setAiDefaultLevel(2);

      aiChatStore.newChat('t1');

      expect(aiChatStore.getChat('t1')).toMatchObject({
        level: 2,
        autoInsert: false,
        messages: [],
        error: null,
      });
    });

    it('cancels a request in flight and drops its reply without an error', async () => {
      let resolve!: (reply: ReturnType<typeof answer>) => void;
      aiChat.mockReturnValueOnce(new Promise((r) => (resolve = r)));
      const onAutoInsert = vi.fn();
      aiChatStore.setAutoInsert('t1', true);
      const sending = aiChatStore.send('t1', 'a', withInsert(onAutoInsert));

      aiChatStore.newChat('t1');
      expect(api.cancelAiChat).toHaveBeenCalled();
      resolve(answer('<dgrid-query>db.a.find()</dgrid-query>'));
      await sending;

      expect(aiChatStore.getChat('t1')).toMatchObject({
        messages: [],
        pendingQuestion: null,
        error: null,
      });
      expect(onAutoInsert).not.toHaveBeenCalled();
    });

    it('drops a queued insert', async () => {
      settingsStore.setAiAutoInsert(true);
      aiChat.mockResolvedValue(answer('<dgrid-query>db.a.find()</dgrid-query>'));
      await aiChatStore.send('t1', 'q', { getContext: context });

      aiChatStore.newChat('t1');

      expect(aiChatStore.takePendingInsert('t1')).toBeNull();
    });
  });

  it('discards a tab’s conversation', async () => {
    aiChat.mockResolvedValue(answer('hi'));
    await aiChatStore.send('t1', 'hello', { getContext: context });
    aiChatStore.discard('t1');
    expect(aiChatStore.getChat('t1').messages).toHaveLength(0);
  });

  describe('tool calls', () => {
    const connected = () => ({ ...context(), connectionId: 'c1' });
    const call = { id: 1, name: 'list_databases', arguments: '{}', ok: true, result: '[]' };

    /** A send that reports a started and finished call, then waits to be settled. */
    function sendWithCall(level: 1 | 2 | 3 = 2) {
      aiChatStore.setLevel('t1', level);
      let resolve!: (response: Awaited<ReturnType<typeof api.aiChat>>) => void;
      let reject!: (error: unknown) => void;
      let emit!: NonNullable<Parameters<typeof api.aiChat>[1]>;
      aiChat.mockImplementationOnce((_request, onEvent) => {
        emit = onEvent!;
        return new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
      });
      const done = aiChatStore.send('t1', 'look', { getContext: connected });
      emit({ type: 'toolStart', id: 1, name: 'list_databases', arguments: '{}' });
      return { done, emit, resolve, reject };
    }

    it.each([2, 3] as const)('offers the connection’s tools at Level %i', async (level) => {
      aiChatStore.setLevel('t1', level);
      aiChat.mockResolvedValue(answer('ok'));
      await aiChatStore.send('t1', 'q', { getContext: connected });
      expect(aiChat.mock.calls[0][0].toolScope).toEqual({
        connectionId: 'c1',
        errorMessages: level === 3,
      });
    });

    it('offers no tools at Level 1', async () => {
      aiChat.mockResolvedValue(answer('ok'));
      await aiChatStore.send('t1', 'q', { getContext: connected });
      expect(aiChat.mock.calls[0][0].toolScope).toBeUndefined();
    });

    it('shows a call as it happens and keeps it with the reply', async () => {
      const { done, emit, resolve } = sendWithCall();
      expect(aiChatStore.getChat('t1').toolCalls).toEqual([{ ...call, ok: null, result: null }]);
      emit({ type: 'toolEnd', id: 1, ok: true, result: '[]' });
      expect(aiChatStore.getChat('t1').toolCalls).toEqual([call]);

      resolve({ reply: 'done', toolCalls: [call], toolsUnavailable: false });
      await done;

      const chat = aiChatStore.getChat('t1');
      expect(chat.toolCalls).toEqual([]);
      expect(chat.messages[1].toolCalls).toEqual([call]);
    });

    it('sends only the conversation text afterwards', async () => {
      const { done, resolve } = sendWithCall();
      const result = 'TOOL-RESULT-MARKER';
      resolve({ reply: 'done', toolCalls: [{ ...call, result }], toolsUnavailable: false });
      await done;
      aiChat.mockResolvedValue(answer('ok'));

      await aiChatStore.send('t1', 'again', { getContext: connected });

      const sent = JSON.stringify(aiChat.mock.calls.at(-1)![0].messages);
      expect(sent).toContain('done');
      expect(sent).not.toContain(result);
      expect(sent).not.toContain('list_databases');
    });

    it.each(['failed', 'cancelled'])('keeps the calls of a %s send until the next', async (how) => {
      const { done, emit, reject } = sendWithCall();
      if (how === 'cancelled') aiChatStore.cancel('t1');
      reject(new Error('boom'));
      await done;
      // A result can arrive after the send has ended.
      emit({ type: 'toolEnd', id: 1, ok: true, result: '[]' });

      expect(aiChatStore.getChat('t1').error).toBeTruthy();
      expect(aiChatStore.getChat('t1').toolCalls).toEqual([call]);

      aiChat.mockResolvedValue(answer('ok'));
      await aiChatStore.send('t1', 'again', { getContext: connected });
      expect(aiChatStore.getChat('t1').toolCalls).toEqual([]);
    });

    it.each([
      ['New chat', () => aiChatStore.newChat('t1')],
      ['lowering the level', () => aiChatStore.setLevel('t1', 1)],
    ])('%s clears them and ignores late events', async (_name, clear) => {
      const { done, emit, reject } = sendWithCall();
      clear();
      emit({ type: 'toolEnd', id: 1, ok: true, result: '[]' });
      emit({ type: 'toolStart', id: 2, name: 'get_fields', arguments: '{}' });
      reject(new Error('boom'));
      await done;

      expect(aiChatStore.getChat('t1').toolCalls).toEqual([]);
    });

    it('finishes only the call that ended', async () => {
      const { emit, reject, done } = sendWithCall();
      emit({ type: 'toolStart', id: 2, name: 'get_fields', arguments: '{}' });
      emit({ type: 'toolEnd', id: 2, ok: false, result: 'no' });

      expect(aiChatStore.getChat('t1').toolCalls.map((c) => c.ok)).toEqual([null, false]);
      reject(new Error('boom'));
      await done;
    });

    it('shows at once that tools are unavailable', async () => {
      const { emit, reject, done } = sendWithCall();
      emit({ type: 'toolsUnavailable' });

      expect(aiChatStore.getChat('t1').toolsUnavailable).toBe(true);
      reject(new Error('boom'));
      await done;
    });

    it('ignores events that arrive after the reply', async () => {
      const { emit, resolve, done } = sendWithCall();
      resolve(answer('done'));
      await done;

      emit({ type: 'toolStart', id: 2, name: 'get_fields', arguments: '{}' });

      expect(aiChatStore.getChat('t1').toolCalls).toEqual([]);
    });

    it('clears the last send’s calls as soon as the next one starts', async () => {
      const first = sendWithCall();
      first.reject(new Error('boom'));
      await first.done;
      aiChat.mockReturnValueOnce(new Promise(() => {}));

      void aiChatStore.send('t1', 'again', { getContext: connected });

      expect(aiChatStore.getChat('t1').toolCalls).toEqual([]);
    });

    it('notes that tools are unavailable, and offers them again next time', async () => {
      aiChatStore.setLevel('t1', 2);
      aiChat.mockResolvedValue({ reply: 'ok', toolCalls: [], toolsUnavailable: true });

      await aiChatStore.send('t1', 'q', { getContext: connected });
      await aiChatStore.send('t1', 'q2', { getContext: connected });

      expect(aiChatStore.getChat('t1').messages[1].toolsUnavailable).toBe(true);
      expect(aiChat.mock.calls[1][0].toolScope).toEqual({
        connectionId: 'c1',
        errorMessages: false,
      });
    });
  });

  describe('with a local agent', () => {
    beforeEach(() => {
      settingsStore.setAiProvider('agent');
      settingsStore.setAiAgent('claude');
    });

    afterEach(() => {
      settingsStore.setAiProvider('api');
      settingsStore.setAiAgent('');
    });

    it('sends the agent choice and no provider URL or model', async () => {
      aiChat.mockResolvedValue(answer('hi'));

      await aiChatStore.send('t1', 'Which users?', { getContext: context });

      const request = aiChat.mock.calls.at(-1)![0];
      expect(request.agent).toEqual({ kind: 'known', id: 'claude' });
      expect(request.baseUrl).toBe('');
      expect(request.model).toBe('');
    });

    it('cancelAll stops every question in flight', async () => {
      aiChat.mockReturnValue(new Promise(() => {}));
      void aiChatStore.send('t1', 'one', { getContext: context });
      void aiChatStore.send('t2', 'two', { getContext: context });

      aiChatStore.cancelAll();

      expect(api.cancelAiChat).toHaveBeenCalledTimes(2);
      expect(aiChatStore.getChat('t1').error).toBe('Request cancelled');
      expect(aiChatStore.getChat('t2').pendingQuestion).toBeNull();
    });
  });
});
