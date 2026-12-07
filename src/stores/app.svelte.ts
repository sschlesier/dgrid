// App Store - Svelte 5 runes-based state management

import type { ConnectionResponse, DatabaseInfo, CollectionInfo, IndexInfo } from '../lib/contracts';
import type { Tab, Notification, UIState, Theme, TreeNodeData } from '../types';
import * as api from '../api/client';
import { ApiError, ConnectCancelledError } from '../api/client';
import { queryStore } from './query.svelte';
import { aiChatStore } from './aiChat.svelte';
import { schemaStore } from './schema.svelte';
import { settingsStore } from './settings.svelte';

// Generate unique IDs
function generateId(): string {
  return crypto.randomUUID();
}

// localStorage keys
const UI_STATE_KEY = 'dgrid-ui-state';

// Load UI state from localStorage
function loadUIState(): UIState {
  try {
    const stored = localStorage.getItem(UI_STATE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      return {
        sidebarOpen: parsed.sidebarOpen ?? true,
        theme: parsed.theme ?? 'system',
        treeExpanded: parsed.treeExpanded ?? {},
        selectedTreeNode: parsed.selectedTreeNode ?? null,
      };
    }
  } catch {
    // Ignore parse errors
  }
  return { sidebarOpen: true, theme: 'system', treeExpanded: {}, selectedTreeNode: null };
}

// Save UI state to localStorage
function saveUIState(state: UIState): void {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage errors
  }
}

class AppStore {
  private static readonly SLOW_OPERATION_MODAL_DELAY_MS = 1000;

  // State
  connections = $state<ConnectionResponse[]>([]);
  activeConnectionId = $state<string | null>(null);
  databases = $state<Map<string, DatabaseInfo[]>>(new Map());
  collections = $state<Map<string, CollectionInfo[]>>(new Map());
  indexes = $state<Map<string, IndexInfo[]>>(new Map());
  tabs = $state<Tab[]>([]);
  activeTabId = $state<string | null>(null);
  ui = $state<UIState>(loadUIState());
  notifications = $state<Notification[]>([]);
  updateAvailable = $state<{ version: string; url: string } | null>(null);
  installMethod = $state<string>('direct');

  // Loading states
  isLoadingConnections = $state(false);
  isLoadingDatabases = $state(false);
  isConnecting = $state(false);
  slowOperation = $state({
    visible: false,
    targetName: '',
    cancelling: false,
  });

  // Delayed per-node loading spinners (visible after 1s)
  private _loadingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private _loadingNodes = $state<Set<string>>(new Set());
  private _slowOperation: {
    id: number;
    cancelRequested: boolean;
    cancel: () => Promise<void>;
  } | null = null;
  private _slowOperationId = 0;
  private _slowOperationTimer: ReturnType<typeof setTimeout> | null = null;

  private startNodeLoading(nodeId: string): void {
    if (this._loadingTimers.has(nodeId)) return;
    const timer = setTimeout(() => {
      this._loadingNodes = new Set([...this._loadingNodes, nodeId]);
      this._loadingTimers.delete(nodeId);
    }, 1000);
    this._loadingTimers.set(nodeId, timer);
  }

  private stopNodeLoading(nodeId: string): void {
    const timer = this._loadingTimers.get(nodeId);
    if (timer) {
      clearTimeout(timer);
      this._loadingTimers.delete(nodeId);
    }
    if (this._loadingNodes.has(nodeId)) {
      const next = new Set(this._loadingNodes);
      next.delete(nodeId);
      this._loadingNodes = next;
    }
  }

  constructor() {
    // Listen for connection-lost events dispatched by the query store (avoids circular import)
    window.addEventListener('dgrid:connection-lost', ((
      e: CustomEvent<{ connectionId: string }>
    ) => {
      const conn = this.connections.find((c) => c.id === e.detail.connectionId);
      if (conn?.isConnected) {
        this.markDisconnected(e.detail.connectionId);
        this.notify('warning', 'Connection lost — the server may be unreachable');
      }
    }) as EventListener);
  }

