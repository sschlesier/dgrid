// Every way of opening a tab from the UI, against the real app store.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';

import Sidebar from '../../components/Sidebar.svelte';
import TabBar from '../../components/TabBar.svelte';
import { appStore } from '../../stores/app.svelte';
import { createMockConnection } from '../test-utils';

const COLLECTION_NODES = ['collection', 'view'] as const;

function renderSidebar(type: (typeof COLLECTION_NODES)[number]) {
  appStore.connections = [createMockConnection({ id: 'conn-1', isConnected: true })];
  Object.defineProperty(appStore, 'treeData', {
    configurable: true,
    get: () => [
      {
        id: `${type}:conn-1:testdb:users`,
        type,
        label: 'users',
        connectionId: 'conn-1',
        databaseName: 'testdb',
        collectionName: 'users',
      },
    ],
  });
  render(Sidebar, { props: { onEditConnection: () => {}, onConnect: async () => {} } });
  return screen.getByRole('treeitem', { name: /users/ });
}

describe('new tab mode', () => {
  beforeEach(() => {
    appStore.tabs = [];
    appStore.activeTabId = null;
  });

  afterEach(() => {
    cleanup();
    delete (appStore as { treeData?: unknown }).treeData;
  });

  it.each(COLLECTION_NODES)('opens a %s clicked in the sidebar in Shell mode', async (type) => {
    await fireEvent.click(renderSidebar(type));

    expect(appStore.tabs.map((t) => t.mode)).toEqual(['shell']);
  });

  it.each(COLLECTION_NODES)('opens a %s from "Open in New Tab" in Shell mode', async (type) => {
    await fireEvent.contextMenu(renderSidebar(type));
    await fireEvent.click(screen.getByText('Open in New Tab'));

    expect(appStore.tabs.map((t) => t.mode)).toEqual(['shell']);
  });

  function renderTabBar() {
    appStore.connections = [createMockConnection({ id: 'conn-1', isConnected: true })];
    appStore.activeConnectionId = 'conn-1';
    appStore.databases = new Map([['conn-1', [{ name: 'testdb', sizeOnDisk: 1, empty: false }]]]);
    render(TabBar);
  }

  it('opens a tab from the new-tab button in Shell mode', async () => {
    renderTabBar();

    await fireEvent.click(screen.getByTitle(/^New tab/));

    expect(appStore.tabs.map((t) => t.mode)).toEqual(['shell']);
  });

  it('opens a tab from the new-tab shortcut in Shell mode', () => {
    renderTabBar();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 't', code: 'KeyT', altKey: true }));

    expect(appStore.tabs.map((t) => t.mode)).toEqual(['shell']);
  });
});
