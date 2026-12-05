// Query Store - Per-tab query state management with Svelte 5 runes

import type { ExecuteQueryResponse, ShellResult } from '../lib/contracts';
import type { QueryHistoryItem, SubQueryResult, ExecuteMode } from '../types';
import type { QuerySlice } from '../lib/querySplitter';
import { instrumentShellScript } from '../lib/shellScript';
import { isWriteQuery } from '../lib/queries';
import * as api from '../api/client';
import { ApiError, QueryCancelledError } from '../api/client';

// localStorage keys
const HISTORY_KEY = 'dgrid-query-history';
const MAX_HISTORY_ITEMS = 200;
// Max serialized history length, in UTF-16 code units. WebKit's localStorage quota is
// 5 MiB per origin for all keys, at 2 bytes per character once any non-Latin-1
// character is stored, so this leaves room for the other stores.
export const HISTORY_STORAGE_BUDGET = 1_500_000;

// Generate unique IDs
function generateId(): string {
  return crypto.randomUUID();
}

// Load history from localStorage
function loadHistory(): QueryHistoryItem[] {
  try {
    const stored = localStorage.getItem(HISTORY_KEY);
    if (stored) {
      return selectEntriesForStorage(JSON.parse(stored), HISTORY_STORAGE_BUDGET);
    }
  } catch {
    // Ignore parse errors
  }
  return [];
}

// Select the history entries whose JSON array fits in `budget` characters. Drops the
// largest entries first (the older on ties), keeps the newest entry unless it alone
// exceeds the budget, and preserves order. Once an oversized newest entry is dropped, no
// other entry is protected.
export function selectEntriesForStorage(
  history: QueryHistoryItem[],
  budget: number,
  protectNewest = true
): QueryHistoryItem[] {
  if (history.length === 0) return [];

  const sizes = history.map((item) => JSON.stringify(item).length);
  if (protectNewest && 2 + sizes[0] > budget) {
    return selectEntriesForStorage(history.slice(1), budget, false);
  }

  // "[" + entries joined by "," + "]"
  let total = 2 + sizes.reduce((sum, size) => sum + size, 0) + history.length - 1;
  const dropOrder = sizes
    .map((_, i) => i)
    .slice(protectNewest ? 1 : 0)
    .sort((a, b) => sizes[b] - sizes[a] || b - a);
  const dropped = new Set<number>();
  for (const i of dropOrder) {
    if (total <= budget) break;
    dropped.add(i);
    total -= sizes[i] + 1;
  }
  return history.filter((_, i) => !dropped.has(i));
}

// Save history to localStorage within the storage budget. On storage errors, halve the
// budget but never below the newest kept entry alone, then fall back to an empty list.
// Returns the entries that were saved.
function saveHistory(history: QueryHistoryItem[]): QueryHistoryItem[] {
  let budget = HISTORY_STORAGE_BUDGET;
  for (;;) {
    const entries = selectEntriesForStorage(history, budget);
    const json = JSON.stringify(entries);
    try {
      localStorage.setItem(HISTORY_KEY, json);
      return entries;
    } catch {
      if (entries.length === 0) {
        try {
          localStorage.removeItem(HISTORY_KEY);
        } catch {
          // Ignore storage errors
        }
        return entries;
      }
      if (entries.length === 1) {
        history = [];
      } else {
        const newestAlone = 2 + JSON.stringify(entries[0]).length;
        budget = Math.max(Math.floor(json.length / 2), newestAlone);
      }
    }
  }
}

/** Warn when a cancelled run may still be running on the server. Goes through a window
 * event, like `dgrid:connection-lost`, to avoid a circular import with the app store. */
function warnIfServerStillRunning(error: QueryCancelledError): void {
  if (error.serverWarning) {
    window.dispatchEvent(
      new CustomEvent('dgrid:notify', { detail: { type: 'warning', message: error.serverWarning } })
    );
  }
}

const SHELL_LABEL_MAX = 30;

/** First line of a statement, cut to 30 characters with an ellipsis when anything was cut. */
export function shellResultLabel(statementText: string): string {
  const [firstLine, ...rest] = statementText.split('\n');
  if (rest.length === 0 && firstLine.length <= SHELL_LABEL_MAX) return firstLine;
  return firstLine.slice(0, SHELL_LABEL_MAX) + '…';
}

class QueryStore {
  // Per-tab state using Maps
  queryTexts = $state<Map<string, string>>(new Map());
  results = $state<Map<string, ExecuteQueryResponse | null>>(new Map());
  isExecuting = $state<Map<string, boolean>>(new Map());
  errors = $state<Map<string, string | null>>(new Map());
  // The query that produced each tab's single result. The editor text may hold others.
  private resultQueries = $state<Map<string, string>>(new Map());