  // Derived state
  get activeConnection(): ConnectionResponse | undefined {
    return this.connections.find((c) => c.id === this.activeConnectionId);
  }

  get activeTab(): Tab | undefined {
    return this.tabs.find((t) => t.id === this.activeTabId);
  }

  get connectedConnections(): ConnectionResponse[] {
    return this.connections.filter((c) => c.isConnected);
  }

  private setActiveTabAfterTabListChange(previousIndex: number): void {
    if (this.tabs.length === 0) {
      this.activeTabId = null;
      return;
    }

    const fallbackIndex = previousIndex >= this.tabs.length ? this.tabs.length - 1 : previousIndex;
    this.activeTabId = this.tabs[fallbackIndex].id;
  }

  private syncActiveConnectionToActiveTab(): void {
    const activeTab = this.activeTab;
    if (!activeTab) {
      if (!this.activeConnection?.isConnected) {
        this.activeConnectionId = null;
      }
      return;
    }

    const connection = this.connections.find((c) => c.id === activeTab.connectionId);
    this.activeConnectionId = connection?.isConnected ? connection.id : null;
  }

  private closeTabsForConnection(connectionId: string): void {
    const tabsToClose = this.tabs.filter((tab) => tab.connectionId === connectionId);
    if (tabsToClose.length === 0) return;

    const activeTabIndex = this.tabs.findIndex((tab) => tab.id === this.activeTabId);
    const activeTabBelongsToConnection = tabsToClose.some((tab) => tab.id === this.activeTabId);

    for (const tab of tabsToClose) {
      queryStore.cleanupTab(tab.id);
    }

    this.tabs = this.tabs.filter((tab) => tab.connectionId !== connectionId);

    if (activeTabBelongsToConnection) {
      this.setActiveTabAfterTabListChange(activeTabIndex);
    }

    this.syncActiveConnectionToActiveTab();
  }

  // Connection actions
  async loadConnections(): Promise<void> {
    this.isLoadingConnections = true;
    try {
      this.connections = await api.getConnections();
    } catch (error) {
      this.notify('error', `Failed to load connections: ${(error as Error).message}`);
      throw error;
    } finally {
      this.isLoadingConnections = false;
    }
  }

  async createConnection(
    data: Parameters<typeof api.createConnection>[0]
  ): Promise<ConnectionResponse> {
    try {
      const connection = await api.createConnection(data);
      this.connections = [...this.connections, connection];
      this.notify('success', `Connection "${connection.name}" created`);
      return connection;
    } catch (error) {
      this.notify('error', `Failed to create connection: ${(error as Error).message}`);
      throw error;
    }
  }

  async updateConnection(
    id: string,
    data: Parameters<typeof api.updateConnection>[1]
  ): Promise<ConnectionResponse> {
    try {
      const connection = await api.updateConnection(id, data);
      // The same connection can now point at another server.
      for (const tab of this.tabs) {
        if (tab.connectionId === id) aiChatStore.targetChanged(tab.id);
      }
      this.connections = this.connections.map((c) => (c.id === id ? connection : c));
      this.notify('success', `Connection "${connection.name}" updated`);
      return connection;
    } catch (error) {
      this.notify('error', `Failed to update connection: ${(error as Error).message}`);
      throw error;
    }
  }

  async deleteConnection(id: string): Promise<void> {
    const connection = this.connections.find((c) => c.id === id);
    try {
      await api.deleteConnection(id);
      this.connections = this.connections.filter((c) => c.id !== id);
      if (this.activeConnectionId === id) {
        this.activeConnectionId = null;
      }
      this.clearDatabasesForConnection(id);
      this.clearCollectionsForConnection(id);
      this.closeTabsForConnection(id);
      if (connection) {
        this.notify('success', `Connection "${connection.name}" deleted`);
      }
    } catch (error) {
      this.notify('error', `Failed to delete connection: ${(error as Error).message}`);
      throw error;
    }
  }

