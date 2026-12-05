import { expect } from 'expect-webdriverio';
import {
  clearAndTypeQuery,
  createConnection,
  openCollection,
  openContextMenuOnElement,
  resetApp,
  s,
  switchResultsView,
} from '../helpers.mjs';
import { cleanupDatabase, readRuntimeInfo, seedDatabase } from '../runtime.mjs';

const TEST_DB = 'e2e_shell_mode_test';
const TEST_COLLECTION = 'users';

describe('Shell Mode', () => {
  let runtime;

  before(async () => {
    runtime = await readRuntimeInfo();
  });

  beforeEach(async () => {
    await cleanupDatabase(TEST_DB);
    await resetApp();
  });

  afterEach(async () => {
    await cleanupDatabase(TEST_DB);
  });

  async function openShellTab(collection = TEST_COLLECTION) {
    await seedDatabase(TEST_DB, collection, [
      { name: 'Alice', age: 30 },
      { name: 'Bob', age: 25 },
    ]);
    const connectionName = `ShellTest-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await createConnection({
      name: connectionName,
      host: runtime.mongo.host,
      port: runtime.mongo.port,
    });
    await openCollection(connectionName, TEST_DB, collection);
    await expect(s.query.runScriptButton()).toBeDisplayed();
  }

  async function runScript(script) {
    await clearAndTypeQuery(script);
    await (await s.query.runScriptButton()).click();
  }

  // `stats` is also a method of mongosh's `db`
  for (const collection of [TEST_COLLECTION, 'stats']) {
    it(`runs the prefilled query of the ${collection} collection without switching mode`, async () => {
      await openShellTab(collection);

      await (await s.query.runScriptButton()).click();

      // The first mongosh launch is slow
      await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'), {
        wait: 20_000,
      });
      await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Bob'));
    });
  }

  it('shows one result tab per statement, labelled from the statement text', async () => {
    await openShellTab();

    await runScript(`const n = 2; db.${TEST_COLLECTION}.find({}); n * 3`);

    // The first mongosh launch is slow
    await expect(s.query.subResultTabs()).toBeDisplayed({ wait: 20_000 });
    await expect(s.query.subResultTab(0)).toHaveText(
      expect.stringContaining(`db.${TEST_COLLECTION}.find({})`)
    );
    await expect(s.query.subResultTab(1)).toHaveText(expect.stringContaining('n * 3'));
    await expect(s.query.subResultTab(1)).toHaveAttribute('title', 'n * 3');

    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'));

    await (await s.query.subResultTab(1)).click();
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('value'));
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('6'));
  });

  it('renders a shell result in the JSON and Tree views', async () => {
    await openShellTab();
    await runScript(`db.${TEST_COLLECTION}.find({})`);
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'), {
      wait: 20_000,
    });

    await switchResultsView('JSON');
    await expect(s.results.container()).toHaveText(expect.stringContaining('Alice'));

    await switchResultsView('Tree');
    await expect(s.results.treeView()).toBeDisplayed();
    await expect(s.results.treeView()).toHaveText(expect.stringContaining('3 fields'));
  });

  it('shows the thrown error message in the error display', async () => {
    await openShellTab();

    await runScript('throw new Error("shell boom")');

    await expect(s.query.errorDisplay()).toBeDisplayed();
    await expect(s.query.errorDisplay()).toHaveText(expect.stringContaining('shell boom'));
  });

  it('shows a finished-without-results notice for a script that reports nothing', async () => {
    await openShellTab();

    await runScript('const quiet = 1;');

    await expect(s.query.emptyResults()).toHaveText(
      expect.stringContaining('Script finished with no results')
    );
  });

  it('cancels a sleeping script and returns to idle without an error', async () => {
    await openShellTab();

    await runScript('sleep(10000)');
    await expect(s.query.cancelButton()).toBeDisplayed();

    await (await s.query.cancelButton()).click();

    await (
      await s.query.cancelButton()
    ).waitForDisplayed({
      reverse: true,
      timeout: 5_000,
      timeoutMsg: 'The script was still running 5 s after Cancel',
    });
    await expect(s.query.runScriptButton()).toBeDisplayed();
    await expect(s.query.errorDisplay()).not.toBeDisplayed();
  });

  it('offers no edit, insert or delete entries on a shell result', async () => {
    await openShellTab();
    await runScript(`db.${TEST_COLLECTION}.find({})`);
    await expect(s.results.gridViewport()).toHaveText(expect.stringContaining('Alice'), {
      wait: 20_000,
    });

    await openContextMenuOnElement(await s.results.gridCellByField('name'));

    await expect(s.contextMenu.submenuParent('Copy')).toBeDisplayed();
    await expect(s.contextMenu.item('Edit Field')).not.toBeDisplayed();
    await expect(s.contextMenu.item('Edit Document')).not.toBeDisplayed();
    await expect(s.contextMenu.item('Insert Document')).not.toBeDisplayed();
    await expect(s.contextMenu.item('Delete Document')).not.toBeDisplayed();
  });
});
