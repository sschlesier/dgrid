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

  it('shows "Script finished with no results" for an empty finished script', () => {
    const { tab } = setup('shell');
    queryStore.emptyShellTabs = new Set([tab.id]);
    cleanup();
    render(QueryPanel, { props: { tab } });

    expect(screen.getByText('Script finished with no results')).toBeTruthy();
  });
});