  async connect(id: string, password?: string, savePassword?: boolean): Promise<void> {
    const nodeId = `conn:${id}`;
    const connectionName = this.connections.find((c) => c.id === id)?.name ?? id;
    this.isConnecting = true;
    this.startNodeLoading(nodeId);

    try {
      const connectData =
        password !== undefined || savePassword !== undefined
          ? { password, savePassword }
          : undefined;
      const result = await this.runSlowCancelableOperation({
        targetName: connectionName,
        run: () => api.connectToConnection(id, connectData),
        cancel: () => api.cancelConnectToConnection(id),
        isCancelledError: (error) => error instanceof ConnectCancelledError,
        onCancelledAfterSuccess: async () => {
          await this.disconnectAfterCancelledConnect(id);
        },
      });
      if (!result) return;
      const connection = result;

      this.connections = this.connections.map((c) => (c.id === id ? connection : c));
      this.activeConnectionId = id;
      this.collapseConnectionTree(id);
      this.notify('success', `Connected to "${connection.name}"`);
      // Load databases after connecting (skip node loading — connect manages it)
      await this.loadDatabases(id, true);
    } catch (error) {
      const errorMessage = this.getConnectionErrorMessage((error as Error).message);
      this.notify('error', errorMessage);
      throw error;
    } finally {
      this.isConnecting = false;
      this.stopNodeLoading(nodeId);
    }
  }

  async cancelSlowOperation(): Promise<void> {
    const operation = this._slowOperation;
    if (!operation) return;

    if (!operation.cancelRequested) {
      operation.cancelRequested = true;
      this.slowOperation = {
        ...this.slowOperation,
        visible: true,
        cancelling: true,
      };
    }

    try {
      await operation.cancel();
    } catch {
      // Ignore cancel errors - operation may already be complete
    }
  }

  async runSlowCancelableOperation<T>({
    targetName,
    run,
    cancel,
    isCancelledError,
    onCancelledAfterSuccess,
  }: {
    targetName: string;
    run: () => Promise<T>;
    cancel: () => Promise<void>;
    isCancelledError: (error: unknown) => boolean;
    onCancelledAfterSuccess?: (result: T) => Promise<void>;
  }): Promise<T | null> {
    if (this._slowOperation) {
      await this.cancelSlowOperation();
    }

    const operationId = ++this._slowOperationId;
    this._slowOperation = {
      id: operationId,
      cancelRequested: false,
      cancel,
    };
    this.clearSlowOperationTimer();
    this.slowOperation = {
      visible: false,
      targetName,
      cancelling: false,
    };
    this._slowOperationTimer = setTimeout(() => {
      if (this._slowOperation?.id !== operationId) return;
      this.slowOperation = {
        ...this.slowOperation,
        visible: true,
      };
    }, AppStore.SLOW_OPERATION_MODAL_DELAY_MS);

    try {
      const result = await run();
      if (this.wasSlowOperationCancelled(operationId)) {
        await onCancelledAfterSuccess?.(result);
        return null;
      }
      return result;
    } catch (error) {
      if (isCancelledError(error) || this.wasSlowOperationCancelled(operationId)) {
        return null;
      }
      throw error;
    } finally {
      this.finishSlowOperation(operationId);
    }
  }

  private clearSlowOperationTimer(): void {
    if (!this._slowOperationTimer) return;
    clearTimeout(this._slowOperationTimer);
    this._slowOperationTimer = null;
  }

  private wasSlowOperationCancelled(operationId: number): boolean {
    if (this._slowOperation?.id !== operationId) {
      return true;
    }

    return this._slowOperation.cancelRequested;
  }

  private finishSlowOperation(operationId: number): void {
    if (this._slowOperation?.id !== operationId) return;

    this._slowOperation = null;
    this.clearSlowOperationTimer();
    this.slowOperation = {
      visible: false,
      targetName: '',
      cancelling: false,
    };
  }

  private async disconnectAfterCancelledConnect(id: string): Promise<void> {
    try {
      await api.disconnectFromConnection(id);
    } catch {
      // Ignore cleanup errors - connection may not have been fully established
    }
  }

