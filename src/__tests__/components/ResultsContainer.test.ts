import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';

vi.mock('../../api/client', () => ({
  deleteDocument: vi.fn(),
  updateField: vi.fn(),
  updateDocument: vi.fn(),
  insertDocument: vi.fn(),
  executeQuery: vi.fn(),
}));

import ResultsContainer from '../../components/results/ResultsContainer.svelte';
import { gridStore } from '../../stores/grid.svelte';
import type { ExecuteQueryResponse } from '../../lib/contracts';

const results = {
  documents: [{ _id: '1', name: 'Alice' }],
  page: 1,
  pageSize: 50,
  hasMore: false,
  executionTimeMs: 1,
} as unknown as ExecuteQueryResponse;

function renderContainer(readOnly: boolean, view: 'table' | 'tree') {
  gridStore.getState('rc1');
  gridStore.setViewMode('rc1', view);
  return render(ResultsContainer, {
    props: {
      tabId: 'rc1',
      results,
      connectionId: 'c1',
      database: 'db',
      collection: 'col',
      query: 'db.col.find({})',
      readOnly,
    },
  });
}

describe('ResultsContainer read-only results', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the Export button for editable results', () => {
    renderContainer(false, 'table');

    expect(document.querySelector('.export-main-btn')).not.toBeNull();
  });

  it('hides the Export button for read-only results', () => {
    renderContainer(true, 'table');

    expect(document.querySelector('.export-main-btn')).toBeNull();
  });

  async function dblClickNameValue() {
    await fireEvent.click(document.querySelector('.document-row') as HTMLElement);
    const values = Array.from(document.querySelectorAll('.value-cell'));
    const name = values.find((el) => el.textContent?.includes('Alice')) as HTMLElement;
    await fireEvent.dblClick(name);
  }

  it('opens the edit dialog on a Tree value double-click for editable results', async () => {
    renderContainer(false, 'tree');

    await dblClickNameValue();

    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('opens no edit dialog on a Tree value double-click for read-only results', async () => {
    renderContainer(true, 'tree');

    await dblClickNameValue();

    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
