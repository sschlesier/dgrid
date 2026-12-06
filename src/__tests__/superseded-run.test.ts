import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as api from '../api/client';
import type { ExecuteQueryResponse } from '../lib/contracts';
import type { QuerySlice } from '../lib/querySplitter';
import { queryStore } from '../stores/query.svelte';

const TAB = 'superseded-tab';

const response = (name: string) =>
  ({ documents: [{ name }], executionTimeMs: 1 }) as unknown as ExecuteQueryResponse;

const slices = (...texts: string[]) => texts.map((text) => ({ text }) as QuerySlice);

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const lostConnection = () =>
  Object.assign(new api.ApiError(500, 'InvokeError', 'connection lost'), { isConnected: false });

describe('a run replaced by a newer run on the same tab', () => {
  let calls: {
    query: string;
    resolve: (value: ExecuteQueryResponse) => void;
    reject: (error: Error) => void;
  }[];
  let cancel: ReturnType<typeof vi.fn<typeof api.cancelQuery>>;
  let onLost: ReturnType<typeof vi.fn<(event: Event) => void>>;

  beforeEach(() => {
    calls = [];
    vi.spyOn(api, 'executeQuery').mockImplementation(
      (_id, request) =>
        new Promise((resolve, reject) => calls.push({ query: request.query, resolve, reject }))
    );
    cancel = vi.fn<typeof api.cancelQuery>().mockResolvedValue(undefined as never);
    vi.spyOn(api, 'cancelQuery').mockImplementation(cancel);
    onLost = vi.fn<(event: Event) => void>();
    window.addEventListener('dgrid:connection-lost', onLost);
    queryStore.clearHistory();
  });

  afterEach(() => {
    queryStore.cleanupTab(TAB);
    window.removeEventListener('dgrid:connection-lost', onLost);
    vi.restoreAllMocks();
  });

  const run = (query: string) => queryStore.executeQuery(TAB, 'conn', 'db', query);
  const runAll = (...queries: string[]) =>
    queryStore.executeQueries(TAB, 'conn', 'db', slices(...queries));

  it('leaves the newer run running and cancellable when it ends as cancelled', async () => {
    const first = run('A');
    void run('B');

    calls[0].reject(new api.QueryCancelledError());
    await first;
    cancel.mockClear();

    expect(queryStore.getIsExecuting(TAB)).toBe(true);
    queryStore.cancelQuery(TAB);
    expect(cancel).toHaveBeenCalledWith(TAB);
  });

  it('does not overwrite the newer result with a late one, but records it in history', async () => {
    const first = run('A');
    const second = run('B');

    calls[1].resolve(response('B'));
    await second;
    calls[0].resolve(response('A'));

    expect(await first).toBeNull();
    expect(queryStore.getResults(TAB)).toEqual(response('B'));
    expect(queryStore.history.map((h) => h.query)).toContain('A');
  });

  it('reports a lost connection without showing its error on the tab', async () => {
    const first = run('A');
    void run('B');

    calls[0].reject(lostConnection());
    await first;

    expect(onLost).toHaveBeenCalledOnce();
    expect(queryStore.getError(TAB)).toBeNull();
    expect(queryStore.getIsExecuting(TAB)).toBe(true);
  });

  it('sends no further queries from a replaced Run All', async () => {
    const first = runAll('A1', 'A2');
    void run('B');

    calls[0].resolve(response('A1'));
    await first;

    expect(calls.map((c) => c.query)).toEqual(['A1', 'B']);
    expect(queryStore.getIsExecuting(TAB)).toBe(true);
  });

  it.each([
    ['result', (i: number) => calls[i].resolve(response('A1'))],
    ['error', (i: number) => calls[i].reject(new Error('boom'))],
    ['cancellation', (i: number) => calls[i].reject(new api.QueryCancelledError())],
  ])('leaves a newer Run All untouched by a late %s', async (_kind, finish) => {
    const first = runAll('A1', 'A2');
    void runAll('B1', 'B2');

    finish(0);
    await first;

    expect(queryStore.getSubResults(TAB)[0]).toMatchObject({
      query: 'B1',
      result: null,
      error: null,
      isExecuting: true,
    });
    expect(calls.map((c) => c.query)).toEqual(['A1', 'B1']);
  });

  it('reports a lost connection from a replaced Run All', async () => {
    const first = runAll('A1', 'A2');
    void run('B');

    calls[0].reject(lostConnection());
    await first;

    expect(onLost).toHaveBeenCalledOnce();
  });

  it.each([
    ['result', () => calls[2].resolve(response('late page'))],
    ['error', () => calls[2].reject(new Error('boom'))],
  ])('ignores a late page %s from the run it replaced', async (_kind, finish) => {
    const first = runAll('A1', 'A2');
    calls[0].resolve(response('A1'));
    await settle();
    calls[1].resolve(response('A2'));
    await first;
    const page = queryStore.loadPage(TAB, 'conn', 'db', 'A1', 2, 50, false, 0);
    void runAll('B1', 'B2');

    finish();

    expect(await page).toBeNull();
    expect(queryStore.getSubResults(TAB)[0]).toMatchObject({
      query: 'B1',
      result: null,
      error: null,
      isExecuting: true,
    });
    cancel.mockClear();
    queryStore.cancelQuery(TAB);
    expect(cancel).toHaveBeenCalledWith(TAB);
  });

  it('stores nothing for a tab closed while it was running', async () => {
    const first = run('A');
    queryStore.cleanupTab(TAB);

    calls[0].resolve(response('A'));
    await first;

    expect(queryStore.getResults(TAB)).toBeNull();
  });
});