  // Provide actionable error messages for connection failures
  private getConnectionErrorMessage(errorMessage: string): string {
    const lowerError = errorMessage.toLowerCase();

    if (lowerError.includes('auth') || lowerError.includes('authentication failed')) {
      return 'Authentication failed - check your username and password';
    }

    if (lowerError.includes('econnrefused') || lowerError.includes('connection refused')) {
      return 'Connection refused - is MongoDB running on the specified host and port?';
    }

    if (lowerError.includes('timeout') || lowerError.includes('timed out')) {
      return 'Connection timed out - check if the host is reachable';
    }

    if (lowerError.includes('enotfound') || lowerError.includes('getaddrinfo')) {
      return 'Host not found - check the hostname or IP address';
    }

    if (lowerError.includes('ssl') || lowerError.includes('tls')) {
      return 'SSL/TLS error - check your SSL configuration';
    }

    return `Failed to connect: ${errorMessage}`;
  }

  /** Handle backend signalling that a connection has dropped. */
  markDisconnected(id: string): void {
    this.connections = this.connections.map((c) =>
      c.id === id ? { ...c, isConnected: false } : c
    );
    if (this.activeConnectionId === id) {
      this.activeConnectionId = null;
    }
    this.clearDatabasesForConnection(id);
    this.clearCollectionsForConnection(id);
    this.clearIndexesForConnection(id);
    this.closeTabsForConnection(id);
    schemaStore.clearConnection(id);
  }

  /** Check an error for backend disconnection signal and update state if needed. */
  private handlePossibleDisconnect(error: unknown, connectionId: string): void {
    if (error instanceof ApiError && error.isConnected === false) {
      const conn = this.connections.find((c) => c.id === connectionId);
      if (conn?.isConnected) {
        this.markDisconnected(connectionId);
        this.notify('warning', 'Connection lost — the server may be unreachable');
      }
    }
  }

  async disconnect(id: string): Promise<void> {
    const connName = this.connections.find((c) => c.id === id)?.name ?? id;
    try {
      const connection = await api.disconnectFromConnection(id);
      this.connections = this.connections.map((c) => (c.id === id ? connection : c));
      if (this.activeConnectionId === id) {
        this.activeConnectionId = null;
      }
      this.clearDatabasesForConnection(id);
      this.clearCollectionsForConnection(id);
      this.clearIndexesForConnection(id);
      this.closeTabsForConnection(id);
      schemaStore.clearConnection(id);
      this.notify('info', `Disconnected from "${connection.name}"`);
    } catch (error) {
      // If backend says "not active", treat as success — already disconnected
      if (error instanceof ApiError && error.statusCode === 400) {
        this.markDisconnected(id);
        this.notify('info', `Disconnected from "${connName}"`);
        return;
      }
      this.notify('error', `Failed to disconnect: ${(error as Error).message}`);
      throw error;
    }
  }

  setActiveConnection(id: string | null): void {
    this.activeConnectionId = id;
    if (id) {
      const connection = this.connections.find((c) => c.id === id);
      if (connection?.isConnected) {
        this.loadDatabases(id);
      }
    }
  }

  // Database actions
  async loadDatabases(connectionId: string, skipNodeLoading = false): Promise<void> {
    const nodeId = `conn:${connectionId}`;
    if (!skipNodeLoading) this.startNodeLoading(nodeId);
    this.isLoadingDatabases = true;
    try {
      const result = await api.getDatabases(connectionId);
      const newDbMap = new Map(this.databases);
      newDbMap.set(connectionId, result);
      this.databases = newDbMap;
    } catch (error) {
      this.handlePossibleDisconnect(error, connectionId);
      if (!(error instanceof ApiError && error.isConnected === false)) {
        this.notify('error', `Failed to load databases: ${(error as Error).message}`);
      }
      throw error;
    } finally {
      this.isLoadingDatabases = false;
      if (!skipNodeLoading) this.stopNodeLoading(nodeId);
    }
  }