  // Multi-query state
  subResults = $state<Map<string, SubQueryResult[]>>(new Map());
  activeResultIndex = $state<Map<string, number>>(new Map());
  lastExecuteMode = $state<ExecuteMode>('all');

  // Tabs whose results came from a shell script: read-only until the next query run
  readOnlyTabs = $state<Set<string>>(new Set());
  // Tabs whose last script finished without reporting any result
  emptyShellTabs = $state<Set<string>>(new Set());

  // Track which tabs have running queries for cancellation
  private runningTabs: Set<string> = new Set();
  // The latest run of each tab. An earlier run that is still settling must leave the tab alone.
  private latestRuns: Map<string, number> = new Map();
  private runCount = 0;

  // Global history (last 20 queries)
  history = $state<QueryHistoryItem[]>(loadHistory());

  // Query text management
  getQueryText(tabId: string): string {
    return this.queryTexts.get(tabId) ?? '';
  }

  setQueryText(tabId: string, text: string): void {
    const newMap = new Map(this.queryTexts);
    newMap.set(tabId, text);
    this.queryTexts = newMap;
  }

  // Results management
  getResults(tabId: string): ExecuteQueryResponse | null {
    // Backward-compatible: returns the active sub-result's response
    const subs = this.subResults.get(tabId);
    if (subs && subs.length > 0) {
      const idx = this.activeResultIndex.get(tabId) ?? 0;
      return subs[idx]?.result ?? null;
    }
    return this.results.get(tabId) ?? null;
  }

  /** The query behind the result on screen, to be resent when paging, refreshing or exporting. */
  getResultQuery(tabId: string): string {
    return this.getActiveResult(tabId)?.query ?? this.resultQueries.get(tabId) ?? '';
  }

  isReadOnly(tabId: string): boolean {
    return this.readOnlyTabs.has(tabId);
  }

  isShellEmpty(tabId: string): boolean {
    return this.emptyShellTabs.has(tabId);
  }

  private setShellState(tabId: string, readOnly: boolean, empty: boolean): void {
    if (this.readOnlyTabs.has(tabId) !== readOnly) {
      const next = new Set(this.readOnlyTabs);
      if (readOnly) next.add(tabId);
      else next.delete(tabId);
      this.readOnlyTabs = next;
    }
    if (this.emptyShellTabs.has(tabId) !== empty) {
      const next = new Set(this.emptyShellTabs);
      if (empty) next.add(tabId);
      else next.delete(tabId);
      this.emptyShellTabs = next;
    }
  }

  getIsExecuting(tabId: string): boolean {
    return this.isExecuting.get(tabId) ?? false;
  }

  getError(tabId: string): string | null {
    // For multi-query mode, return null here — errors are per sub-result
    const subs = this.subResults.get(tabId);
    if (subs && subs.length > 0) {
      return null;
    }
    return this.errors.get(tabId) ?? null;
  }

  // Multi-query accessors
  getSubResults(tabId: string): SubQueryResult[] {
    return this.subResults.get(tabId) ?? [];
  }

  getActiveResultIndex(tabId: string): number {
    return this.activeResultIndex.get(tabId) ?? 0;
  }

  setActiveResultIndex(tabId: string, idx: number): void {
    const newMap = new Map(this.activeResultIndex);
    newMap.set(tabId, idx);
    this.activeResultIndex = newMap;
  }

  getActiveResult(tabId: string): SubQueryResult | null {
    const subs = this.subResults.get(tabId);
    if (!subs || subs.length === 0) return null;
    const idx = this.activeResultIndex.get(tabId) ?? 0;
    return subs[idx] ?? null;
  }

  // Cancel whatever the tab is running and register a new run
  private startRun(tabId: string): number {
    this.cancelQuery(tabId);
    const run = ++this.runCount;
    this.latestRuns.set(tabId, run);
    return run;
  }

  private isSuperseded(tabId: string, run: number | undefined): boolean {
    return this.latestRuns.get(tabId) !== run;
  }

