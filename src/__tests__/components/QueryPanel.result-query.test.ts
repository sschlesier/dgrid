import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('../../api/websocket', () => ({ watchFile: vi.fn(() => () => {}) }));
vi.mock('../../components/Editor.svelte', async () => ({
  default: (await import('./EditorStub.svelte')).default,
}));

import { invoke } from '@tauri-apps/api/core';
import QueryPanel from '../../components/QueryPanel.svelte';
import { queryStore } from '../../stores/query.svelte';
import { appStore } from '../../stores/app.svelte';
import { gridStore } from '../../stores/grid.svelte';
import { exportStore } from '../../stores/export.svelte';
import { schemaStore } from '../../stores/schema.svelte';
import { createMockTab } from '../test-utils';

const mockedInvoke = invoke as ReturnType<typeof vi.fn>;

const EDITOR = 'db.a.insertOne({ x: 1 })\n\ndb.b.find({})';

interface SentQuery {
  collection: string;
  operation: string;
}

function sent(): SentQuery[] {
  return mockedInvoke.mock.calls
    .filter(([command]) => command === 'execute_query')
    .map(([, args]) => (args as { request: { query: SentQuery } }).request.query);
}

let tabs = 0;

/** A Query tab whose editor starts with a write, showing the results of the find below it. */
async function showFindResults() {
  const tab = createMockTab({ id: `rq${++tabs}`, mode: 'query', queryText: EDITOR });
  appStore.tabs = [tab];
  queryStore.setQueryText(tab.id, EDITOR);
  gridStore.getState(tab.id);
  await queryStore.executeQuery(tab.id, tab.connectionId, tab.database, 'db.b.find({})');
  mockedInvoke.mockClear();
  render(QueryPanel, { props: { tab } });
  return tab;
}

async function deleteFirstRow() {
  await fireEvent.contextMenu(document.querySelector('[data-field-key="name"]')!);
  await fireEvent.click(screen.getByText('Delete Document'));
  await fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
}

