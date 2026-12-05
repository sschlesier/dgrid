// Runs the real editor, so the execute keybindings are exercised end to end.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/svelte';
import { EditorView } from '@codemirror/view';

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock('../../api/websocket', () => ({ watchFile: vi.fn(() => () => {}) }));

import QueryPanel from '../../components/QueryPanel.svelte';
import { queryStore } from '../../stores/query.svelte';
import { appStore } from '../../stores/app.svelte';
import { keybindingsStore } from '../../stores/keybindings.svelte';
import { createMockTab } from '../test-utils';

const SCRIPT = 'const n = 2;\n\nn * 3';

function setup(script = SCRIPT, mode: 'query' | 'shell' = 'shell') {
  const tab = createMockTab({ id: 'qp-keys', mode, queryText: script });
  appStore.tabs = [tab];
  queryStore.setQueryText(tab.id, script);
  render(QueryPanel, { props: { tab } });
  const content = document.querySelector('.cm-content') as HTMLElement;
  const view = EditorView.findFromDOM(content)!;
  // happy-dom reports DOM selection changes re-entrantly, which a focused editor rejects
  content.blur();
  const select = (anchor: number, head: number) => view.dispatch({ selection: { anchor, head } });
  return { tab, select, content };
}

// CodeMirror reads "Mod" as Ctrl off macOS, which is what happy-dom reports.
const DEFAULT_KEYS: [string, Partial<KeyboardEvent>][] = [
  ['execute-all', { key: 'Enter', keyCode: 13, ctrlKey: true, shiftKey: true }],
  ['execute-current', { key: 'Enter', keyCode: 13, ctrlKey: true }],
  ['execute-selected', { key: 'Enter', keyCode: 13, shiftKey: true }],
];

const SELECTIONS: [string, number, number][] = [
  ['the cursor at the start', 0, 0],
  ['the cursor on a blank line', 13, 13],
  ['the cursor at the end', SCRIPT.length, SCRIPT.length],
  ['text selected', 14, SCRIPT.length],
];

describe('QueryPanel shell mode run shortcuts', () => {
  beforeEach(() => {
    appStore.tabs = [];
    queryStore.queryTexts = new Map();
    keybindingsStore.resetAll();
  });

  afterEach(() => {
    cleanup();
    keybindingsStore.resetAll();
    vi.restoreAllMocks();
  });

  describe.each(DEFAULT_KEYS)('%s', (_id, keys) => {
    it.each(SELECTIONS)('runs the whole script with %s', async (_label, anchor, head) => {
      const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
      const { tab, select, content } = setup();
      select(anchor, head);

      await fireEvent.keyDown(content, keys);

      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(tab.id, tab.connectionId, tab.database, SCRIPT);
    });
  });

  it.each(DEFAULT_KEYS.map(([id]) => id))(
    'runs the whole script from a custom %s binding',
    async (id) => {
      keybindingsStore.setBinding(id, { key: 'e', alt: true });
      const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
      const { tab, select, content } = setup();
      select(14, SCRIPT.length);

      await fireEvent.keyDown(content, { key: 'e', code: 'KeyE', keyCode: 69, altKey: true });

      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith(tab.id, tab.connectionId, tab.database, SCRIPT);
    }
  );

  it.each(DEFAULT_KEYS)('%s runs nothing for a blank script', async (_id, keys) => {
    const run = vi.spyOn(queryStore, 'executeShell').mockResolvedValue();
    const { content } = setup('  \n ');

    await fireEvent.keyDown(content, keys);

    expect(run).not.toHaveBeenCalled();
  });

  it('runs every query from execute-current on a blank line in Query mode', async () => {
    const run = vi.spyOn(queryStore, 'executeQueries').mockResolvedValue();
    const { select, content } = setup('db.a.find({})\n\ndb.b.find({})', 'query');
    select(14, 14);

    await fireEvent.keyDown(content, { key: 'Enter', keyCode: 13, ctrlKey: true });

    expect(run.mock.calls[0][3].map((q) => q.text)).toEqual(['db.a.find({})', 'db.b.find({})']);
  });

  it('runs only the selected query from execute-selected in Query mode', async () => {
    const run = vi.spyOn(queryStore, 'executeQueries').mockResolvedValue();
    const text = 'db.a.find({})\n\ndb.b.find({})';
    const { select, content } = setup(text, 'query');
    select(15, text.length);

    await fireEvent.keyDown(content, { key: 'Enter', keyCode: 13, shiftKey: true });

    expect(run.mock.calls[0][3].map((q) => q.text)).toEqual(['db.b.find({})']);
  });
});