  // Execute a single query (backward-compatible path)
  async executeQuery(
    tabId: string,
    connectionId: string,
    database: string,
    query: string,
    page = 1,
    pageSize: 50 | 100 | 250 | 500 = 50,
    silent = false
  ): Promise<ExecuteQueryResponse | null> {
    const run = this.startRun(tabId);

    // A script's result must not outlive its read-only state
    if (this.isReadOnly(tabId)) this.clearResultState(tabId);
    this.setShellState(tabId, false, false);

    // Clear multi-query state
    const newSubs = new Map(this.subResults);
    newSubs.delete(tabId);
    this.subResults = newSubs;

    const newIdx = new Map(this.activeResultIndex);
    newIdx.delete(tabId);
    this.activeResultIndex = newIdx;

    // Mark tab as running
    this.runningTabs.add(tabId);

    // Set executing state (skip when silent to keep view mounted)
    if (!silent) {
      const newExecuting = new Map(this.isExecuting);
      newExecuting.set(tabId, true);
      this.isExecuting = newExecuting;
    }

    // Clear previous error
    const newErrors = new Map(this.errors);
    newErrors.set(tabId, null);
    this.errors = newErrors;

    try {
      const result = await api.executeQuery(
        connectionId,
        {
          query,
          database,
          page,
          pageSize,
        },
        { tabId }
      );

      // Add to history (only on first page)
      if (page === 1) {
        this.addToHistory({
          id: generateId(),
          query,
          database,
          connectionId,
          timestamp: new Date().toISOString(),
          executionTimeMs: result.executionTimeMs,
        });
      }

      if (this.isSuperseded(tabId, run)) return null;

      // Store results
      this.resultQueries = new Map(this.resultQueries).set(tabId, query);
      const newResults = new Map(this.results);
      newResults.set(tabId, result);
      this.results = newResults;

      return result;
    } catch (error) {
      // Don't store error for cancelled queries
      if (error instanceof QueryCancelledError) {
        warnIfServerStillRunning(error);
        return null;
      }

      // Notify about connection loss via custom event (avoids circular import with appStore)
      if (error instanceof ApiError && error.isConnected === false) {
        window.dispatchEvent(
          new CustomEvent('dgrid:connection-lost', { detail: { connectionId } })
        );
      }

      if (this.isSuperseded(tabId, run)) return null;

      // Store error
      const newErrors = new Map(this.errors);
      newErrors.set(tabId, (error as Error).message);
      this.errors = newErrors;

      // Clear results
      const newResults = new Map(this.results);
      newResults.set(tabId, null);
      this.results = newResults;

      return null;
    } finally {
      if (!this.isSuperseded(tabId, run)) {
        // Clean up running tab
        this.runningTabs.delete(tabId);

        // Clear executing state
        const newExecuting = new Map(this.isExecuting);
        newExecuting.set(tabId, false);
        this.isExecuting = newExecuting;
      }
    }
  }

  // Execute multiple queries sequentially
  async executeQueries(
    tabId: string,
    connectionId: string,
    database: string,
    queries: QuerySlice[],
    pageSize: 50 | 100 | 250 | 500 = 50
  ): Promise<void> {
    // If only one query, use the single-query path for backward compat
    if (queries.length === 1) {
      await this.executeQuery(tabId, connectionId, database, queries[0].text, 1, pageSize);
      return;
    }

    const run = this.startRun(tabId);

    this.setShellState(tabId, false, false);

    // Clear single-query state
    const newResults = new Map(this.results);
    newResults.delete(tabId);
    this.results = newResults;
    const newErrors = new Map(this.errors);
    newErrors.delete(tabId);
    this.errors = newErrors;

    // Initialize sub-results
    const initialSubs: SubQueryResult[] = queries.map((q, i) => ({
      index: i,
      query: q.text,
      result: null,
      error: null,
      isExecuting: false,
    }));

    const newSubs = new Map(this.subResults);
    newSubs.set(tabId, initialSubs);
    this.subResults = newSubs;

    // Reset active index to 0
    const newIdx = new Map(this.activeResultIndex);
    newIdx.set(tabId, 0);
    this.activeResultIndex = newIdx;

    // Set global executing state
    const newExecuting = new Map(this.isExecuting);
    newExecuting.set(tabId, true);
    this.isExecuting = newExecuting;

    // Mark tab as running
    this.runningTabs.add(tabId);
    let cancelled = false;

    // Add only the first query to history
    this.addToHistory({
      id: generateId(),
      query: queries[0].text,
      database,
      connectionId,
      timestamp: new Date().toISOString(),
    });

    try {
      for (let i = 0; i < queries.length; i++) {
        // Check for cancellation before starting each query
        if (cancelled || this.isSuperseded(tabId, run) || !this.runningTabs.has(tabId)) break;

        // Mark current sub-result as executing
        this.updateSubResult(tabId, i, { isExecuting: true });

        try {
          const result = await api.executeQuery(
            connectionId,
            {
              query: queries[i].text,
              database,
              page: 1,
              pageSize,
            },
            { tabId }
          );
          if (this.isSuperseded(tabId, run)) break;

          this.updateSubResult(tabId, i, {
            result,
            isExecuting: false,
          });
        } catch (error) {
          if (error instanceof QueryCancelledError) warnIfServerStillRunning(error);

          if (error instanceof QueryCancelledError) {
            // Mark this and all remaining as not executing
            if (!this.isSuperseded(tabId, run)) {
              this.updateSubResult(tabId, i, { isExecuting: false });
            }
            cancelled = true;
            break;
          }

          if (error instanceof ApiError && error.isConnected === false) {
            window.dispatchEvent(
              new CustomEvent('dgrid:connection-lost', { detail: { connectionId } })
            );
          }
          if (this.isSuperseded(tabId, run)) break;

          // Store error for this sub-result, continue with next
          this.updateSubResult(tabId, i, {
            error: (error as Error).message,
            isExecuting: false,
          });
        }
      }
    } finally {
      if (!this.isSuperseded(tabId, run)) {
        this.runningTabs.delete(tabId);

        const newExecuting = new Map(this.isExecuting);
        newExecuting.set(tabId, false);
        this.isExecuting = newExecuting;
      }
    }
  }

