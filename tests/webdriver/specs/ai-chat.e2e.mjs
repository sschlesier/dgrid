import { expect } from 'expect-webdriverio';
import {
  askAiChat,
  clearAndTypeQuery,
  configureAiProvider,
  connectToServer,
  createConnection,
  expandTreeNode,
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
});