  async loadCollections(connectionId: string, database: string): Promise<void> {
    const nodeId = `db:${connectionId}:${database}`;
    this.startNodeLoading(nodeId);
    try {
      const collections = await api.getCollectionsFast(connectionId, database);
      const newMap = new Map(this.collections);
      newMap.set(this.collectionKey(connectionId, database), collections);
      this.collections = newMap;
      // Fire off stats enrichment in the background — tree updates reactively when it lands
      void this.loadCollectionStats(
        connectionId,
        database,
        collections.map((c) => c.name)
      );
    } catch (error) {
      this.handlePossibleDisconnect(error, connectionId);
      if (!(error instanceof ApiError && error.isConnected === false)) {
        this.notify('error', `Failed to load collections: ${(error as Error).message}`);
      }
      throw error;
    } finally {
      this.stopNodeLoading(nodeId);
    }
  }

  private async loadCollectionStats(
    connectionId: string,
    database: string,
    collectionNames: string[]
  ): Promise<void> {
    if (collectionNames.length === 0) return;
    try {
      const stats = await api.getAllCollectionStats(connectionId, database, collectionNames);
      const key = this.collectionKey(connectionId, database);
      const existing = this.collections.get(key);
      if (!existing) return;
      const statsMap = new Map(stats.map((s) => [s.name, s]));
      const updated = existing.map((coll) => {
        const stat = statsMap.get(coll.name);
        if (!stat) return coll;
        return {
          ...coll,
          documentCount: stat.documentCount,
          avgDocumentSize: stat.avgDocumentSize,
          totalSize: stat.totalSize,
        };
      });
      const newMap = new Map(this.collections);
      newMap.set(key, updated);
      this.collections = newMap;
    } catch {
      // Stats enrichment is non-critical — silently ignore errors
    }
  }

  // Refresh methods for tree controls
  async refreshConnections(): Promise<void> {
    try {
      await this.loadConnections();
      this.notify('success', 'Connections refreshed');
    } catch {
      // Error already notified in loadConnections
    }
  }

  async refreshDatabases(connectionId: string): Promise<void> {
    try {
      await this.loadDatabases(connectionId);
      this.notify('success', 'Databases refreshed');
    } catch {
      // Error already notified in loadDatabases
    }
  }

  async refreshCollections(connectionId: string, database: string): Promise<void> {
    try {
      await this.loadCollections(connectionId, database);
      this.notify('success', 'Collections refreshed');
    } catch {
      // Error already notified in loadCollections
    }
  }

  // Index actions
  private clearIndexesForConnection(connectionId: string): void {
    const newMap = new Map(this.indexes);
    for (const key of newMap.keys()) {
      if (key.startsWith(`${connectionId}:`)) {
        newMap.delete(key);
      }
    }
    this.indexes = newMap;
  }

  collectionKey(connectionId: string, database: string): string {
    return `${connectionId}:${database}`;
  }

  indexKey(connectionId: string, database: string, collection: string): string {
    return `${connectionId}:${database}:${collection}`;
  }

  private clearDatabasesForConnection(id: string): void {
    const newMap = new Map(this.databases);
    newMap.delete(id);
    this.databases = newMap;
  }

  private clearCollectionsForConnection(id: string): void {
    const newMap = new Map(this.collections);
    for (const key of newMap.keys()) {
      if (key.startsWith(`${id}:`)) newMap.delete(key);
    }
    this.collections = newMap;
  }

  async loadIndexes(connectionId: string, database: string, collection: string): Promise<void> {
    const nodeId = `coll:${connectionId}:${database}:${collection}`;
    this.startNodeLoading(nodeId);
    try {
      const result = await api.listIndexes(connectionId, database, collection);
      const newMap = new Map(this.indexes);
      newMap.set(this.indexKey(connectionId, database, collection), result);
      this.indexes = newMap;
    } catch (error) {
      this.handlePossibleDisconnect(error, connectionId);
      if (!(error instanceof ApiError && error.isConnected === false)) {
        this.notify('error', `Failed to load indexes: ${(error as Error).message}`);
      }
      throw error;
    } finally {
      this.stopNodeLoading(nodeId);
    }
  }

