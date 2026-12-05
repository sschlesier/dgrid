import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../api/client', () => ({
  executeQuery: vi.fn(),
  executeShell: vi.fn(),
  cancelQuery: vi.fn().mockResolvedValue(undefined),
  QueryCancelledError: class extends Error {
    serverWarning: string | null;
    constructor(serverWarning: string | null = null) {
      super('Query was cancelled');
      this.name = 'QueryCancelledError';
      this.serverWarning = serverWarning;
    }
  },
  ApiError: class extends Error {
    isConnected?: boolean;
  },
}));

import * as api from '../api/client';
import { queryStore, shellResultLabel } from '../stores/query.svelte';

const mockedApi = api as unknown as {
  executeQuery: ReturnType<typeof vi.fn>;
  executeShell: ReturnType<typeof vi.fn>;
  cancelQuery: ReturnType<typeof vi.fn>;
};

const SCRIPT = 'const n = 2; db.users.find({}); n * 3';

function shellResponse(overrides = {}) {
  return {
    results: [
      { index: 0, kind: 'cursor', documents: [{ _id: '1', name: 'Alice' }], truncated: false },
      { index: 1, kind: 'value', documents: [{ value: 6 }], truncated: false },
    ],
    output: '',
    executionTimeMs: 12,
    ...overrides,
  };
}

describe('queryStore.executeShell', () => {
  beforeEach(() => {
    queryStore.results = new Map();
    queryStore.errors = new Map();
    queryStore.subResults = new Map();
    queryStore.activeResultIndex = new Map();
    queryStore.isExecuting = new Map();
    queryStore.readOnlyTabs = new Set();
    queryStore.emptyShellTabs = new Set();
    vi.clearAllMocks();
  });

  it('sends the instrumented script, database and tab id', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse());

    await queryStore.executeShell('tab1', 'conn1', 'testdb', SCRIPT);

    expect(mockedApi.executeShell).toHaveBeenCalledTimes(1);
    const [connectionId, request] = mockedApi.executeShell.mock.calls[0];
    expect(connectionId).toBe('conn1');
    expect(request.database).toBe('testdb');
    expect(request.tabId).toBe('tab1');
    expect(request.script).toContain('__dgrid.result(0, (db.users.find({})))');
    expect(request.script).toContain('__dgrid.result(1, (n * 3))');
  });

  it('creates one sub-result per statement, labelled from its text', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse());

    await queryStore.executeShell('tab1', 'conn1', 'testdb', SCRIPT);

    const subs = queryStore.getSubResults('tab1');
    expect(subs.map((s) => s.label)).toEqual(['db.users.find({})', 'n * 3']);
    expect(subs.map((s) => s.title)).toEqual(['db.users.find({})', 'n * 3']);
    expect(subs[0].result?.documents).toEqual([{ _id: '1', name: 'Alice' }]);
    expect(subs[1].result?.documents).toEqual([{ value: 6 }]);
    expect(subs[1].result?.hasMore).toBe(false);
    expect(subs[1].result?.executionTimeMs).toBe(12);
  });

  it('labels each result from the statement its index names, even with gaps', async () => {
    mockedApi.executeShell.mockResolvedValue(
      shellResponse({
        results: [
          { index: 0, kind: 'value', documents: [{ value: 1 }], truncated: false },
          { index: 2, kind: 'value', documents: [{ value: 3 }], truncated: false },
        ],
      })
    );

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'a(); b(); c()');

    expect(queryStore.getSubResults('tab1').map((s) => s.label)).toEqual(['a()', 'c()']);
  });

  it('cancels the previous run when a new one starts on the same tab', async () => {
    mockedApi.executeShell.mockReturnValueOnce(new Promise(() => {}));
    void queryStore.executeShell('tab1', 'conn1', 'testdb', 'sleep(10000)');
    mockedApi.executeShell.mockResolvedValue(shellResponse());

    await queryStore.executeShell('tab1', 'conn1', 'testdb', SCRIPT);

    expect(mockedApi.cancelQuery).toHaveBeenCalledWith('tab1');
  });

  it('clearResults drops the read-only flag', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse());
    await queryStore.executeShell('tab1', 'conn1', 'testdb', SCRIPT);

    queryStore.clearResults('tab1');

    expect(queryStore.isReadOnly('tab1')).toBe(false);
  });

  it('marks the results read-only', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse());

    await queryStore.executeShell('tab1', 'conn1', 'testdb', SCRIPT);

    expect(queryStore.isReadOnly('tab1')).toBe(true);
  });

  it('shows a single result without sub-results, still read-only', async () => {
    mockedApi.executeShell.mockResolvedValue(
      shellResponse({ results: [shellResponse().results[0]] })
    );

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'db.users.find({})');

    expect(queryStore.getSubResults('tab1')).toEqual([]);
    expect(queryStore.getResults('tab1')?.documents).toHaveLength(1);
    expect(queryStore.isReadOnly('tab1')).toBe(true);
  });

  it('shows the error message and no results when the script throws', async () => {
    mockedApi.executeShell.mockResolvedValue(
      shellResponse({ results: [], error: { message: 'boom is not defined' } })
    );

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'boom()');

    expect(queryStore.getError('tab1')).toBe('boom is not defined');
    expect(queryStore.getResults('tab1')).toBe(null);
    expect(queryStore.getSubResults('tab1')).toEqual([]);
  });

  it('flags a finished script that reported nothing', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse({ results: [] }));

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'const a = 1;');

    expect(queryStore.isShellEmpty('tab1')).toBe(true);
    expect(queryStore.getError('tab1')).toBe(null);
  });

  it('shows the backend message when mongosh is missing', async () => {
    mockedApi.executeShell.mockRejectedValue(
      new Error('mongosh was not found on PATH. Install mongosh to run scripts.')
    );

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'db.users.find({})');

    expect(queryStore.getError('tab1')).toBe(
      'mongosh was not found on PATH. Install mongosh to run scripts.'
    );
    expect(queryStore.getIsExecuting('tab1')).toBe(false);
  });

  it('returns to idle with no error when the run is cancelled', async () => {
    mockedApi.executeShell.mockRejectedValue(new api.QueryCancelledError());

    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'sleep(5000)');

    expect(queryStore.getIsExecuting('tab1')).toBe(false);
    expect(queryStore.getError('tab1')).toBe(null);
    expect(queryStore.getResults('tab1')).toBe(null);
  });

  it('clears the read-only flag and the empty notice when a query runs', async () => {
    mockedApi.executeShell.mockResolvedValue(shellResponse({ results: [] }));
    await queryStore.executeShell('tab1', 'conn1', 'testdb', 'const a = 1;');
    mockedApi.executeQuery.mockResolvedValue({
      documents: [{ _id: '1' }],
      page: 1,
      pageSize: 50,
      hasMore: false,
      executionTimeMs: 1,
    });

    await queryStore.executeQuery('tab1', 'conn1', 'testdb', 'db.users.find({})');

    expect(queryStore.isReadOnly('tab1')).toBe(false);
    expect(queryStore.isShellEmpty('tab1')).toBe(false);
  });
});

