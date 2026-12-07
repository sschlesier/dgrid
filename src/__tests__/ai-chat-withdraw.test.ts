// The stores withdraw a pending auto-run confirmation when the tab moves on.
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {},
  ConnectCancelledError: class ConnectCancelledError extends Error {},
  QueryCancelledError: class QueryCancelledError extends Error {},
  AiChatCancelledError: class AiChatCancelledError extends Error {},
  aiChat: vi.fn().mockResolvedValue('<dgrid-query>db.users.deleteMany({})</dgrid-query>'),
  cancelAiChat: vi.fn().mockResolvedValue(undefined),
  cancelQuery: vi.fn().mockResolvedValue(undefined),
  executeQuery: vi.fn().mockResolvedValue({
    documents: [],
    page: 1,
    pageSize: 50,
    hasMore: false,
    executionTimeMs: 1,
  }),
}));

import { aiChatStore } from '../stores/aiChat.svelte';
import { appStore } from '../stores/app.svelte';
import { queryStore } from '../stores/query.svelte';
import { settingsStore } from '../stores/settings.svelte';

const DELETE = 'db.users.deleteMany({})';

describe('a pending auto-run confirmation', () => {
  let tabId: string;

  beforeEach(async () => {
    settingsStore.setAiBaseUrl('http://localhost:11434/v1');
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

  it('survives a title change', () => {
    appStore.updateTab(tabId, { title: 'x', database: 'shop' });
    expect(aiChatStore.getChat(tabId).run?.status).toBe('confirm');
  });
});