  // Tab actions
  createTab(connectionId: string, database: string, collection?: string): Tab {
    const needsBracket = collection && /[^a-zA-Z0-9_$]/.test(collection);
    const suffix = settingsStore.effectiveDefaultQuery;
    const queryText = collection
      ? needsBracket
        ? `db['${collection}']${suffix}`
        : `db.${collection}${suffix}`
      : '';
    const title = collection ? collection : 'New Query';
    const tab: Tab = {
      id: generateId(),
      title,
      type: 'query',
      connectionId,
      database,
      queryText,
    };
    this.tabs = [...this.tabs, tab];
    this.activeTabId = tab.id;
    // Initialize query store with the tab's initial query
    queryStore.setQueryText(tab.id, queryText);
    return tab;
  }

  closeTab(id: string): void {
    const index = this.tabs.findIndex((t) => t.id === id);
    this.tabs = this.tabs.filter((t) => t.id !== id);

    // Select adjacent tab if closing active tab
    if (this.activeTabId === id) {
      if (this.tabs.length === 0) {
        this.activeTabId = null;
      } else if (index >= this.tabs.length) {
        this.activeTabId = this.tabs[this.tabs.length - 1].id;
      } else {
        this.activeTabId = this.tabs[index].id;
      }
    }
  }

  setActiveTab(id: string): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;

    this.activeTabId = id;

