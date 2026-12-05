<script lang="ts">
  import { untrack } from 'svelte';
  import type { ExecuteQueryResponse } from '../../lib/contracts';
  import { gridStore } from '../../stores/grid.svelte';
  import { queryStore } from '../../stores/query.svelte';
  import {
    detectColumns,
    flattenArrayData,
    expandArrayAsColumns,
    isArrayOfObjects,
    sortDocuments,
    getNestedValue,
    isSerializedBson,
    isDrillable,
    detectCellType,
    formatCellCopyValue,
    formatDocumentAsJSON,
    formatSubDocumentAsJSON,
    formatIdCopyValue,
    copyRowsToClipboard,
  } from './utils';
  import type { DrilldownDocument, GridColumn } from './types';
  import GridHeader from './GridHeader.svelte';
  import GridRow from './GridRow.svelte';
  import GridBreadcrumb from './GridBreadcrumb.svelte';
  import GridPagination from './GridPagination.svelte';
  import EditFieldDialog from '../EditFieldDialog.svelte';
  import JsonEditorDialog from '../JsonEditorDialog.svelte';
  import ConfirmDialog from '../ConfirmDialog.svelte';
  import ContextMenu, { type MenuItem } from '../ContextMenu.svelte';
  import { deleteDocument } from '../../api/client';
  import { appStore } from '../../stores/app.svelte';
  import { keybindingsStore } from '../../stores/keybindings.svelte';
  import { matchesBinding } from '../../utils/keyboard';

  interface Props {
    tabId: string;
    results: ExecuteQueryResponse;
    connectionId: string;
    database: string;
    collection: string;
    readOnly?: boolean;
    onpagechange?: (_page: number) => void;
    onpagesizechange?: (_size: 50 | 100 | 250 | 500) => void;
  }

  let {
    tabId,
    results,
    connectionId,
    database,
    collection,
    readOnly = false,
    onpagechange,
    onpagesizechange,
  }: Props = $props();

  // Edit state
  interface EditingField {
    docId: unknown;
    docIndex: number;
    fieldPath: string;
    value: unknown;
    cellType: string;
  }

  let editingField = $state<EditingField | null>(null);

  // JSON editor state
  interface JsonEditorState {
    mode: 'edit' | 'insert';
    docId?: unknown;
    initialJson: string;
  }

  let jsonEditorState = $state<JsonEditorState | null>(null);

  function documentToEditorJson(doc: Record<string, unknown>): string {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc)) {
      if (k !== '_docId' && k !== '_docIndex' && k !== '_arrayIndex') {
        clean[k] = v;
      }
    }
    return JSON.stringify(clean, null, 2);
  }

  function openEditDocument(doc: Record<string, unknown>) {
    // Always edit the full top-level document, not the (possibly drilled) row view.
    // _docIndex is carried through all drilldown / sort / flatten branches, so we
    // use it to look up the original document from results.documents.
    const docIndex = typeof doc._docIndex === 'number' ? doc._docIndex : undefined;
    const source =
      docIndex !== undefined ? (results.documents[docIndex] as Record<string, unknown>) : doc;
    const docId = source._id ?? doc._docId ?? doc._id;
    jsonEditorState = {
      mode: 'edit',
      docId,
      initialJson: documentToEditorJson(source),
    };
  }

  function openInsertDocument() {
    jsonEditorState = {
      mode: 'insert',
      initialJson: '{}',
    };
  }

  async function handleJsonEditorSaved() {
    jsonEditorState = null;
    const query = queryStore.getQueryText(tabId);
    const pageSize = gridStore.getPageSize(tabId);
    await queryStore.loadPage(tabId, connectionId, database, query, results.page, pageSize);
  }

  // Context menu state
  interface ContextMenuState {
    x: number;
    y: number;
    doc: Record<string, unknown>;
    fieldKey?: string;
    value?: unknown;
  }

  let contextMenu = $state<ContextMenuState | null>(null);
  let gridContainer: HTMLDivElement | undefined = $state();
  let deleteConfirmDoc = $state<Record<string, unknown> | null>(null);

  // Virtual scroll constants
  const ROW_HEIGHT = 32;
  const BUFFER_ROWS = 5;

  // Scroll state
  let scrollContainer: HTMLDivElement | undefined = $state();
  let scrollTop = $state(0);
  let viewportHeight = $state(400);

  // Grid state from store
  const gridState = $derived(gridStore.getState(tabId));
  const columns = $derived(gridState.columns);
  const sort = $derived(gridState.sort);
  const drilldownPath = $derived(gridState.drilldown.path);
  const activeQueryText = $derived(
    queryStore.getActiveResult(tabId)?.query ?? queryStore.getQueryText(tabId)
  );

  // Compute display data based on drill-down path
  const displayData = $derived.by((): DrilldownDocument[] => {
    const docs = results.documents as Record<string, unknown>[];

    if (drilldownPath.length === 0) {
      return docs.map((doc, index) => ({ ...doc, _docIndex: index }));
    }

    // Check if we're drilling into an array
    const firstDoc = docs[0];
    if (firstDoc) {
      const nestedValue = getNestedValue(firstDoc, drilldownPath);
      if (Array.isArray(nestedValue)) {
        // For arrays of objects, flatten into rows (one row per array element)
        // For arrays of primitives, expand into columns (one column per array index)
        if (isArrayOfObjects(nestedValue)) {
          return flattenArrayData(docs, drilldownPath);
        } else {
          return expandArrayAsColumns(docs, drilldownPath);
        }
      }
    }

    // For non-array nested objects
    return docs.map((doc, index) => {
      const nested = getNestedValue(doc, drilldownPath);
      const docId = doc._id;

      if (nested && typeof nested === 'object' && !isSerializedBson(nested)) {
        return {
          _docId: docId,
          _docIndex: index,
          ...(nested as Record<string, unknown>),
          _id: docId, // Always include parent document's _id (after spread to override any nested _id)
        };
      }

      return {
        _docId: docId,
        _docIndex: index,
        _id: docId, // Always include parent document's _id
        value: nested,
      };
    });
  });

  // Sort data if needed
  const sortedData = $derived.by((): DrilldownDocument[] => {
    if (!sort.column || !sort.direction) {
      return displayData;
    }
    return sortDocuments(displayData, sort.column, sort.direction);
  });

  // Update columns when data changes
  $effect(() => {
    if (sortedData.length > 0) {
      const detectedColumns = detectColumns(sortedData as Record<string, unknown>[]);
      // Filter out internal columns from display (but keep _id which comes from _docId)
      const visibleColumns = detectedColumns.filter(
        (col) => !col.key.startsWith('_doc') && col.key !== '_arrayIndex'
      );

      // Use untrack to prevent infinite loop - writing to store shouldn't trigger re-run
      untrack(() => {
        // Only update if columns changed (compare keys)
        const currentColumns = gridStore.getColumns(tabId);
        const columnsChanged =
          visibleColumns.length !== currentColumns.length ||
          visibleColumns.some((col, i) => col.key !== currentColumns[i]?.key);

        if (columnsChanged) {
          gridStore.setColumns(tabId, visibleColumns);
        }
      });
    }
  });

  // Virtual scroll calculations
  const visibleStart = $derived(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - BUFFER_ROWS));
  const visibleEnd = $derived(
    Math.min(
      sortedData.length,
      visibleStart + Math.ceil(viewportHeight / ROW_HEIGHT) + BUFFER_ROWS * 2
    )
  );
  const totalHeight = $derived(sortedData.length * ROW_HEIGHT);
  const visibleRows = $derived(sortedData.slice(visibleStart, visibleEnd));

  // Total column width for horizontal scrolling
  const GUTTER_WIDTH = 40;
  const totalWidth = $derived(
    GUTTER_WIDTH + columns.reduce((sum: number, col: GridColumn) => sum + col.width, 0)
  );

  // Row selection (indexes into sortedData)
  const selectedRows = $derived(gridState.selectedRows);
  const selectedSet = $derived(new Set(selectedRows));

  // A new result set or page clears the selection
  $effect(() => {
    void results;
    untrack(() => gridStore.clearSelection(tabId));
  });

  function handleRowSelect(index: number, event: MouseEvent) {
    if (event.metaKey || event.ctrlKey) {
      gridStore.toggleRow(tabId, index);
    } else if (event.shiftKey) {
      gridStore.selectRange(tabId, index);
    } else {
      gridStore.selectRow(tabId, index);
    }
    gridContainer?.focus();
  }

  function getSelectedDocs(): Record<string, unknown>[] {
    return selectedRows
      .map((i) => sortedData[i])
      .filter((d): d is DrilldownDocument => d !== undefined);
  }

  async function copySelectedRows(docs: Record<string, unknown>[], includeHeaders: boolean) {
    const ok = await copyRowsToClipboard(columns, docs, includeHeaders);
    if (!ok) {
      appStore.notify(
        'error',
        docs.length > 1 ? 'Failed to copy rows to clipboard' : 'Failed to copy row to clipboard'
      );
    }
  }

  function handleGridKeyDown(event: KeyboardEvent) {
    if (editingField || jsonEditorState || deleteConfirmDoc) return;
    if (!gridContainer || !gridContainer.contains(document.activeElement)) return;

    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();

    if (mod && !event.shiftKey && !event.altKey && key === 'a') {
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      gridStore.selectAllRows(tabId, sortedData.length);
    } else if (mod && !event.shiftKey && !event.altKey && key === 'c') {
      if (selectedRows.length === 0) return;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
      if ((window.getSelection()?.toString() ?? '') !== '') return;
      event.preventDefault();
      void copySelectedRows(getSelectedDocs(), false);
    } else if (event.key === 'Escape' && selectedRows.length > 0 && !contextMenu) {
      gridStore.clearSelection(tabId);
    }
  }

  function handleScroll(event: Event) {
    const target = event.target as HTMLDivElement;
    scrollTop = target.scrollTop;
  }

  function handleResize() {
    if (scrollContainer) {
      viewportHeight = scrollContainer.clientHeight;
    }
  }

  // Setup resize observer
  $effect(() => {
    if (scrollContainer) {
      viewportHeight = scrollContainer.clientHeight;

      const resizeObserver = new ResizeObserver(() => {
        handleResize();
      });
      resizeObserver.observe(scrollContainer);

      return () => resizeObserver.disconnect();
    }
  });

  // Event handlers
  function handleSort(columnKey: string) {
    gridStore.toggleSort(tabId, columnKey);
  }

  function handleColumnResize(columnKey: string, width: number) {
    gridStore.setColumnWidth(tabId, columnKey, width);
  }

  function handleDrill(field: string) {
    gridStore.drillInto(tabId, field);
    // Reset scroll position
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollTop = 0;
    }
  }

  function handleDrillBack() {
    gridStore.drillBack(tabId);
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollTop = 0;
    }
  }

  function handleDrillForward() {
    gridStore.drillForward(tabId);
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollTop = 0;
    }
  }

  function handleDrillSegment(index: number) {
    gridStore.drillToSegment(tabId, index);
    if (scrollContainer) {
      scrollContainer.scrollTop = 0;
      scrollTop = 0;
    }
  }

  function handleEdit(doc: Record<string, unknown>, fieldKey: string, value: unknown) {
    const fullPath = drilldownPath.length > 0 ? [...drilldownPath, fieldKey].join('.') : fieldKey;
    const docId = doc._docId ?? doc._id;
    const docIndex = typeof doc._docIndex === 'number' ? doc._docIndex : 0;
    editingField = {
      docId,
      docIndex,
      fieldPath: fullPath,
      value,
      cellType: detectCellType(value) as string,
    };
  }

  async function handleEditSaved() {
    editingField = null;
    // Re-execute the query at the current page to reload fresh data
    const query = queryStore.getQueryText(tabId);
    const pageSize = gridStore.getPageSize(tabId);
    await queryStore.loadPage(tabId, connectionId, database, query, results.page, pageSize);
  }

  function handlePageSizeChange(size: 50 | 100 | 250 | 500) {
    gridStore.setPageSize(tabId, size);
    if (onpagesizechange) {
      onpagesizechange(size);
    }
  }

  function handleRowContextMenu(doc: Record<string, unknown>, index: number, event: MouseEvent) {
    if (!selectedSet.has(index)) gridStore.selectRow(tabId, index);
    // Extract cell context from the right-clicked element
    const target = event.target as HTMLElement;
    const cell = target.closest('[data-field-key]') as HTMLElement | null;
    const fieldKey = cell?.dataset.fieldKey;

    contextMenu = {
      x: event.clientX,
      y: event.clientY,
      doc,
      fieldKey,
      value: fieldKey ? doc[fieldKey] : undefined,
    };
  }

  function buildContextMenuItems(ctx: ContextMenuState): MenuItem[] {
    const items: MenuItem[] = [];
    const copyItems: MenuItem[] = [];
    const hasCell = !!ctx.fieldKey;
    const doc = ctx.doc;

    if (hasCell && !readOnly) {
      // Edit Field
      items.push({
        label: 'Edit Field',
        shortcut: keybindingsStore.getFormatted('edit-field'),
        onclick: () => {
          const fieldKey = ctx.fieldKey!;
          const value = ctx.value;
          contextMenu = null;
          handleEdit(doc, fieldKey, value);
        },
      });
    }

    if (hasCell) {
      // Copy Value
      copyItems.push({
        label: 'Copy Value',
        onclick: () => {
          const value = ctx.value;
          contextMenu = null;
          navigator.clipboard.writeText(formatCellCopyValue(value));
        },
      });

      // Copy Field Path
      copyItems.push({
        label: 'Copy Field Path',
        onclick: () => {
          const fieldKey = ctx.fieldKey!;
          const fullPath =
            drilldownPath.length > 0 ? [...drilldownPath, fieldKey].join('.') : fieldKey;
          contextMenu = null;
          navigator.clipboard.writeText(fullPath);
        },
      });

      // Copy Sub-Document (only for objects/arrays)
      if (isDrillable(ctx.value)) {
        copyItems.push({
          label: 'Copy Sub-Document',
          onclick: () => {
            contextMenu = null;
            navigator.clipboard.writeText(formatSubDocumentAsJSON(ctx.value));
          },
        });
      }
    }

    // Copy Document as JSON (always available)
    copyItems.push({
      label: 'Copy Document as JSON',
      onclick: () => {
        contextMenu = null;
        navigator.clipboard.writeText(formatDocumentAsJSON(doc));
      },
    });

    // Copy Row(s) (⌥ alternate adds a header line)
    const selectedDocs = getSelectedDocs();
    const multi = selectedDocs.length > 1;
    const copyRows = async (includeHeaders: boolean) => {
      contextMenu = null;
      await copySelectedRows(multi ? selectedDocs : [doc], includeHeaders);
    };
    copyItems.push({
      label: multi ? 'Copy Rows' : 'Copy Row',
      onclick: () => copyRows(false),
      altLabel: multi ? 'Copy Rows with Headers' : 'Copy Row with Headers',
      altOnclick: () => copyRows(true),
    });

    // Copy _id (when document has _id)
    const docId = doc._docId ?? doc._id;
    if (docId !== undefined && docId !== null) {
      copyItems.push({
        label: 'Copy _id',
        onclick: () => {
          contextMenu = null;
          navigator.clipboard.writeText(formatIdCopyValue(docId));
        },
      });
    }

    items.push({ label: 'Copy', submenu: copyItems });

    if (readOnly) return items;

    // Edit Document as JSON
    items.push({
      label: 'Edit Document',
      shortcut: keybindingsStore.getFormatted('edit-document'),
      onclick: () => {
        contextMenu = null;
        openEditDocument(doc);
      },
      separator: true,
    });

    // Insert Document
    items.push({
      label: 'Insert Document',
      shortcut: keybindingsStore.getFormatted('insert-document'),
      onclick: () => {
        contextMenu = null;
        openInsertDocument();
      },
    });

    // Delete Document (with separator)
    items.push({
      label: 'Delete Document',
      onclick: () => {
        contextMenu = null;
        handleDeleteDocument(doc);
      },
      destructive: true,
      separator: true,
    });

    return items;
  }

  function handleDeleteDocument(doc: Record<string, unknown>) {
    deleteConfirmDoc = doc;
  }

  function handleKeyDown(event: KeyboardEvent) {
    // Only handle shortcuts when no dialog is open
    if (readOnly || editingField || jsonEditorState || deleteConfirmDoc) return;

    if (matchesBinding(event, keybindingsStore.getBinding('insert-document'))) {
      event.preventDefault();
      openInsertDocument();
    }
  }

  async function confirmDeleteDocument() {
    const doc = deleteConfirmDoc;
    deleteConfirmDoc = null;
    if (!doc) return;

    const docId = doc._docId ?? doc._id;

    try {
      await deleteDocument(connectionId, { database, collection, documentId: docId });
      appStore.notify('success', 'Document deleted');
      // Re-execute query to refresh results
      const query = queryStore.getQueryText(tabId);
      const pageSize = gridStore.getPageSize(tabId);
      await queryStore.loadPage(tabId, connectionId, database, query, results.page, pageSize);
    } catch (e) {
      appStore.notify('error', `Failed to delete document: ${(e as Error).message}`);
    }
  }
