import { fileURLToPath } from 'node:url';
import { expect } from 'expect-webdriverio';
import { selectors as s } from './selectors.mjs';
import { deleteAllConnections } from './runtime.mjs';

export async function resetApp() {
  await deleteAllConnections();
  await waitForAppReady();
  try {
    await browser.execute(() => window.localStorage.clear());
  } catch {
    // Some Tauri WebDriver sessions reject script execution while the webview is still settling.
  }
  // macOS needs the heavier session reset after shortcut editing, but Linux keeps the
  // webdriver plugin and app state healthier if we stay on the same session.
  if (process.platform === 'darwin') {
    await browser.reloadSession();
  } else {
    try {
      await browser.refresh();
    } catch {
      await browser.reloadSession();
    }
  }
  await waitForAppReady();
}

export async function waitForAppReady() {
  await $('body').waitForExist({ timeout: 8_000 });
  try {
    await s.header.root().waitForDisplayed({ timeout: 8_000 });
  } catch (error) {
    const source = await browser.getPageSource().catch(() => '');
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n\nPage source excerpt:\n${source.slice(0, 1200)}`
    );
  }
}

export async function createConnection({ name, host, port }) {
  await (await s.header.newConnectionButton()).click();
  await s.connectionDialog.overlay().waitForDisplayed({ timeout: 5_000 });
  await (await s.connectionDialog.nameInput()).setValue(name);
  await (await s.connectionDialog.hostInput()).setValue(host);
  await (await s.connectionDialog.portInput()).setValue(String(port));
  await (await s.connectionDialog.saveButton()).click();
  await s.connectionDialog.overlay().waitForDisplayed({ reverse: true, timeout: 5_000 });
}

export async function createConnectionViaUri({ name, uri }) {
  await (await s.header.newConnectionButton()).click();
  await s.connectionDialog.overlay().waitForDisplayed({ timeout: 5_000 });
  await (await s.connectionDialog.nameInput()).setValue(name);
  await (await s.connectionDialog.uriTab()).click();
  await (await s.connectionDialog.uriInput()).setValue(uri);
  await (await s.connectionDialog.saveButton()).click();
  await s.connectionDialog.overlay().waitForDisplayed({ reverse: true, timeout: 5_000 });
}

export async function connectToServer(connectionName) {
  const item = await s.sidebar.treeItem(connectionName);
  await item.click();
  await browser.waitUntil(async () => (await item.getAttribute('aria-expanded')) === 'true', {
    timeout: 10_000,
    timeoutMsg: `Connection ${connectionName} did not expand`,
  });
}

export async function expandTreeNode(name) {
  const item = await s.sidebar.treeItem(name);
  const currentState = await item.getAttribute('aria-expanded');
  if (currentState === 'true') {
    return;
  }
  const chevron = await item.$('.chevron');
  await chevron.click();
  await browser.waitUntil(async () => (await item.getAttribute('aria-expanded')) === 'true', {
    timeout: 10_000,
    timeoutMsg: `Tree node ${name} did not expand`,
  });
}

export async function clearAndTypeQuery(query) {
  const editor = await s.query.editorContainer();
  await browser.execute(
    (el, nextQuery) => {
      el.__dgridTest?.setValue(nextQuery);
    },
    editor,
    query
  );
}

export async function setQueryCursor(offset) {
  const editor = await s.query.editorContainer();
  await browser.execute(
    (el, nextOffset) => {
      el.__dgridTest?.setSelection(nextOffset);
    },
    editor,
    offset
  );
}

export async function focusQueryEditor() {
  const editor = await s.query.editorContent();
  await editor.click();
  return editor;
}

export async function dispatchQueryEditorCommand(type) {
  const editor = await s.query.editorContainer();
  await browser.execute(
    (el, eventType) => {
      el.dispatchEvent(
        new CustomEvent(eventType, {
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    },
    editor,
    type
  );
}

export async function dispatchQueryEditorKey({
  key,
  code = key,
  ctrl = false,
  meta = false,
  shift = false,
  alt = false,
}) {
  const editor = await s.query.editorContent();
  await browser.execute(
    (el, nextKey, nextCode, nextCtrl, nextMeta, nextShift, nextAlt) => {
      el.focus();
      el.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: nextKey,
          code: nextCode,
          ctrlKey: nextCtrl,
          metaKey: nextMeta,
          shiftKey: nextShift,
          altKey: nextAlt,
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    },
    editor,
    key,
    code,
    ctrl,
    meta,
    shift,
    alt
  );
}

export async function getAutocompleteOptionLabels() {
  return await browser.execute(() =>
    Array.from(document.querySelectorAll('.cm-tooltip-autocomplete .cm-completionLabel'))
      .map((element) => element.textContent?.trim() ?? '')
      .filter(Boolean)
  );
}

export async function contextClick(element, xOffset = 0, yOffset = 0) {
  await browser.execute(
    (el, offsetX, offsetY) => {
      const target = el;
      const rect = target.getBoundingClientRect();
      const clientX = Math.round(rect.left + rect.width / 2 + offsetX);
      const clientY = Math.round(rect.top + rect.height / 2 + offsetY);
      target.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          composed: true,
          button: 2,
          buttons: 2,
          clientX,
          clientY,
        })
      );
    },
    element,
    xOffset,
    yOffset
  );
}

export async function dispatchShortcut({
  key,
  code,
  meta = false,
  ctrl = false,
  shift = false,
  alt = false,
}) {
  await browser.execute(
    ({ nextKey, nextCode, nextMeta, nextCtrl, nextShift, nextAlt }) => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: nextKey,
          code: nextCode,
          metaKey: nextMeta,
          ctrlKey: nextCtrl,
          shiftKey: nextShift,
          altKey: nextAlt,
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    },
    {
      nextKey: key,
      nextCode: code,
      nextMeta: meta,
      nextCtrl: ctrl,
      nextShift: shift,
      nextAlt: alt,
    }
  );
}

export async function openContextMenuFromFocusedCell(element) {
  await element.click();
  await browser.execute((el) => {
    el.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'F10',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
  }, element);
  await s.contextMenu.menu().waitForDisplayed({ timeout: 5_000 });
}

export async function openContextMenuSubmenu(label) {
  await (await s.contextMenu.submenuParent(label)).click();
  await browser.waitUntil(async () => (await $$('.context-menu-submenu')).length > 0, {
    timeout: 5_000,
    timeoutMsg: `Submenu "${label}" did not open`,
  });
}

// Clicks a row's gutter cell, optionally with modifier keys (dispatched as DOM events)
export async function clickRowGutter(rowIndex, { shift = false, meta = false, ctrl = false } = {}) {
  const gutter = await s.results.gutterCell(rowIndex);
  await browser.execute(
    (el, mods) => {
      el.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          shiftKey: mods.shift,
          metaKey: mods.meta,
          ctrlKey: mods.ctrl,
        })
      );
    },
    gutter,
    { shift, meta, ctrl }
  );
}

// Dispatches contextmenu on the row element itself, so the target is not inside a cell
export async function openContextMenuOnRowBackground(rowIndex) {
  await dispatchContextMenu(await s.results.gridRow(rowIndex));
}

// For cells that drill down on click (objects, arrays), where F10 after a click isn't usable
export async function dispatchContextMenu(element) {
  await browser.execute((el) => {
    el.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 200,
        clientY: 200,
      })
    );
  }, element);
  await s.contextMenu.menu().waitForDisplayed({ timeout: 5_000 });
}

export async function openContextMenuOnElement(element) {
  await contextClick(element);
  await s.contextMenu.menu().waitForDisplayed({ timeout: 5_000 });
}

export async function openCollection(connectionName, database, collection) {
  await connectToServer(connectionName);
  await expect(s.sidebar.treeItem(database)).toBeDisplayed();
  await expandTreeNode(database);
  await expect(s.sidebar.treeItem('Collections')).toBeDisplayed();
  await expandTreeNode('Collections');
  await expect(s.sidebar.treeItem(collection)).toBeDisplayed();
  await (await s.sidebar.treeItem(collection)).click();
}

export async function openCollectionResults({ connectionName, database, collection, query }) {
  await openCollection(connectionName, database, collection);
  await clearAndTypeQuery(query);
  await (await s.query.executeButton()).click();
  await expect(s.results.gridViewport()).toBeDisplayed();
}

export async function openQueryHistory() {
  await (await s.history.toolbarButton()).click();
  await s.history.dropdown().waitForDisplayed({ timeout: 5_000 });
}

export async function editConnectionName(currentName, nextName) {
  await expect(s.sidebar.treeItem(currentName)).toBeDisplayed();
  await (await s.sidebar.actionButton('Edit connection')).click();
  await s.connectionDialog.overlay().waitForDisplayed({ timeout: 5_000 });
  await expect(s.connectionDialog.heading()).toHaveText('Edit Connection');
  await (await s.connectionDialog.nameInput()).clearValue();
  await (await s.connectionDialog.nameInput()).setValue(nextName);
  await (await s.connectionDialog.saveButton()).click();
  await s.connectionDialog.overlay().waitForDisplayed({ reverse: true, timeout: 5_000 });
}

export async function deleteConnectionFromDialog() {
  await s.connectionDialog.overlay().waitForDisplayed({ timeout: 5_000 });
  await browser.execute(() => {
    window.confirm = () => true;
  });
  await (await s.connectionDialog.deleteButton()).click();
}

export async function switchResultsView(name) {
  await (await s.results.viewButton(name)).click();
}

export async function openAiSettings() {
  await (await s.header.helpButton()).click();
  await expect(s.shortcutsModal.modal()).toBeDisplayed();
  await (await s.shortcutsModal.tab('AI')).click();
}

export async function configureAiProvider({ baseUrl, model }) {
  await openAiSettings();
  await (await s.aiSettings.baseUrlInput()).setValue(baseUrl);
  await (await s.aiSettings.modelInput()).setValue(model);
  await browser.keys('Escape');
  await expect(s.shortcutsModal.modal()).not.toBeDisplayed();
}

const FAKE_ACP_AGENT = fileURLToPath(new URL('../../scripts/fake-acp-agent.mjs', import.meta.url));

/** The command that starts the fake ACP agent (see scripts/fake-acp-agent.mjs). */
export function fakeAcpAgentCommand(mode = 'reply') {
  return `"${process.execPath}" "${FAKE_ACP_AGENT}" --mode ${mode}`;
}

/** Choose the local agent as the chat's provider, with a custom command. */
export async function configureLocalAgent({ command, test = false }) {
  await openAiSettings();
  await changeSelect(s.aiSettings.providerSelect(), 'agent');
  await (await s.aiSettings.customAgentRadio()).click();
  await (await s.aiSettings.agentCommandInput()).setValue(command);
  if (test) {
    await (await s.aiSettings.testButton()).click();
    await expect(s.aiSettings.testResult()).toHaveText(
      expect.stringContaining('Connection successful')
    );
  }
  await browser.keys('Escape');
  await expect(s.shortcutsModal.modal()).not.toBeDisplayed();
}

/** WebDriver option selection fires no change event here, so set the value and dispatch one. */
export async function changeSelect(select, value) {
  await browser.execute(
    (el, nextValue) => {
      el.value = nextValue;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    await select,
    String(value)
  );
}

export async function askAiChat(question, { level } = {}) {
  if (level) {
    await changeSelect(s.aiChat.levelSelect(), level);
    await expect(s.aiChat.shares()).toHaveText(
      expect.stringContaining(level === 2 ? 'collection names' : 'loaded results')
    );
  }
  const replyCount = (await $$('.ai-chat .ai-message.assistant:not(.ai-thinking)')).length;
  await (await s.aiChat.input()).setValue(question);
  await (await s.aiChat.sendButton()).click();
  await browser.waitUntil(
    async () => (await $$('.ai-chat .ai-message.assistant:not(.ai-thinking)')).length > replyCount,
    { timeout: 10_000, timeoutMsg: 'AI chat reply did not appear' }
  );
}

/** Drag the chat panel's left edge by `dx` pixels (negative widens it). */
export async function dragAiChatEdge(dx) {
  const handle = await s.aiChat.resizeHandle();
  await browser.execute(
    (el, offset) => {
      const { x } = el.getBoundingClientRect();
      const at = (clientX) => ({ bubbles: true, button: 0, clientX });
      el.dispatchEvent(new MouseEvent('mousedown', at(x)));
      window.dispatchEvent(new MouseEvent('mousemove', at(x + offset)));
      window.dispatchEvent(new MouseEvent('mouseup', at(x + offset)));
    },
    handle,
    dx
  );
}

export { s };