describe('QueryPanel results of one statement among several', () => {
  beforeEach(() => {
    vi.spyOn(schemaStore, 'fetchSchema').mockResolvedValue();
    mockedInvoke.mockReset();
    mockedInvoke.mockImplementation(async (command: string) =>
      command === 'execute_query'
        ? {
            documents: [{ _id: '1', name: 'Alice' }],
            page: 1,
            pageSize: 50,
            hasMore: true,
            executionTimeMs: 1,
          }
        : {}
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function deletedFrom(): string[] {
    return mockedInvoke.mock.calls
      .filter(([command]) => command === 'delete_document')
      .map(([, args]) => (args as { request: { collection: string } }).request.collection);
  }

  it('deletes from the collection of the result, not the first one in the editor', async () => {
    await showFindResults();

    await deleteFirstRow();

    await waitFor(() => expect(deletedFrom()).toEqual(['b']));
  });

  it('deletes from the collection of the active Run All result', async () => {
    const tab = await showFindResults();
    const slices = ['db.a.find({})', 'db.b.find({})'].map((text) => ({
      text,
      startLine: 0,
      endLine: 0,
      startOffset: 0,
      endOffset: 0,
    }));
    await queryStore.executeQueries(tab.id, tab.connectionId, tab.database, slices);
    queryStore.setActiveResultIndex(tab.id, 1);
    await waitFor(() => expect(document.querySelector('[data-field-key="name"]')).not.toBeNull());

    await deleteFirstRow();

    await waitFor(() => expect(deletedFrom()).toEqual(['b']));
  });

  it('pages with the query that produced the result', async () => {
    await showFindResults();

    await fireEvent.click(screen.getByTitle('Next page'));

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('changes the page size with the query that produced the result', async () => {
    await showFindResults();

    await fireEvent.change(screen.getByLabelText('Per page:'), { target: { value: '100' } });

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('refreshes after a delete with the query that produced the result', async () => {
    await showFindResults();

    await deleteFirstRow();

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('refreshes after an insert with the query that produced the result', async () => {
    await showFindResults();

    await fireEvent.contextMenu(document.querySelector('[data-field-key="name"]')!);
    await fireEvent.click(screen.getByText('Insert Document'));
    await fireEvent.click(screen.getByRole('button', { name: 'Insert' }));

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('refreshes after a field edit with the query that produced the result', async () => {
    await showFindResults();

    await fireEvent.contextMenu(document.querySelector('[data-field-key="name"]')!);
    await fireEvent.click(screen.getByText('Edit Field'));
    await fireEvent.click(document.querySelector('.save-btn')!);

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('refreshes after a field edit in the tree view with the same query', async () => {
    const tab = await showFindResults();
    gridStore.setViewMode(tab.id, 'tree');
    await fireEvent.click(await screen.findByTitle(/expand all/i));

    await fireEvent.dblClick(await screen.findByText('"Alice"'));
    await fireEvent.click(document.querySelector('.save-btn')!);

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });

  it('refreshes a Run All result with its own query', async () => {
    const tab = await showFindResults();
    const slices = ['db.a.find({})', 'db.b.find({})'].map((text) => ({
      text,
      startLine: 0,
      endLine: 0,
      startOffset: 0,
      endOffset: 0,
    }));
    await queryStore.executeQueries(tab.id, tab.connectionId, tab.database, slices);
    queryStore.setActiveResultIndex(tab.id, 1);
    mockedInvoke.mockClear();

    await waitFor(() => expect(document.querySelector('[data-field-key="name"]')).not.toBeNull());
    await deleteFirstRow();

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
    expect(queryStore.getSubResults(tab.id)).toHaveLength(2);
  });

  /** Show the result of `text` in place of the find. */
  async function showResultOf(tab: { id: string }, text: string) {
    await queryStore.executeQuery(tab.id, 'c', 'db', text);
    mockedInvoke.mockClear();
    await waitFor(() => expect(document.querySelector('[data-field-key="name"]')).not.toBeNull());
  }

  it('does not run a write again to refresh its result', async () => {
    const tab = await showFindResults();
    await showResultOf(tab, 'db.b.findOneAndDelete({})');

    await deleteFirstRow();

    await waitFor(() => expect(deletedFrom()).toEqual(['b']));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent()).toEqual([]);
  });

  it('does not run a write again to page its result', async () => {
    const tab = await showFindResults();
    await showResultOf(tab, 'db.b.findOneAndUpdate({}, { $inc: { n: 1 } })');

    await fireEvent.click(screen.getByTitle('Next page'));
    await fireEvent.change(screen.getByLabelText('Per page:'), { target: { value: '100' } });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(sent()).toEqual([]);
  });

  it('pages the latest run after a second one', async () => {
    const tab = await showFindResults();
    await showResultOf(tab, 'db.d.find({})');

    await fireEvent.click(screen.getByTitle('Next page'));

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'd' });
  });

  it('uses the active Run All result after a single run', async () => {
    const tab = await showFindResults();
    const slices = ['db.c.find({})', 'db.d.find({})'].map((text) => ({
      text,
      startLine: 0,
      endLine: 0,
      startOffset: 0,
      endOffset: 0,
    }));
    await queryStore.executeQueries(tab.id, 'c', 'db', slices);
    queryStore.setActiveResultIndex(tab.id, 1);

    expect(queryStore.getResultQuery(tab.id)).toBe('db.d.find({})');
  });

  it.each(['table', 'tree'] as const)(
    'warns about _id from the query of the result in the %s view',
    async (view) => {
      const tab = await showFindResults();
      await showResultOf(tab, 'db.b.aggregate([{ $group: { _id: "$name" } }])');
      gridStore.setViewMode(tab.id, view);

      if (view === 'table') {
        await fireEvent.contextMenu(document.querySelector('[data-field-key="name"]')!);
        await fireEvent.click(screen.getByText('Edit Field'));
      } else {
        await fireEvent.click(await screen.findByTitle(/expand all/i));
        await fireEvent.dblClick(await screen.findByText('"Alice"'));
      }

      expect(screen.getByTestId('edit-warning-id-manipulated')).toBeTruthy();
    }
  );

  it('keeps the tree on screen while it refreshes after an edit', async () => {
    const tab = await showFindResults();
    gridStore.setViewMode(tab.id, 'tree');
    await fireEvent.click(await screen.findByTitle(/expand all/i));
    await fireEvent.dblClick(await screen.findByText('"Alice"'));
    mockedInvoke.mockImplementation((command: string) =>
      command === 'execute_query' ? new Promise(() => {}) : Promise.resolve({})
    );

    await fireEvent.click(document.querySelector('.save-btn')!);

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(queryStore.getIsExecuting(tab.id)).toBe(false);
    queryStore.cleanupTab(tab.id);
  });

  it('learns field names under the collection of the result', async () => {
    const enrich = vi.spyOn(schemaStore, 'enrichFromDocuments').mockImplementation(() => {});
    const tab = await showFindResults();
    queryStore.lastExecuteMode = 'current';
    // the cursor sits in the find
    (globalThis as { __stubSelection?: { from: number; to: number } }).__stubSelection = {
      from: EDITOR.length,
      to: EDITOR.length,
    };

    await fireEvent.click(document.querySelector('.execute-btn.split-main')!);

    await waitFor(() => expect(enrich).toHaveBeenCalled());
    expect(enrich.mock.calls[0][2]).toBe('b');
    expect(sent()).toHaveLength(1);
    expect(tab.mode).toBe('query');
    delete (globalThis as { __stubSelection?: unknown }).__stubSelection;
    queryStore.lastExecuteMode = 'all';
  });

  it('exports the query that produced the result', async () => {
    const exportFile = vi.spyOn(exportStore, 'startExport').mockResolvedValue();
    await showFindResults();
    exportStore.setMode('file');

    await fireEvent.click(document.querySelector('.export-main-btn')!);

    expect(exportFile.mock.calls[0][3]).toBe('db.b.find({})');
  });

  it('keeps using it after the editor text changes', async () => {
    const tab = await showFindResults();
    queryStore.setQueryText(tab.id, 'db.c.deleteMany({})');

    await fireEvent.click(screen.getByTitle('Next page'));

    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).toMatchObject({ collection: 'b', operation: 'find' });
  });
});
