function quoteXPath(text) {
  if (!text.includes("'")) {
    return `'${text}'`;
  }
  return `concat('${text.split("'").join(`', "'", '`)}')`;
}

export const selectors = {
  header: {
    root: () => $('header.header'),
    newConnectionButton: () => $('[title="Add new connection"]'),
    helpButton: () => $('.help-btn'),
    updateBadge: () => $('.update-badge'),
  },

  sidebar: {
    emptyState: () => $('aside.sidebar .empty-state'),
    treeItem: (name) =>
      $(`//*[@role="treeitem"][contains(normalize-space(.), ${quoteXPath(name)})]`),
    actionButton: (title) => $(`.action-btn[title="${title}"]`),
  },

  connectionDialog: {
    overlay: () => $('.dialog-overlay'),
    dialog: () => $('.dialog'),
    heading: () => $('.dialog-header h2'),
    nameInput: () => $('#name'),
    hostInput: () => $('#host'),
    portInput: () => $('#port'),
    testButton: () => $('button=Test Connection'),
    saveButton: () => $('button=Save'),
    deleteButton: () => $('button=Delete'),
    uriTab: () => $('[data-testid="uri-tab"]'),
    uriInput: () => $('[data-testid="uri-input"]'),
    testResultSuccess: () => $('.test-result.success'),
    testResultFailure: () => $('.test-result.failure'),
  },

  shortcutsModal: {
    overlay: () => $('.modal-overlay'),
    modal: () => $('.modal-overlay .modal'),
    heading: () => $('.modal-header h2'),
    tab: (label) => $(`button.tab-btn=${label}`),
    shortcutKeys: (id) => $(`[data-testid="shortcut-keys-${id}"]`),
    captureZone: () => $('[data-testid="capture-zone"]'),
    resetButton: (id) => $(`[data-testid="reset-${id}"]`),
  },

  query: {
    editorContainer: () => $('.editor-container'),
    editorContent: () => $('.cm-content'),
    executeButton: () => $('.execute-btn.split-main'),
    cancelButton: () => $('.query-panel .toolbar .cancel-btn'),
    panel: () => $('.query-panel'),
    toolbar: () => $('.query-panel .toolbar'),
    executeDropdownToggle: () => $('.execute-btn.split-dropdown'),
    executeDropdown: () => $('.execute-dropdown'),
    executeDropdownItem: (label) =>
      $(
        `//*[contains(@class, "execute-dropdown")]//*[contains(@class, "dropdown-item")][.//*[contains(normalize-space(.), ${quoteXPath(label)})]]`
      ),
    errorDisplay: () => $('.error-display'),
    subResultTabs: () => $('.sub-result-tabs'),
    subResultTab: (index) => $$('.sub-result-tab')[index],
    subResultTabWithError: () => $('.sub-result-tab.has-error'),
    autocomplete: () => $('.cm-tooltip-autocomplete'),
    autocompleteOption: (label) =>
      $(
        `//*[contains(@class, "cm-tooltip-autocomplete")]//*[contains(@class, "cm-completionLabel")][contains(normalize-space(.), ${quoteXPath(label)})]`
      ),
    autocompleteSelectedOption: () =>
      $('.cm-tooltip-autocomplete [aria-selected="true"] .cm-completionLabel'),
    formatButton: () => $('.toolbar-btn[title*="Format Query"]'),
    formatAssist: () => $('.format-assist'),
    formatAssistSuggestion: (label) =>
      $(
        `//*[contains(@class, "format-assist")]//button[contains(@class, "format-assist-btn")][normalize-space(.)=${quoteXPath(label)}]`
      ),
  },

  aiChat: {
    toggleButton: () => $('.toolbar-btn.ai-chat-btn'),
    panel: () => $('[data-testid="ai-chat"]'),
    levelSelect: () => $('.ai-chat .ai-level'),
    autoInsertToggle: () => $('.ai-chat .ai-auto-insert input'),
    shares: () => $('[data-testid="ai-shares"]'),
    input: () => $('.ai-chat .ai-input'),
    sendButton: () => $('.ai-chat .ai-send'),
    messages: () => $('[data-testid="ai-messages"]'),
    insertButton: () => $('.ai-chat .ai-insert'),
    resultsIncluded: () => $('[data-testid="ai-results-included"]'),
    error: () => $('[data-testid="ai-error"]'),
    autoRunToggle: () => $('.ai-chat .ai-auto-run input'),
    newChatButton: () => $('.ai-chat .ai-new-chat'),
    runConfirm: () => $('[data-testid="ai-run-confirm"]'),
    runButton: () => $('.ai-chat .ai-run-yes'),
    dontRunButton: () => $('.ai-chat .ai-run-no'),
    notRun: () => $('[data-testid="ai-not-run"]'),
    resizeHandle: () => $('[data-testid="ai-resize"]'),
    toolCall: () => $('[data-testid="ai-tool-call"]'),
    thinking: () => $('.ai-chat .ai-thinking'),
    toolCallSummary: () => $('[data-testid="ai-tool-call"] summary'),
    toolCallResult: () => $('[data-testid="ai-tool-result"]'),
    toolsUnavailable: () => $('[data-testid="ai-tools-unavailable"]'),
    cancelButton: () => $('//*[@data-testid="ai-chat"]//button[normalize-space(.)="Cancel"]'),
  },

  aiSettings: {
    defaultLevelSelect: () => $('#ai-default-level'),
    autoInsertDefault: () => $('[data-testid="ai-auto-insert"]'),
    autoRunDefault: () => $('[data-testid="ai-auto-run"]'),
    baseUrlInput: () => $('#ai-base-url'),
    modelInput: () => $('#ai-model'),
    loadModelsButton: () => $('button=Load models'),
    providerSelect: () => $('#ai-provider'),
    customAgentRadio: () => $('[data-testid="ai-agent-custom-radio"]'),
    agentCommandInput: () => $('#ai-agent-command'),
    testButton: () => $('button=Test connection'),
    testResult: () => $('[data-testid="ai-test-result"]'),
    modelOption: (id) =>
      $(`//*[@id="ai-model-options"]//*[@role="option"][normalize-space(.)=${quoteXPath(id)}]`),
  },

  tabs: {
    bar: () => $('.tabbar'),
    all: () => $$('.tabbar [role="tab"]'),
    tab: (name) => $(`//*[@role="tab"][contains(normalize-space(.), ${quoteXPath(name)})]`),
    activeTab: () => $('.tab.active'),
    closeButton: (name) =>
      $(
        `//*[@role="tab"][contains(normalize-space(.), ${quoteXPath(name)})]//*[contains(@class, "tab-close")]`
      ),
    newTabButton: () => $('.new-tab-btn'),
  },

  results: {
    container: () => $('.results-container'),
    gridViewport: () => $('.grid-viewport'),
    gridRow: (index) => $(`.grid-row[data-row-index="${index}"]`),
    gutterCell: (index) => $(`.grid-row[data-row-index="${index}"] .row-gutter`),
    selectedRows: () => $$('.grid-row.selected'),
    gridCell: () => $$('.grid-cell'),
    gridCellWithText: (text) =>
      $(
        `//*[contains(@class, "grid-cell")]//*[contains(normalize-space(.), ${quoteXPath(text)})]/ancestor::*[contains(@class, "grid-cell")]`
      ),
    gridCellByField: (fieldKey) =>
      $(`.grid-row[data-row-index="0"] [data-field-key="${fieldKey}"]`),
    viewSelector: () => $('.view-selector'),
    viewButton: (name) => $(`.view-btn[title="${name} View"]`),
    pagination: () => $('.pagination'),
    paginationCount: () => $('.pagination .count'),
    pageInfo: () => $('.page-info'),
    nextPageButton: () => $('.page-nav .nav-btn[title="Next page"]'),
    jsonView: () => $('.json-view'),
    treeView: () => $('.tree-view'),
    exportButton: () => $('.export-main-btn'),
  },

  contextMenu: {
    menu: () => $('.context-menu'),
    item: (label) =>
      $(
        `//*[contains(@class, "context-menu")]//button[contains(@class, "context-menu-item")][.//span[contains(@class, "context-menu-label")][normalize-space(.)=${quoteXPath(label)}]]`
      ),
    hint: (label) =>
      $(
        `//*[contains(@class, "context-menu")]//button[contains(@class, "context-menu-item")][.//span[contains(@class, "context-menu-label")][normalize-space(.)=${quoteXPath(label)}]]//span[contains(@class, "context-menu-hint")]`
      ),
    submenuParent: (label) =>
      $(
        `//*[contains(@class, "context-menu")]//button[contains(@class, "has-submenu")][contains(normalize-space(.), ${quoteXPath(label)})]`
      ),
    separator: () => $('.context-menu-separator'),
  },

  serverInfoDialog: {
    dialog: () => $('.server-info-dialog'),
    version: () => $('[data-testid="server-info-version"]'),
    closeButton: () => $('[data-testid="server-info-close"]'),
  },

  confirmDialog: {
    overlay: () =>
      $(`//div[contains(@class, "dialog-overlay")][.//h2[normalize-space(.)='Delete Document']]`),
    confirmButton: () =>
      $(
        `//div[contains(@class, "dialog-overlay")][.//h2[normalize-space(.)='Delete Document']]//button[normalize-space(.)='Delete']`
      ),
    cancelButton: () =>
      $(
        `//div[contains(@class, "dialog-overlay")][.//h2[normalize-space(.)='Delete Document']]//button[normalize-space(.)='Cancel']`
      ),
  },

  editDialog: {
    overlay: () =>
      $(`//div[contains(@class, "dialog-overlay")][.//h2[normalize-space(.)='Edit Field']]`),
    fieldPath: () => $('.field-path-display'),
    typeSelect: () => $('#field-type'),
    valueInput: () => $('#field-value'),
    saveButton: () => $('.save-btn'),
    cancelButton: () => $('.dialog-footer .cancel-btn'),
    missingIdWarning: () => $('[data-testid="edit-warning-missing-id"]'),
    idManipulatedWarning: () => $('[data-testid="edit-warning-id-manipulated"]'),
    updatePreview: () => $('[data-testid="update-preview"]'),
    copyPreviewButton: () => $('.copy-preview-btn'),
  },

  exportOverlay: {
    overlay: () => $('.export-overlay'),
    status: () => $('.export-status'),
    cancelButton: () => $('.export-overlay .cancel-btn'),
  },

  statusBar: {
    center: () => $('.statusbar-center'),
  },

  notification: {
    all: () => $$('.notification'),
    message: () => $$('.notification .notification-message'),
    withText: (text) =>
      $(
        `//*[contains(@class, "notification")]//*[contains(@class, "notification-message")][contains(normalize-space(.), ${quoteXPath(text)})]`
      ),
  },

  tooltip: {
    collection: () => $('.collection-tooltip'),
  },

  history: {
    toolbarButton: () =>
      $(
        `//*[contains(@class, "toolbar-btn")][.//*[contains(normalize-space(.), ${quoteXPath('History')})]]`
      ),
    dropdown: () => $('.history-dropdown'),
    item: () => $$('.history-item'),
    activeItem: () => $('.history-item.active'),
    itemQuery: () => $$('.item-query'),
    clearButton: () => $('.clear-btn'),
    emptyState: () => $('.empty-history'),
    filterInput: () => $('.history-filter input'),
    filterClearButton: () => $('.history-filter .filter-clear'),
    noMatches: () =>
      $(
        `//*[contains(@class, "empty-history")][contains(normalize-space(.), ${quoteXPath('No matching queries')})]`
      ),
  },
};
