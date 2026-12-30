// The stores withdraw a pending auto-run confirmation when the tab moves on.
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  ConnectCancelledError: class ConnectCancelledError extends Error {},
  QueryCancelledError: class QueryCancelledError extends Error {},
  AiChatCancelledError: class AiChatCancelledError extends Error {},
  aiChat: vi.fn().mockResolvedValue({
    reply: '<dgrid-query>db.users.deleteMany({})</dgrid-query>',
    toolCalls: [],
    toolsUnavailable: false,
  }),
  cancelAiChat: vi.fn().mockResolvedValue(undefined),
  cancelQuery: vi.fn().mockResolvedValue(undefined),
  updateConnection: vi.fn().mockResolvedValue({ id: 'c1', name: 'elsewhere' }),
  executeQuery: vi.fn().mockResolvedValue({
    documents: [],
    page: 1,
    pageSize: 50,
    hasMore: false,
    executionTimeMs: 1,
  }),
}));

import * as api from '../api/client';
import { aiChatStore } from '../stores/aiChat.svelte';
import { appStore } from '../stores/app.svelte';
import { queryStore } from '../stores/query.svelte';
import { settingsStore } from '../stores/settings.svelte';

const DELETE = 'db.users.deleteMany({})';

describe('a pending auto-run confirmation', () => {
  let tabId: string;

  beforeEach(async () => {
    settingsStore.setAiBaseUrl('http://localhost:11434/v1');
    settingsStore.setAiProvider('api');
    settingsStore.setAiModel('m');
    tabId = appStore.createTab('c1', 'shop').id;
    aiChatStore.attachPanel(tabId, {
      insert: (query) => {
        queryStore.setQueryText(tabId, query);
        return true;
      },
      getText: () => queryStore.getQueryText(tabId),
      isRunning: () => queryStore.isRunning(tabId),
      runAll: vi.fn(),
    });
    aiChatStore.setAutoRun(tabId, true);
    await aiChatStore.send(tabId, 'q', { getContext: () => ({ queryText: '' }) });
    expect(aiChatStore.getChat(tabId).run?.status).toBe('confirm');
  });

  const expectWithdrawn = () =>
    expect(aiChatStore.getChat(tabId).run).toEqual({ status: 'not-run' });

  it('is withdrawn when the editor text changes', () => {
    queryStore.setQueryText(tabId, 'db.users.find()');
    expectWithdrawn();
  });

  it('is withdrawn when the user runs a query', async () => {
    await queryStore.executeQuery(tabId, 'c1', 'shop', DELETE);
    expectWithdrawn();
  });

  it('is withdrawn when the user runs several queries', async () => {
    const slice = { text: 'db.a.find()', startLine: 0, endLine: 0, startOffset: 0, endOffset: 11 };
    await queryStore.executeQueries(tabId, 'c1', 'shop', [slice, slice]);
    expectWithdrawn();
  });

  it.each([{ database: 'other' }, { connectionId: 'c2' }])(
    'is withdrawn when the tab moves to %o',
    (update) => {
      appStore.updateTab(tabId, update);
      expectWithdrawn();
    }
  );

  it("is withdrawn when the tab's connection is edited", async () => {
    await appStore.updateConnection('c1', { name: 'elsewhere' });
    expectWithdrawn();
  });

  it('is withdrawn when the user pages through multi-query results', async () => {
    const slice = { text: 'db.a.find()', startLine: 0, endLine: 0, startOffset: 0, endOffset: 11 };
    await queryStore.executeQueries(tabId, 'c1', 'shop', [slice, slice]);
    await aiChatStore.send(tabId, 'again', { getContext: () => ({ queryText: '' }) });
    expect(aiChatStore.getChat(tabId).run?.status).toBe('confirm');

    await queryStore.loadPage(tabId, 'c1', 'shop', 'db.a.find()', 2, 50, false, 1);
    expectWithdrawn();
  });

  it('is not offered while a page load without a spinner is in flight', async () => {
    aiChatStore.declineRun(tabId);
    let finish!: () => void;
    vi.mocked(api.executeQuery).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () =>
          resolve({ documents: [], page: 1, pageSize: 50, hasMore: false, executionTimeMs: 1 });
      })
    );
    const loading = queryStore.executeQuery(tabId, 'c1', 'shop', DELETE, 1, 50, true);

    await aiChatStore.send(tabId, 'again', { getContext: () => ({ queryText: '' }) });

    expect(aiChatStore.getChat(tabId).run).toMatchObject({ status: 'not-run' });
    finish();
    await loading;
  });

  it('counts the tab as running while any result tab is still loading a page', async () => {
    const slice = { text: 'db.a.find()', startLine: 0, endLine: 0, startOffset: 0, endOffset: 11 };
    await queryStore.executeQueries(tabId, 'c1', 'shop', [slice, slice]);
    let finish!: () => void;
    vi.mocked(api.executeQuery).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () =>
          resolve({ documents: [], page: 2, pageSize: 50, hasMore: false, executionTimeMs: 1 });
      })
    );
    const slow = queryStore.loadPage(tabId, 'c1', 'shop', 'db.a.find()', 2, 50, false, 0);
    await queryStore.loadPage(tabId, 'c1', 'shop', 'db.a.find()', 2, 50, false, 1);

    expect(queryStore.isRunning(tabId)).toBe(true);
    finish();
    await slow;
    expect(queryStore.isRunning(tabId)).toBe(false);
  });

  it.each([
    ['database', () => appStore.updateTab(tabId, { database: 'other' })],
    ['connection settings', () => appStore.updateConnection('c1', { name: 'elsewhere' })],
  ])('is not offered when the %s changed while waiting for the reply', async (_what, change) => {
    let resolve!: (response: Awaited<ReturnType<typeof api.aiChat>>) => void;
    vi.mocked(api.aiChat).mockReturnValueOnce(new Promise((r) => (resolve = r)));
    const sending = aiChatStore.send(tabId, 'again', { getContext: () => ({ queryText: '' }) });
    await change();
    resolve({
      reply: '<dgrid-query>db.users.find()</dgrid-query>',
      toolCalls: [],
      toolsUnavailable: false,
    });
    await sending;

    expect(queryStore.getQueryText(tabId)).toBe('db.users.find()');
    expect(aiChatStore.getChat(tabId).run).toMatchObject({
      status: 'not-run',
      reason: expect.stringContaining('changed while waiting'),
    });
  });

  it('survives a title change', () => {
    appStore.updateTab(tabId, { title: 'x', database: 'shop' });
    expect(aiChatStore.getChat(tabId).run?.status).toBe('confirm');
  });
});