describe('shellResultLabel', () => {
  it('keeps a short single-line statement as is', () => {
    expect(shellResultLabel('n * 3')).toBe('n * 3');
  });

  it('cuts a long first line to 30 characters with an ellipsis', () => {
    const label = shellResultLabel('db.users.find({ name: "a very long name here" })');
    expect(label).toBe('db.users.find({ name: "a very …');
    expect(label).toHaveLength(31);
  });

  it('uses only the first line of a multi-line statement', () => {
    expect(shellResultLabel('db.users\n  .find({})')).toBe('db.users…');
  });
});

describe('a run that is superseded', () => {
  const runners = {
    shell: (tab: string) => queryStore.executeShell(tab, 'c', 'db', 'n'),
    query: (tab: string) => queryStore.executeQuery(tab, 'c', 'db', 'db.a.find({})'),
    'multi-query': (tab: string) =>
      queryStore.executeQueries(
        tab,
        'c',
        'db',
        ['db.a.find({})', 'db.b.find({})'].map((text) => ({
          text,
          startLine: 0,
          endLine: 0,
          startOffset: 0,
          endOffset: 0,
        }))
      ),
  };

  function deferred() {
    const calls: { resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
    const call = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
    mockedApi.executeShell.mockImplementation(call);
    mockedApi.executeQuery.mockImplementation(call);
    return calls;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe.each(Object.entries(runners))('%s run', (name, first) => {
    it.each(['cancelled', 'answered', 'failed'])(
      'leaves the newer run cancellable after it is %s',
      async (outcome) => {
        const calls = deferred();
        const tab = `superseded-${name}-${outcome}`;
        const older = first(tab);
        const newer = runners.shell(tab);

        if (outcome === 'cancelled') calls[0].reject(new api.QueryCancelledError());
        else if (outcome === 'failed') calls[0].reject(new Error('old failure'));
        else calls[0].resolve(shellResponse());
        await older;

        expect(calls).toHaveLength(2);
        expect(queryStore.getIsExecuting(tab)).toBe(true);
        expect(queryStore.getError(tab)).toBeNull();
        expect(queryStore.getResults(tab)).toBeNull();

        mockedApi.cancelQuery.mockClear();
        queryStore.cancelQuery(tab);
        expect(mockedApi.cancelQuery).toHaveBeenCalledWith(tab);

        calls[1].reject(new api.QueryCancelledError());
        await newer;
        expect(queryStore.getIsExecuting(tab)).toBe(false);
      }
    );
  });

  it('keeps a newer run cancellable when an older page load settles', async () => {
    const calls = deferred();
    const tab = 'superseded-page';
    queryStore.subResults = new Map([
      [
        tab,
        [0, 1].map((index) => ({
          index,
          query: 'q',
          result: null,
          error: null,
          isExecuting: false,
        })),
      ],
    ]);
    const older = queryStore.loadPage(tab, 'c', 'db', 'q', 2, 50, false, 0);
    const newer = runners.shell(tab);

    calls[0].reject(new api.QueryCancelledError());
    await older;
    mockedApi.cancelQuery.mockClear();
    queryStore.cancelQuery(tab);

    expect(mockedApi.cancelQuery).toHaveBeenCalledWith(tab);
    calls[1].reject(new api.QueryCancelledError());
    await newer;
  });

  const slices = ['db.c.find({})', 'db.d.find({})'].map((text) => ({
    text,
    startLine: 0,
    endLine: 0,
    startOffset: 0,
    endOffset: 0,
  }));

  describe.each(['run all', 'page load'])('an older %s under a newer run all', (kind) => {
    it.each(['answered', 'failed', 'cancelled'])(
      'does not write into it once %s',
      async (outcome) => {
        const calls = deferred();
        const tab = `under-multi-${kind}-${outcome}`;
        queryStore.subResults = new Map([
          [
            tab,
            [0, 1].map((index) => ({
              index,
              query: 'q',
              result: null,
              error: null,
              isExecuting: false,
            })),
          ],
        ]);
        const older =
          kind === 'run all'
            ? runners['multi-query'](tab)
            : queryStore.loadPage(tab, 'c', 'db', 'q', 2, 50, false, 0);
        const newer = queryStore.executeQueries(tab, 'c', 'db', slices);

        if (outcome === 'failed') calls[0].reject(new Error('old failure'));
        else if (outcome === 'cancelled') calls[0].reject(new api.QueryCancelledError());
        else calls[0].resolve(shellResponse());
        await older;

        expect(calls).toHaveLength(2);
        expect(queryStore.getSubResults(tab)[0]).toMatchObject({
          query: 'db.c.find({})',
          result: null,
          error: null,
          isExecuting: true,
        });

        calls[1].reject(new api.QueryCancelledError());
        await newer;
      }
    );
  });

  it.each(Object.entries(runners))(
    'writes nothing back for a closed tab after a %s run',
    async (name, start) => {
      const calls = deferred();
      const tab = `closed-${name}`;
      const run = start(tab);

      queryStore.cleanupTab(tab);
      calls[0].resolve(shellResponse());
      await run;

      expect(queryStore.getResults(tab)).toBeNull();
      expect(queryStore.getSubResults(tab)).toEqual([]);
      expect(queryStore.isExecuting.has(tab)).toBe(false);
    }
  );

  it.each(Object.entries(runners))(
    'still reports a lost connection from a replaced %s run',
    async (name, start) => {
      const calls = deferred();
      const tab = `lost-${name}`;
      const lost = vi.fn();
      window.addEventListener('dgrid:connection-lost', lost);
      const older = start(tab);
      const newer = runners.shell(tab);

      const error = Object.assign(Object.create(api.ApiError.prototype), { isConnected: false });
      calls[0].reject(error);
      await older;

      expect(lost).toHaveBeenCalledTimes(1);
      window.removeEventListener('dgrid:connection-lost', lost);
      calls[1].reject(new api.QueryCancelledError());
      await newer;
    }
  );

  it('records a replaced query that succeeded in history', async () => {
    const calls = deferred();
    const tab = 'replaced-history';
    queryStore.history = [];
    const older = runners.query(tab);
    const newer = runners.shell(tab);

    calls[0].resolve(shellResponse());
    await older;

    expect(queryStore.history.map((h) => h.query)).toEqual(['db.a.find({})']);
    calls[1].reject(new api.QueryCancelledError());
    await newer;
  });
});

describe('Run All and its result pages', () => {
  const slices = ['db.a.find({})', 'db.b.find({})'].map((text) => ({
    text,
    startLine: 0,
    endLine: 0,
    startOffset: 0,
    endOffset: 0,
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.executeQuery.mockReset();
  });

  it('shows the new page of a result and stops counting it as running', async () => {
    const tab = 'page-of-run-all';
    mockedApi.executeQuery.mockResolvedValue({ page: 1 });
    await queryStore.executeQueries(tab, 'c', 'db', slices);
    mockedApi.executeQuery.mockResolvedValue({ page: 2 });

    await queryStore.loadPage(tab, 'c', 'db', 'db.b.find({})', 2, 50, false, 1);

    expect(queryStore.getSubResults(tab)[1]).toMatchObject({
      result: { page: 2 },
      isExecuting: false,
    });
    queryStore.cancelQuery(tab);
    expect(mockedApi.cancelQuery).not.toHaveBeenCalled();
  });

  it('sends no further query once cancelled, even if the one in flight succeeds', async () => {
    const tab = 'cancel-between-queries';
    let finish: (v: unknown) => void = () => {};
    mockedApi.executeQuery.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const run = queryStore.executeQueries(tab, 'c', 'db', slices);

    queryStore.cancelQuery(tab);
    finish({ page: 1 });
    await run;

    expect(mockedApi.executeQuery).toHaveBeenCalledTimes(1);
    expect(queryStore.getIsExecuting(tab)).toBe(false);
  });
});

describe('a shell result followed by something else', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedApi.executeQuery.mockReset();
    mockedApi.executeShell.mockReset();
  });

  const oneResult = () =>
    shellResponse({ results: [{ index: 0, kind: 'cursor', documents: [{ _id: '1' }] }] });

  it('is not left on screen as editable when the next query run is cancelled', async () => {
    const tab = 'shell-then-cancel';
    mockedApi.executeQuery.mockResolvedValue({ documents: [] });
    await queryStore.executeQuery(tab, 'c', 'db', 'db.a.find({})');
    mockedApi.executeShell.mockResolvedValue(oneResult());
    await queryStore.executeShell(tab, 'c', 'db', 'db.b.find({})');
    mockedApi.executeQuery.mockRejectedValue(new api.QueryCancelledError());

    await queryStore.executeQuery(tab, 'c', 'db', 'db.a.find({})');

    expect(queryStore.getResults(tab)).toBeNull();
    expect(queryStore.getResultQuery(tab)).toBe('');
  });

  it.each(['running', 'one result', 'several results'])(
    'is not replaced by a late refresh of an earlier result (script %s)',
    async (state) => {
      const tab = `late-reload-${state}`;
      mockedApi.executeQuery.mockResolvedValue({ documents: [] });
      await queryStore.executeQuery(tab, 'c', 'db', 'db.a.find({})');
      let finish: (v: unknown) => void = () => {};
      mockedApi.executeShell.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      const script = queryStore.executeShell(tab, 'c', 'db', 'db.b.find({}); db.c.find({})');
      if (state !== 'running') {
        finish(state === 'one result' ? oneResult() : shellResponse());
        await script;
      }
      vi.clearAllMocks();

      await queryStore.reloadResult(tab, 'c', 'db', 1, 50);

      expect(mockedApi.executeQuery).not.toHaveBeenCalled();
      expect(mockedApi.cancelQuery).not.toHaveBeenCalled();
      if (state === 'running') {
        finish(oneResult());
        await script;
      }
    }
  );
});