  // Run a mongosh script and expose one result per reported statement
  async executeShell(
    tabId: string,
    connectionId: string,
    database: string,
    text: string
  ): Promise<void> {
    const run = this.startRun(tabId);

    const { script, statements } = instrumentShellScript(text);

    this.setShellState(tabId, true, false);
    this.clearResultState(tabId);

    this.runningTabs.add(tabId);
    const newExecuting = new Map(this.isExecuting);
    newExecuting.set(tabId, true);
    this.isExecuting = newExecuting;

    try {
      const response = await api.executeShell(connectionId, { script, database, tabId });
      if (this.isSuperseded(tabId, run)) return;

      if (response.error) {
        const newErrors = new Map(this.errors);
        newErrors.set(tabId, response.error.message);
        this.errors = newErrors;
        return;
      }

      const toQueryResponse = (r: ShellResult): ExecuteQueryResponse => ({
        documents: r.documents,
        page: 1,
        pageSize: 500,
        hasMore: false,
        executionTimeMs: response.executionTimeMs,
      });

      if (response.results.length === 0) {
        this.setShellState(tabId, true, true);
      } else if (response.results.length === 1) {
        const newResults = new Map(this.results);
        newResults.set(tabId, toQueryResponse(response.results[0]));
        this.results = newResults;
      } else {
        const subs: SubQueryResult[] = response.results.map((r, i) => {
          const statementText = statements[r.index]?.text ?? '';
          return {
            index: i,
            query: statementText,
            label: shellResultLabel(statementText),
            title: statementText,
            result: toQueryResponse(r),
            error: null,
            isExecuting: false,
          };
        });
        const newSubs = new Map(this.subResults);
        newSubs.set(tabId, subs);
        this.subResults = newSubs;
        const newIdx = new Map(this.activeResultIndex);
        newIdx.set(tabId, 0);
        this.activeResultIndex = newIdx;
      }
    } catch (error) {
      if (error instanceof QueryCancelledError) {
        warnIfServerStillRunning(error);
        return;
      }

      if (error instanceof ApiError && error.isConnected === false) {
        window.dispatchEvent(
          new CustomEvent('dgrid:connection-lost', { detail: { connectionId } })
        );
      }
      if (this.isSuperseded(tabId, run)) return;

      const newErrors = new Map(this.errors);
      newErrors.set(tabId, (error as Error).message);
      this.errors = newErrors;
    } finally {
      if (!this.isSuperseded(tabId, run)) {
        this.runningTabs.delete(tabId);

        const done = new Map(this.isExecuting);
        done.set(tabId, false);
        this.isExecuting = done;
      }
    }
  }

  private clearResultState(tabId: string): void {
    const newResults = new Map(this.results);
    newResults.delete(tabId);
    this.results = newResults;

    const newErrors = new Map(this.errors);
    newErrors.delete(tabId);
    this.errors = newErrors;

    const newResultQueries = new Map(this.resultQueries);
    newResultQueries.delete(tabId);
    this.resultQueries = newResultQueries;

    const newSubs = new Map(this.subResults);
    newSubs.delete(tabId);
    this.subResults = newSubs;

    const newIdx = new Map(this.activeResultIndex);
    newIdx.delete(tabId);
    this.activeResultIndex = newIdx;
  }

