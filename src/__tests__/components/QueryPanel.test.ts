import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('../../api/websocket', () => ({ watchFile: vi.fn(() => () => {}) }));
vi.mock('../../components/Editor.svelte', async () => ({
  default: (await import('./EditorStub.svelte')).default,
}));

import QueryPanel from '../../components/QueryPanel.svelte';
import { queryStore } from '../../stores/query.svelte';
import { appStore } from '../../stores/app.svelte';
import { createMockTab } from '../test-utils';

function setup(mode: 'query' | 'shell', text = 'const n = 2; n * 3') {
  const tab = createMockTab({ id: 'qp1', mode, queryText: text });
  appStore.tabs = [tab];
  queryStore.setQueryText(tab.id, text);
  const view = render(QueryPanel, { props: { tab } });
  return { tab, ...view };
}

describe('QueryPanel shell mode', () => {
  beforeEach(() => {
    appStore.tabs = [];
    queryStore.queryTexts = new Map();
    queryStore.results = new Map();
    queryStore.subResults = new Map();
    queryStore.readOnlyTabs = new Set();
    queryStore.emptyShellTabs = new Set();
  });

  afterEach(() => {
    delete (globalThis as { __stubSelection?: unknown }).__stubSelection;
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows a Query | Shell switch with Query active on a new tab', () => {
    setup('query');

    expect(screen.getByRole('button', { name: 'Query' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Shell' }).getAttribute('aria-pressed')).toBe(
      'false'
    );
  });

  it('keeps the existing split execute control in Query mode', () => {
    setup('query');

    expect(document.querySelector('.execute-btn.split-main')).not.toBeNull();
    expect(document.querySelector('.execute-btn.split-dropdown')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Run Script' })).toBeNull();
  });

  it('switching mode on the tab keeps the editor text', async () => {
    const { tab } = setup('query');

    await fireEvent.click(screen.getByRole('button', { name: 'Shell' }));

    expect(appStore.tabs.find((t) => t.id === tab.id)?.mode).toBe('shell');
    expect(queryStore.getQueryText(tab.id)).toBe('const n = 2; n * 3');
  });

  it('shows a single Run Script button and disables Format in Shell mode', () => {
    setup('shell');

    expect(screen.getByRole('button', { name: 'Run Script' })).toBeTruthy();
    expect(document.querySelector('.split-dropdown')).toBeNull();
    expect((screen.getByRole('button', { name: /Format/ }) as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it('runs the whole script when nothing is selected', async () => {
    const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
    const { tab } = setup('shell');

    await fireEvent.click(screen.getByRole('button', { name: 'Run Script' }));

    expect(run).toHaveBeenCalledWith(tab.id, tab.connectionId, tab.database, 'const n = 2; n * 3');
  });

  it('runs only the selection when text is selected', async () => {
    const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
    const { tab } = setup('shell');
    // select "n * 3" (offsets 13-18)
    (globalThis as { __stubSelection?: { from: number; to: number } }).__stubSelection = {
      from: 13,
      to: 18,
    };

    await fireEvent.click(screen.getByRole('button', { name: 'Run Script' }));

    expect(run).toHaveBeenCalledWith(tab.id, tab.connectionId, tab.database, 'n * 3');
  });

  it('runs the whole script when the selection is only whitespace', async () => {
    const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
    const { tab } = setup('shell');
    // offsets 11-12 are the space after "const n = 2;"
    (globalThis as { __stubSelection?: { from: number; to: number } }).__stubSelection = {
      from: 12,
      to: 13,
    };

    await fireEvent.click(screen.getByRole('button', { name: 'Run Script' }));

    expect(run).toHaveBeenCalledWith(tab.id, tab.connectionId, tab.database, 'const n = 2; n * 3');
  });

  const shellResult = {
    documents: [{ _id: '1', name: 'Alice' }],
    page: 1,
    pageSize: 500,
    hasMore: false,
    executionTimeMs: 1,
  };

  it('hides Export for a single read-only shell result', () => {
    const { tab } = setup('shell');
    queryStore.results = new Map([[tab.id, shellResult]]);
    queryStore.readOnlyTabs = new Set([tab.id]);
    cleanup();
    render(QueryPanel, { props: { tab } });

    expect(document.querySelector('.grid-viewport')).not.toBeNull();
    expect(document.querySelector('.export-main-btn')).toBeNull();
  });

  it('hides Export for each of several read-only shell results', () => {
    const { tab } = setup('shell');
    queryStore.subResults = new Map([
      [
        tab.id,
        [0, 1].map((i) => ({
          index: i,
          query: `q${i}`,
          label: `q${i}`,
          title: `q${i}`,
          result: shellResult,
          error: null,
          isExecuting: false,
        })),
      ],
    ]);
    queryStore.readOnlyTabs = new Set([tab.id]);
    cleanup();
    render(QueryPanel, { props: { tab } });

    expect(document.querySelector('.sub-result-tab[title="q1"]')).not.toBeNull();
    expect(document.querySelector('.export-main-btn')).toBeNull();
  });

  it('shows Export for query results', () => {
    const { tab } = setup('query');
    queryStore.results = new Map([[tab.id, shellResult]]);
    cleanup();
    render(QueryPanel, { props: { tab } });

    expect(document.querySelector('.export-main-btn')).not.toBeNull();
  });

  it('shows "Script finished with no results" for an empty finished script', () => {
    const { tab } = setup('shell');
    queryStore.emptyShellTabs = new Set([tab.id]);
    cleanup();
    render(QueryPanel, { props: { tab } });

    expect(screen.getByText('Script finished with no results')).toBeTruthy();
  });
});