</script>

<svelte:window onkeydown={handleKeyDown} />

<!-- svelte-ignore a11y_no_static_element_interactions, a11y_no_noninteractive_tabindex -->
<div class="results-grid" bind:this={gridContainer} tabindex="-1" onkeydown={handleGridKeyDown}>
  <GridBreadcrumb
    path={drilldownPath}
    canBack={gridStore.canDrillBack(tabId)}
    canForward={gridStore.canDrillForward(tabId)}
    onback={handleDrillBack}
    onforward={handleDrillForward}
    onsegment={handleDrillSegment}
  />

  {#if sortedData.length === 0}
    <div class="empty-state">
      <svg width="48" height="48" viewBox="0 0 16 16" fill="currentColor" class="empty-icon">
        <path
          d="M2.5 1.75a.25.25 0 0 1 .25-.25h8.5a.25.25 0 0 1 .25.25v7.5a.25.25 0 0 1-.25.25h-8.5a.25.25 0 0 1-.25-.25Zm.25-1.75A1.75 1.75 0 0 0 1 1.75v7.5c0 .966.784 1.75 1.75 1.75h8.5A1.75 1.75 0 0 0 13 9.25v-7.5A1.75 1.75 0 0 0 11.25 0ZM0 12.75A1.75 1.75 0 0 0 1.75 14.5h8.5A1.75 1.75 0 0 0 12 12.75v-.5a.75.75 0 0 0-1.5 0v.5a.25.25 0 0 1-.25.25h-8.5a.25.25 0 0 1-.25-.25v-.5a.75.75 0 0 0-1.5 0Z"
        />
      </svg>
      <p class="empty-title">No documents found</p>
      <p class="empty-hint">Your query returned no results</p>
    </div>
  {:else}
    <div class="grid-viewport" bind:this={scrollContainer} onscroll={handleScroll}>
      <div class="grid-content" style="width: {Math.max(totalWidth, 100)}px;">
        <GridHeader
          {columns}
          sortColumn={sort.column}
          sortDirection={sort.direction}
          onsort={handleSort}
          onresize={handleColumnResize}
        />

        <div class="grid-body" style="height: {totalHeight}px;">
          {#each visibleRows as doc, i (visibleStart + i)}
            <GridRow
              {doc}
              {columns}
              offsetY={(visibleStart + i) * ROW_HEIGHT}
              rowIndex={visibleStart + i}
              selected={selectedSet.has(visibleStart + i)}
              onselect={(event) => handleRowSelect(visibleStart + i, event)}
              ondrill={handleDrill}
              onedit={readOnly ? undefined : (fieldKey, value) => handleEdit(doc, fieldKey, value)}
              oneditdocument={readOnly ? undefined : (d) => openEditDocument(d)}
              onrowcontextmenu={(event) => handleRowContextMenu(doc, visibleStart + i, event)}
            />
          {/each}
        </div>
      </div>
    </div>
  {/if}

  <GridPagination
    docCount={results.documents.length}
    page={results.page}
    pageSize={gridState.pageSize}
    hasMore={results.hasMore}
    {onpagechange}
    onpagesizechange={handlePageSizeChange}
  />
</div>

{#if contextMenu}
  <ContextMenu
    x={contextMenu.x}
    y={contextMenu.y}
    items={buildContextMenuItems(contextMenu)}
    onclose={() => (contextMenu = null)}
  />
{/if}

{#if editingField}
  <EditFieldDialog
    field={{
      connectionId,
      database,
      collection,
      docId: editingField.docId,
      fieldPath: editingField.fieldPath,
      value: editingField.value,
      cellType: detectCellType(editingField.value),
      queryText: activeQueryText,
    }}
    onclose={() => (editingField = null)}
    onsaved={handleEditSaved}
  />
{/if}

{#if jsonEditorState}
  <JsonEditorDialog
    mode={jsonEditorState.mode}
    {connectionId}
    {database}
    {collection}
    docId={jsonEditorState.docId}
    initialJson={jsonEditorState.initialJson}
    onclose={() => (jsonEditorState = null)}
    onsaved={handleJsonEditorSaved}
  />
{/if}

{#if deleteConfirmDoc}
  <ConfirmDialog
    title="Delete Document"
    message="Delete this document? This cannot be undone."
    confirmLabel="Delete"
    onconfirm={confirmDeleteDocument}
    oncancel={() => (deleteConfirmDoc = null)}
  />
{/if}

<style>
  .results-grid {
    display: flex;
    flex-direction: column;
    flex: 1;
    overflow: hidden;
    background-color: var(--color-bg-primary);
    outline: none;
  }

  .grid-viewport {
    flex: 1;
    overflow: auto;
    position: relative;
  }

  .grid-content {
    min-width: 100%;
  }

  .grid-body {
    position: relative;
    min-width: 100%;
  }

  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--space-sm);
    flex: 1;
    color: var(--color-text-muted);
  }

  .empty-icon {
    opacity: 0.3;
    margin-bottom: var(--space-xs);
  }

  .empty-title {
    font-size: var(--font-size-md);
    font-weight: var(--font-weight-medium);
  }

  .empty-hint {
    font-size: var(--font-size-sm);
    opacity: 0.7;
  }
</style>
