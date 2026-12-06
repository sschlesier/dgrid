import { expect } from 'expect-webdriverio';
import {
  askAiChat,
  clearAndTypeQuery,
  configureAiProvider,
  connectToServer,
  createConnection,
  dispatchQueryEditorKey,
  expandTreeNode,
  openAiSettings,
  resetApp,
  s,
} from '../helpers.mjs';
import {
  cleanupDatabase,
  clearFakeAiRequests,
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
