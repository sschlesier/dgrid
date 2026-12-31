import { expect } from 'expect-webdriverio';
import {
  askAiChat,
  changeSelect,
  clearAndTypeQuery,
  configureAiProvider,
  configureLocalAgent,
  connectToServer,
  createConnection,
  dispatchQueryEditorKey,
  dragAiChatEdge,
  expandTreeNode,
  fakeAcpAgentCommand,
  openAiSettings,
  openCollection,
  openQueryHistory,
  resetApp,
  s,
  waitForAppReady,
} from '../helpers.mjs';
import {
  cleanupDatabase,
  clearFakeAiRequests,
  findDocuments,
  getFakeAiRequests,
  readRuntimeInfo,
  seedDatabase,
} from '../runtime.mjs';

const TEST_DB = 'e2e_ai_chat_test';
const TEST_COLLECTION = 'users';
const LONG_BIO = 'b'.repeat(300);
const SUGGESTED_QUERY = 'db.users.find({ age: { $gt: 26 } })';

async function lastUserMessage() {
  const requests = await getFakeAiRequests();
  expect(requests).toHaveLength(1);
  return requests[0].messages.at(-1).content;
}

describe('AI Chat', () => {
  let runtime;

  before(async () => {
    runtime = await readRuntimeInfo();
  });

  beforeEach(async () => {
    await cleanupDatabase(TEST_DB);
    await clearFakeAiRequests();
    await resetApp();
  });

  afterEach(async () => {
    await cleanupDatabase(TEST_DB);
  });

  it('asks at each level, sends only what the level allows, and inserts a tagged query', async () => {
    await seedDatabase(TEST_DB, TEST_COLLECTION, [
      { name: 'Alice', age: 30, bio: LONG_BIO },
      { name: 'Bob', age: 25 },
      { name: 'Carol', age: 41 },
    ]);
    await createConnection({
      name: 'AiChatTest',
      host: runtime.mongo.host,
      port: runtime.mongo.port,
    });
    await connectToServer('AiChatTest');
    await expect(s.sidebar.treeItem(TEST_DB)).toBeDisplayed();
    await expandTreeNode(TEST_DB);
    await expandTreeNode('Collections');
    await (await s.sidebar.treeItem(TEST_COLLECTION)).click();

    await clearAndTypeQuery(`db.${TEST_COLLECTION}.find({})`);
    await (await s.query.executeButton()).click();
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'));

    const editor = await s.query.editorContainer();
    await browser.waitUntil(
      async () =>
        await browser.execute((el) => el.__dgridTest?.getFieldNames().includes('age'), editor),
      { timeout: 10_000, timeoutMsg: 'Field names were not ready' }
    );

    await configureAiProvider({
      baseUrl: `http://${runtime.fakeAi.host}:${runtime.fakeAi.port}/v1`,
      model: 'fake-model',
    });

    await (await s.aiChat.toggleButton()).click();
    await expect(s.aiChat.panel()).toBeDisplayed();

    // Level 1: the query text only
    await askAiChat('What does this do?');
    await expect(s.aiChat.messages()).toHaveText(expect.stringContaining('Here is a query'));
    let message = await lastUserMessage();
    expect(message).toContain(`db.${TEST_COLLECTION}.find({})`);
    expect(message).not.toContain('collections:');
    expect(message).not.toContain('age:');
    expect(message).not.toContain('Alice');

    // Insert the tagged query
    await (await s.aiChat.insertButton()).click();
    await expect(s.query.editorContent()).toHaveText(SUGGESTED_QUERY);

    // Level 2: adds collection metadata with types, still no results
    await clearFakeAiRequests();
    await askAiChat('And now?', { level: 2 });
    message = await lastUserMessage();
    expect(message).toContain(SUGGESTED_QUERY);
    expect(message).toContain(`collections: ${TEST_COLLECTION}`);
    expect(message).toContain('- age:');
    expect(message).toContain('int');
    expect(message).not.toContain('Alice');

    // Level 3: adds the loaded results, trimmed
    await clearFakeAiRequests();
    await askAiChat('Anything odd in the data?', { level: 3 });
    message = await lastUserMessage();
    expect(message).toContain('Alice');
    expect(message).toContain('truncated');
    expect(message).toContain('300 chars in total');
    expect(message).not.toContain(LONG_BIO);
    await expect(s.aiChat.resultsIncluded()).toHaveText(expect.stringContaining('3 of 3'));
  });

  async function openUsers({ withOrders = false } = {}) {
    await seedDatabase(TEST_DB, TEST_COLLECTION, [
      { name: 'Alice', age: 30 },
      { name: 'Bob', age: 25 },
    ]);
    if (withOrders) {
      await seedDatabase(TEST_DB, 'orders', [{ product: 'Widget' }, { product: 'Gadget' }]);
    }
    await createConnection({
      name: 'AiChatTest',
      host: runtime.mongo.host,
      port: runtime.mongo.port,
    });
    await connectToServer('AiChatTest');
    await expect(s.sidebar.treeItem(TEST_DB)).toBeDisplayed();
    await expandTreeNode(TEST_DB);
    await expandTreeNode('Collections');
    await (await s.sidebar.treeItem(TEST_COLLECTION)).click();
    await configureAiProvider({
      baseUrl: `http://${runtime.fakeAi.host}:${runtime.fakeAi.port}/v1`,
      model: 'fake-model',
    });
  }

  it('answers with a local agent that ignores the tools, and cancels a question', async () => {
    await openUsers();
    await configureLocalAgent({ command: fakeAcpAgentCommand('reply'), test: true });
    await (await s.aiChat.toggleButton()).click();

    await askAiChat('Users over 26?', { level: 2 });

    await expect(s.aiChat.messages()).toHaveText(expect.stringContaining('Try this'));
    await expect(s.aiChat.toolsUnavailable()).toBeDisplayed();
    await (await s.aiChat.insertButton()).click();
    await expect(s.query.editorContent()).toHaveText(SUGGESTED_QUERY);
    expect(await getFakeAiRequests()).toHaveLength(0);

    await configureLocalAgent({ command: fakeAcpAgentCommand('hang') });
    await (await s.aiChat.input()).setValue('Take your time');
    await (await s.aiChat.sendButton()).click();
    await expect(s.aiChat.thinking()).toBeDisplayed();
    await (await s.aiChat.cancelButton()).click();

    await expect(s.aiChat.error()).toHaveText('Request cancelled');
    await expect(s.aiChat.thinking()).not.toBeDisplayed();
  });

  it('looks up another collection at Level 2 and shows the call', async () => {
    await openUsers({ withOrders: true });
    await (await s.aiChat.toggleButton()).click();

    await changeSelect(s.aiChat.levelSelect(), 2);
    await (await s.aiChat.input()).setValue(`LOOKUP ${TEST_DB}.orders`);
    await (await s.aiChat.sendButton()).click();

    // The call shows while the reply is still on its way
    await expect(s.aiChat.toolCallSummary()).toHaveText(expect.stringContaining('succeeded'));
    await expect(s.aiChat.thinking()).toBeDisplayed();
    await (await s.aiChat.thinking()).waitForExist({ reverse: true, timeout: 10_000 });

    await expect(s.aiChat.toolCallSummary()).toHaveText(expect.stringContaining('get_fields'));
    await expect(s.aiChat.toolCallSummary()).toHaveText(expect.stringContaining('"orders"'));
    await expect(s.aiChat.toolCallSummary()).toHaveText(expect.stringContaining('succeeded'));
    await (await s.aiChat.toolCallSummary()).click();
    await expect(s.aiChat.toolCallResult()).toHaveText(expect.stringContaining('product'));

    const requests = await getFakeAiRequests();
    expect(requests).toHaveLength(2);
    const result = requests[1].messages.at(-1);
    expect(result.role).toBe('tool');
    expect(result.content).toContain('product');
    expect(result.content).not.toContain('Widget');
  });

  it('lets a local agent list collections at Level 2 and shows the call', async () => {
    await openUsers({ withOrders: true });
    await configureLocalAgent({ command: fakeAcpAgentCommand('tools') });
    await (await s.aiChat.toggleButton()).click();

    await askAiChat(`LOOKUP ${TEST_DB}`, { level: 2 });

    // The reply is what the agent wrote after its call, built from the result
    await expect(s.aiChat.messages()).toHaveText(expect.stringContaining('Found:'));
    await expect(s.aiChat.messages()).toHaveText(expect.stringContaining('orders'));
    await expect(s.aiChat.messages()).not.toHaveText(expect.stringContaining('Let me look'));
    await expect(s.aiChat.toolCallSummary()).toHaveText(
      expect.stringContaining('list_collections')
    );
    await expect(s.aiChat.toolCallSummary()).toHaveText(expect.stringContaining('succeeded'));
    await expect(s.aiChat.toolsUnavailable()).not.toBeExisting();
  });

  it('loads the provider models, and the next chat request uses the picked one', async () => {
    await openUsers();

    await openAiSettings();
    await (await s.aiSettings.loadModelsButton()).click();
    await (await s.aiSettings.modelOption('fake-model-large')).click();
    await expect(s.aiSettings.modelInput()).toHaveValue('fake-model-large');
    await browser.keys('Escape');
    await expect(s.shortcutsModal.modal()).not.toBeDisplayed();

    await (await s.aiChat.toggleButton()).click();
    await askAiChat('Which model are you?');
    await browser.waitUntil(async () => (await getFakeAiRequests()).length === 1, {
      timeout: 5_000,
      timeoutMsg: 'The question was not sent',
    });
    expect((await getFakeAiRequests())[0].model).toBe('fake-model-large');
  });

  it('sends the current page of every result tab at Level 3 after Run All', async () => {
    await openUsers({ withOrders: true });

    await clearAndTypeQuery(`db.${TEST_COLLECTION}.find({})\ndb.orders.find({})`);
    await (await s.query.executeButton()).click();
    await expect(s.query.subResultTabs()).toBeDisplayed();

    await (await s.aiChat.toggleButton()).click();
    await askAiChat('Compare these', { level: 3 });

    const message = await lastUserMessage();
    expect(message).toContain(`Query 1: db.${TEST_COLLECTION}.find({})`);
    expect(message).toContain('Query 2: db.orders.find({})');
    expect(message).toContain('Alice');
    expect(message).toContain('Widget');
    await expect(s.aiChat.resultsIncluded()).toHaveText(expect.stringContaining('4 of 4'));
  });

  it('starts from the defaults, runs reads, confirms writes, and starts over', async () => {
    await openUsers();

    await openAiSettings();
    await changeSelect(s.aiSettings.defaultLevelSelect(), 2);
    await (await s.aiSettings.autoRunDefault()).click();
    await expect(s.aiSettings.autoInsertDefault()).toBeSelected();
    await browser.keys('Escape');
    await expect(s.shortcutsModal.modal()).not.toBeDisplayed();

    await (await s.aiChat.toggleButton()).click();
    await expect(s.aiChat.levelSelect()).toHaveValue('2');
    await expect(s.aiChat.autoInsertToggle()).toBeSelected();
    await expect(s.aiChat.autoRunToggle()).toBeSelected();

    // Leave the Run button on Run Current
    await (await s.query.executeDropdownToggle()).click();
    await (await s.query.executeDropdownItem('Run Current')).click();
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Bob'));

    // A read is inserted and run
    const read = 'db.users.find({ name: "Alice" })';
    await askAiChat(`SUGGEST ${read}`);
    await expect(s.query.editorContent()).toHaveText(read);
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'));
    await expect(s.results.gridViewport()).not.toHaveText(expect.stringContaining('Bob'));
    await expect(s.query.executeButton()).toHaveText(expect.stringContaining('Run Current'));
    await openQueryHistory();
    await expect(s.history.itemQuery()[0]).toHaveText(read);
    await (await s.history.toolbarButton()).click();

    // A delete is held; declining leaves the data alone
    const names = async () =>
      (await findDocuments(TEST_DB, TEST_COLLECTION)).map((doc) => doc.name).sort();
    await askAiChat('SUGGEST db.users.deleteMany({ name: "Alice" })');
    await expect(s.aiChat.runConfirm()).toBeDisplayed();
    expect(await names()).toEqual(['Alice', 'Bob']);
    await (await s.aiChat.dontRunButton()).click();
    await expect(s.aiChat.notRun()).toBeDisplayed();
    expect(await names()).toEqual(['Alice', 'Bob']);

    // Confirming a second one runs it
    await askAiChat('SUGGEST db.users.deleteMany({ name: "Bob" })');
    await expect(s.aiChat.runConfirm()).toBeDisplayed();
    expect(await names()).toEqual(['Alice', 'Bob']);
    await (await s.aiChat.runButton()).click();
    await browser.waitUntil(async () => (await names()).join() === 'Alice', {
      timeout: 10_000,
      timeoutMsg: 'The confirmed delete did not run',
    });

    // New chat clears the conversation and returns to the defaults
    await (await s.aiChat.autoRunToggle()).click();
    await (await s.aiChat.newChatButton()).click();
    await expect(s.aiChat.messages()).toHaveText('');
    await expect(s.aiChat.levelSelect()).toHaveValue('2');
    await expect(s.aiChat.autoRunToggle()).toBeSelected();
  });

  it('keeps a dragged chat width after a restart', async () => {
    await openUsers();
    await (await s.aiChat.toggleButton()).click();
    const width = async () => (await (await s.aiChat.panel()).getSize()).width;
    const before = await width();

    await dragAiChatEdge(-60);
    await browser.waitUntil(async () => (await width()) === before + 60, {
      timeout: 5_000,
      timeoutMsg: 'The chat panel did not widen',
    });

    await browser.reloadSession();
    await waitForAppReady();
    await openCollection('AiChatTest', TEST_DB, TEST_COLLECTION);
    await (await s.aiChat.toggleButton()).click();
    expect(await width()).toBe(before + 60);

    // As wide as it goes, the query panel keeps 400px
    await dragAiChatEdge(-5_000);
    await browser.waitUntil(async () => (await (await s.query.panel()).getSize()).width === 400, {
      timeout: 5_000,
      timeoutMsg: 'The query panel was not left 400px',
    });
    const toolbar = await s.query.toolbar();
    expect(await browser.execute((el) => el.scrollWidth <= el.clientWidth, toolbar)).toBe(true);
  });

  it('does not run a reply that arrives while a query is running', async () => {
    await openUsers();
    await clearAndTypeQuery('db.users.find({ $where: "sleep(4000) || true" })');
    await (await s.aiChat.toggleButton()).click();
    await (await s.aiChat.autoRunToggle()).click();
    await (await s.query.executeButton()).click();
    await expect(s.query.cancelButton()).toBeDisplayed();

    await askAiChat('SUGGEST db.users.find({ name: "Alice" })');

    await expect(s.aiChat.notRun()).toHaveText(expect.stringContaining('already running'));
    await expect(s.query.cancelButton()).toBeDisplayed();
  });

  it('neither runs nor offers a write that was queued for a hidden tab', async () => {
    await seedDatabase(TEST_DB, 'orders', [{ product: 'Widget' }]);
    await openUsers();
    await (await s.aiChat.toggleButton()).click();
    await (await s.aiChat.autoRunToggle()).click();
    await (await s.aiChat.input()).setValue('SUGGEST db.users.deleteMany({ name: "SLOW" })');
    await (await s.aiChat.sendButton()).click();

    await (await s.sidebar.treeItem('orders')).click();
    await browser.waitUntil(async () => (await getFakeAiRequests())[0]?.answered === true, {
      timeout: 10_000,
      timeoutMsg: 'The fake provider did not answer',
    });
    await (await s.tabs.tab(TEST_COLLECTION)).click();

    await expect(s.query.editorContent()).toHaveText('db.users.deleteMany({ name: "SLOW" })');
    await (await s.aiChat.toggleButton()).click();
    await expect(s.aiChat.panel()).toBeDisplayed();
    await expect(s.aiChat.runConfirm()).not.toBeExisting();
    await expect(s.results.gridViewport()).not.toBeExisting();
  });

  it('applies an auto-insert that arrived while another tab was shown', async () => {
    await seedDatabase(TEST_DB, 'orders', [{ product: 'Widget' }]);
    await openUsers();
    await expect(s.sidebar.treeItem('orders')).toBeDisplayed();

    const originalQuery = await (await s.query.editorContent()).getText();
    await (await s.aiChat.toggleButton()).click();
    const toggle = await s.aiChat.autoInsertToggle();
    if (!(await toggle.isSelected())) await toggle.click();

    await (await s.aiChat.input()).setValue('SLOW please');
    await (await s.aiChat.sendButton()).click();

    // Leave the tab before the reply arrives.
    await (await s.sidebar.treeItem('orders')).click();
    await expect(s.tabs.activeTab()).toHaveText(expect.stringContaining('orders'));
    await browser.waitUntil(async () => (await getFakeAiRequests()).length === 1, {
      timeout: 5_000,
      timeoutMsg: 'The question was not sent',
    });
    await expect(s.query.editorContent()).not.toHaveText(SUGGESTED_QUERY);

    // Wait for the reply to be sent while the orders tab is shown, then return to the users tab.
    await browser.waitUntil(async () => (await getFakeAiRequests())[0]?.answered === true, {
      timeout: 10_000,
      timeoutMsg: 'The fake provider did not answer',
    });
    await (await s.tabs.tab(TEST_COLLECTION)).click();
    await expect(s.query.editorContent()).toHaveText(SUGGESTED_QUERY);

    // One Undo restores the text from before the insert.
    await dispatchQueryEditorKey({
      key: 'z',
      code: 'KeyZ',
      ...(process.platform === 'darwin' ? { meta: true } : { ctrl: true }),
    });
    await expect(s.query.editorContent()).toHaveText(originalQuery);

    await (await s.tabs.tab('orders')).click();
    await expect(s.query.editorContent()).not.toHaveText(SUGGESTED_QUERY);
  });
});