    const connection = this.connections.find((c) => c.id === tab.connectionId);
    this.activeConnectionId = connection?.isConnected ? connection.id : null;
  }

  updateTab(id: string, updates: Partial<Tab>): void {
    const tab = this.tabs.find((t) => t.id === id);
    if (
      tab &&
      ((updates.connectionId ?? tab.connectionId) !== tab.connectionId ||
        (updates.database ?? tab.database) !== tab.database)
    ) {
      aiChatStore.targetChanged(id);
    }
    this.tabs = this.tabs.map((t) => (t.id === id ? { ...t, ...updates } : t));
  }

  // UI actions
  toggleSidebar(): void {
    this.ui = { ...this.ui, sidebarOpen: !this.ui.sidebarOpen };
    saveUIState(this.ui);
  }

  setTheme(theme: Theme): void {
    this.ui = { ...this.ui, theme };
    saveUIState(this.ui);
    this.applyTheme();
  }

  applyTheme(): void {
    const root = document.documentElement;
    const theme = this.ui.theme;

    if (theme === 'system') {
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      root.setAttribute('data-theme', prefersDark ? 'dark' : 'light');
    } else {
      root.setAttribute('data-theme', theme);
    }
  }

  // Tree view state
  toggleTreeNode(nodeId: string): void {
    const newExpanded = { ...this.ui.treeExpanded };
    newExpanded[nodeId] = !newExpanded[nodeId];
    this.ui = { ...this.ui, treeExpanded: newExpanded };
    saveUIState(this.ui);
  }

  setTreeNodeExpanded(nodeId: string, expanded: boolean): void {
    if (this.ui.treeExpanded[nodeId] === expanded) return;
    const newExpanded = { ...this.ui.treeExpanded };
    newExpanded[nodeId] = expanded;
    this.ui = { ...this.ui, treeExpanded: newExpanded };
    saveUIState(this.ui);
  }

  collapseConnectionTree(connectionId: string): void {
    const newExpanded = { ...this.ui.treeExpanded };
    let changed = false;
    for (const key of Object.keys(newExpanded)) {
      if (key.includes(connectionId)) {
        delete newExpanded[key];
        changed = true;
      }
    }
    if (changed) {
      this.ui = { ...this.ui, treeExpanded: newExpanded };
      saveUIState(this.ui);
    }
  }

  selectTreeNode(nodeId: string | null): void {
    this.ui = { ...this.ui, selectedTreeNode: nodeId };
    saveUIState(this.ui);
  }

  isTreeNodeExpanded(nodeId: string): boolean {
    return this.ui.treeExpanded[nodeId] ?? false;
  }

  get treeData(): TreeNodeData[] {
    return this.connections.map((connection): TreeNodeData => {
      const connectionNodeId = `conn:${connection.id}`;
      const databases = connection.isConnected ? (this.databases.get(connection.id) ?? []) : [];

      return {
        id: connectionNodeId,
        type: 'connection',
        label: connection.name,
        connectionId: connection.id,
        isLoading: this._loadingNodes.has(connectionNodeId),
        children: connection.isConnected
          ? databases.map((db): TreeNodeData => {
              const dbNodeId = `db:${connection.id}:${db.name}`;
              const dbCollections =
                this.collections.get(this.collectionKey(connection.id, db.name)) ?? [];
              const regularCollections = dbCollections.filter((c) => c.type === 'collection');
              const views = dbCollections.filter((c) => c.type === 'view');

              return {
                id: dbNodeId,
                type: 'database',
                label: db.name,
                connectionId: connection.id,
                databaseName: db.name,
                isLoading: this._loadingNodes.has(dbNodeId),
                children: [
                  {
                    id: `coll-group:${connection.id}:${db.name}`,
                    type: 'collection-group',
                    label: 'Collections',
                    count: regularCollections.length,
                    connectionId: connection.id,
                    databaseName: db.name,
                    children: regularCollections.map((coll): TreeNodeData => {
                      const collNodeId = `coll:${connection.id}:${db.name}:${coll.name}`;
                      const collIndexes = this.indexes.get(
                        this.indexKey(connection.id, db.name, coll.name)
                      );
                      return {
                        id: collNodeId,
                        type: 'collection',
                        label: coll.name,
                        connectionId: connection.id,
                        databaseName: db.name,
                        collectionName: coll.name,
                        isLoading: this._loadingNodes.has(collNodeId),
                        children: collIndexes
                          ? [
                              {
                                id: `idx-group:${connection.id}:${db.name}:${coll.name}`,
                                type: 'index-group',
                                label: 'Indexes',
                                count: collIndexes.length,
                                connectionId: connection.id,
                                databaseName: db.name,
                                collectionName: coll.name,
                                children: collIndexes.map((idx): TreeNodeData => ({
                                  id: `idx:${connection.id}:${db.name}:${coll.name}:${idx.name}`,
                                  type: 'index',
                                  label: idx.name,
                                  connectionId: connection.id,
                                  databaseName: db.name,
                                  collectionName: coll.name,
                                })),
                              },
                            ]
                          : undefined,
                      };
                    }),
                  },
                  {
                    id: `view-group:${connection.id}:${db.name}`,
                    type: 'view-group',
                    label: 'Views',
                    count: views.length,
                    connectionId: connection.id,
                    databaseName: db.name,
                    children: views.map((view): TreeNodeData => ({
                      id: `view:${connection.id}:${db.name}:${view.name}`,
                      type: 'view',
                      label: view.name,
                      connectionId: connection.id,
                      databaseName: db.name,
                      collectionName: view.name,
                    })),
                  },
                ],
              };
            })
          : undefined,
      };
    });
  }

  // Update check
  async checkForUpdates(): Promise<void> {
    try {
      const data = await api.checkForUpdates();
      this.installMethod = data.installMethod;
      if (data.update) {
        this.updateAvailable = data.update;
      }
    } catch {
      // Silently ignore — update check is non-critical
    }
  }

  // Notification actions
  notify(type: Notification['type'], message: string, duration = 5000): void {
    const notification: Notification = {
      id: generateId(),
      type,
      message,
      duration,
    };
    this.notifications = [...this.notifications, notification];

    // Auto-dismiss
    if (duration > 0) {
      setTimeout(() => {
        this.dismiss(notification.id);
      }, duration);
    }
  }

  dismiss(id: string): void {
    this.notifications = this.notifications.filter((n) => n.id !== id);
  }
}

// Singleton instance
export const appStore = new AppStore();
