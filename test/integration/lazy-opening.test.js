const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

describe("SQLite View native opening", () => {
  let pack, main, directory, file, views;

  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    if (lumine.packages.isPackageLoaded("sqlite-view"))
      await lumine.packages.unloadPackage("sqlite-view");
    pack = await lumine.packages.activatePackage("sqlite-view");
    main = pack.mainModule;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-view-import-"));
    file = path.join(directory, "test.sqlite");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE sample(value TEXT);");
    db.close();
    views = [];
  });

  afterEach(async () => {
    for (const view of views) await view.destroy();
    await lumine.packages.unloadPackage("sqlite-view");
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync(os.tmpdir()), fs.realpathSync(directory));
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
      throw Error("Unsafe database fixture path");
    await fs.promises.rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  });

  async function holdImport(t) {
    const module = await main.importViewRuntime();
    const { promise, resolve } = Promise.withResolvers();
    t.mock.method(main, "importViewRuntime", () => promise);
    return () => resolve(module);
  }

  it("keeps synchronous deserialization and leaves ordinary files to their existing opener", async (t) => {
    t.mock.method(main, "importViewRuntime");
    const restored = main.deserialize({ path: file });
    views.push(restored);
    assert.equal(restored.then, undefined);
    const text = path.join(directory, "ordinary.txt");
    fs.writeFileSync(text, "ordinary text");
    const editor = await lumine.workspace.open(text);
    assert.equal(editor.getText(), "ordinary text");
    assert.equal(main.importViewRuntime.mock.callCount(), 0);
    editor.destroy();
  });

  it("shares native renderer loading and returns the current-generation pane item", async (t) => {
    t.mock.method(main, "importViewRuntime");
    await Promise.all([main.loadViewRuntime(), main.loadViewRuntime()]);
    assert.equal(main.importViewRuntime.mock.callCount(), 1);
    const view = await lumine.workspace.open(file);
    views.push(view);
    const View = require(path.join(pack.path, "lib/sqlite-view.js"));
    assert.equal(view instanceof View, true);
  });

  it("does not create an item after an opener is aborted while importing", async (t) => {
    const release = await holdImport(t);
    const controller = new AbortController();
    const pending = main.openDatabaseView(file, { signal: controller.signal });
    controller.abort();
    release();
    assert.equal(await pending, undefined);
  });

  it("does not publish a pane item from an unloaded package generation", async (t) => {
    const release = await holdImport(t);
    const pending = main.openDatabaseView(file);
    await lumine.packages.unloadPackage("sqlite-view");
    pack = await lumine.packages.activatePackage("sqlite-view");
    main = pack.mainModule;
    release();
    assert.equal(await pending, undefined);
    const view = await main.openDatabaseView(file);
    views.push(view);
    const View = require(path.join(pack.path, "lib/sqlite-view.js"));
    assert.equal(view instanceof View, true);
  });

  it("retries a failed renderer import on the next database open", async (t) => {
    const originalImportViewRuntime = main.importViewRuntime;
    t.mock.method(main, "importViewRuntime", async () => {
      throw new Error("Held database import failed");
    });
    await assert.rejects(
      main.openDatabaseView(file),
      (error) => error instanceof Error && error.message === "Held database import failed",
    );
    main.importViewRuntime.mock.mockImplementation(originalImportViewRuntime);
    views.push(await main.openDatabaseView(file));
    assert.equal(main.importViewRuntime.mock.callCount(), 2);
  });

  it("does not create a view for a file replaced while its renderer loads", async (t) => {
    const release = await holdImport(t);
    const pending = main.openDatabaseView(file);
    fs.writeFileSync(file, "replaced with ordinary text");
    release();
    assert.equal(await pending, undefined);
  });

  it("does not create into a presentation window closed while importing", async (t) => {
    const window = await lumine.workspace.openEditorWindow({ show: false });
    const release = await holdImport(t);
    const pending = main.openDatabaseView(file, { window });
    await lumine.workspace.discardEditorWindows();
    release();
    assert.equal(await pending, undefined);
  });
});