  // Update a single sub-result immutably
  private updateSubResult(tabId: string, index: number, updates: Partial<SubQueryResult>): void {
    const subs = this.subResults.get(tabId);
    if (!subs) return;

    const newSubs = subs.map((s, i) => (i === index ? { ...s, ...updates } : s));
    const newMap = new Map(this.subResults);
    newMap.set(tabId, newSubs);
    this.subResults = newMap;
  }

  // Cancel a running query
  cancelQuery(tabId: string): void {
    if (this.runningTabs.has(tabId)) {
      this.runningTabs.delete(tabId);
      api.cancelQuery(tabId).catch(() => {
        // Ignore cancel errors — query may already be complete
      });
    }
  }

  /** Run the query behind the result on screen again, unless it writes. */
  async reloadResult(
    tabId: string,
    connectionId: string,
    database: string,
    page: number,
    pageSize: 50 | 100 | 250 | 500,
    silent = false
  ): Promise<void> {
    const query = this.getResultQuery(tabId);
    if (!query || this.isReadOnly(tabId)) return;

    const resultIndex = this.getActiveResult(tabId) ? this.getActiveResultIndex(tabId) : undefined;
    await this.loadPage(tabId, connectionId, database, query, page, pageSize, silent, resultIndex);
  }

  // Load next/previous page for a specific sub-result
  async loadPage(
    tabId: string,
    connectionId: string,
    database: string,
    query: string,
    page: number,
    pageSize: 50 | 100 | 250 | 500 = 50,
    silent = false,
    resultIndex?: number
  ): Promise<ExecuteQueryResponse | null> {
    if (isWriteQuery(query)) return null;

    const subs = this.subResults.get(tabId);
    if (subs && subs.length > 1 && resultIndex !== undefined) {
      // Multi-query mode: update the specific sub-result
      const run = this.latestRuns.get(tabId);
      this.runningTabs.add(tabId);
      this.updateSubResult(tabId, resultIndex, { isExecuting: true });

      try {
        const result = await api.executeQuery(
          connectionId,
          { query, database, page, pageSize },
          { tabId }
        );
        if (this.isSuperseded(tabId, run)) return null;

        this.updateSubResult(tabId, resultIndex, { result, isExecuting: false });
        return result;
      } catch (error) {
        if (error instanceof QueryCancelledError) warnIfServerStillRunning(error);
        if (this.isSuperseded(tabId, run)) return null;

        if (!(error instanceof QueryCancelledError)) {
          this.updateSubResult(tabId, resultIndex, {
            error: (error as Error).message,
            isExecuting: false,
          });
        } else {
          this.updateSubResult(tabId, resultIndex, { isExecuting: false });
        }
        return null;
      } finally {
        if (!this.isSuperseded(tabId, run)) this.runningTabs.delete(tabId);
      }
    }

    return this.executeQuery(tabId, connectionId, database, query, page, pageSize, silent);
  }

  // Clear results for a tab
  clearResults(tabId: string): void {
    this.clearResultState(tabId);
    this.setShellState(tabId, false, false);
  }

  // Clean up tab state when tab is closed
  cleanupTab(tabId: string): void {
    // Cancel any running query
    this.cancelQuery(tabId);
    this.latestRuns.delete(tabId);
    const newResultQueries = new Map(this.resultQueries);
    newResultQueries.delete(tabId);
    this.resultQueries = newResultQueries;

    const newQueryTexts = new Map(this.queryTexts);
    newQueryTexts.delete(tabId);
    this.queryTexts = newQueryTexts;

    const newResults = new Map(this.results);
    newResults.delete(tabId);
    this.results = newResults;

    const newIsExecuting = new Map(this.isExecuting);
    newIsExecuting.delete(tabId);
    this.isExecuting = newIsExecuting;

    const newErrors = new Map(this.errors);
    newErrors.delete(tabId);
    this.errors = newErrors;

    const newSubs = new Map(this.subResults);
    newSubs.delete(tabId);
    this.subResults = newSubs;

    const newIdx = new Map(this.activeResultIndex);
    newIdx.delete(tabId);
    this.activeResultIndex = newIdx;

    this.setShellState(tabId, false, false);
  }

  // History management
  addToHistory(item: QueryHistoryItem): void {
    // Remove duplicates (same query + database + connection)
    const filtered = this.history.filter(
      (h) =>
        !(
          h.query === item.query &&
          h.database === item.database &&
          h.connectionId === item.connectionId
        )
    );

    // Add new item at the beginning
    this.history = saveHistory([item, ...filtered].slice(0, MAX_HISTORY_ITEMS));
  }

  clearHistory(): void {
    this.history = saveHistory([]);
  }

  loadHistory(): void {
    this.history = loadHistory();
  }
}

// Singleton instance
export const queryStore = new QueryStore();
