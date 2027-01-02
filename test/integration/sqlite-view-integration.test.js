const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const dataPageReady = require("./data-page-ready");

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-view-ui-spec-"));
  const databasePath = path.join(directory, "catalog.sqlite");
  const invalidPath = path.join(directory, "not-a-database.db");
  const corruptPath = path.join(directory, "corrupt.sqlite");
  const customPath = path.join(directory, "catalog.SQLITE-COPY");
  const database = new DatabaseSync(databasePath);
  const wideColumns = Array.from({ length: 99 }, (_, index) => `c${index + 1} INTEGER`).join(", ");
  database.exec(
    `CREATE TABLE records(id INTEGER PRIMARY KEY, name TEXT);
     INSERT INTO records VALUES(1, 'displacements_increment'), (2, 'two');
     WITH RECURSIVE sequence(value) AS (VALUES(3) UNION ALL SELECT value + 1 FROM sequence WHERE value < 300)
     INSERT INTO records SELECT value, 'row-' || value FROM sequence;
     CREATE INDEX records_name_index ON records(name);
     CREATE TABLE wide(id INTEGER PRIMARY KEY, ${wideColumns});
     INSERT INTO wide(id, c65, c97) VALUES(1, 65, 97);`,
  );
  database.close();
  fs.copyFileSync(databasePath, customPath);
  fs.writeFileSync(invalidPath, "plain text", "utf8");
  const corrupt = Buffer.alloc(100);
  Buffer.from("SQLite format 3\0", "binary").copy(corrupt);
  fs.writeFileSync(corruptPath, corrupt);
  return { directory, databasePath, invalidPath, corruptPath, customPath };
}

describe("SQLite View integration", () => {
  let files;
  let SQLiteView;
  let main;
  let children;

  // Closing a detached window removes its item before teardown. Remember
  // its workers while the view is live, before destroy clears the client.
  function trackWorkers(item) {
    const client = item.component?.client;
    for (const task of [client?.task, client?.queryTask, client?.countTask]) {
      if (task?.childProcess) children.add(task.childProcess);
    }
  }

  it(
    "publishes cached database information and refreshes metadata with its catalog",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const rows = item.getMetadata()[0].rows;
      assert.equal(rows.find((row) => row.id === "read-only").value, true);
      assert.equal(rows.find((row) => row.id === "encoding").value, "UTF-8");
      assert.match(rows.find((row) => row.id === "sqlite-version").value, /^\d+\.\d+/);
      const changed = testContext.mock.fn();
      const lease = item.onDidChangeMetadata(changed);
      try {
        await item.component.loadCatalog();
        globalThis.assertCalledWith(changed);
        lease.dispose();
        changed.mock.resetCalls();
        await item.component.loadCatalog();
        assert.equal(changed.mock.callCount(), 0);
      } finally {
        lease.dispose();
      }
    },
  );

  it(
    "walks directly across expanded and collapsed schema groups without scanning every row",
    { timeout: 15000 },
    async ({ mock }) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      const tree = component.refs.sidebar;
      const tables = tree.querySelector('[data-group="Tables"]');
      const indexes = tree.querySelector('[data-group="Indexes"]');
      const lastTable = tables.parentElement.lastElementChild;
      const scan = mock.method(tree, "querySelectorAll");
      tree.focus();
      component.moveSchema(1);
      assert.equal(document.activeElement, tables);
      component.moveSchema(-1);
      assert.equal(document.activeElement, tables);
      lastTable.focus();
      component.moveSchema(1);
      assert.equal(document.activeElement, indexes);
      component.moveSchema(-1);
      assert.equal(document.activeElement, lastTable);
      tables.focus();
      component.schemaLeft();
      await component.patch();
      assert.equal(tables.getAttribute("aria-expanded"), "false");
      component.moveSchema(1);
      assert.equal(document.activeElement, indexes);
      component.moveSchema(-1);
      assert.equal(document.activeElement, tables);
      component.schemaRight();
      await component.patch();
      component.moveSchema(1);
      assert.equal(document.activeElement.dataset.object, "records");
      assert.equal(scan.mock.callCount(), 0);
    },
  );

  it(
    "moves schema focus and sidebar dragging into its detached document",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const extra = await lumine.workspace.detachItem(item);
      try {
        const component = item.component;
        const document = extra.getDocument();
        const window = extra.getDOMWindow();
        const items = component.refs.sidebar.querySelectorAll('[role="treeitem"]');
        assert.ok(items.length > 1);
        items[0].focus();
        component.moveSchema(1);
        assert.equal(document.activeElement, items[1]);
        assert.equal(component.headerResizeObserver instanceof window.ResizeObserver, true);
        const left = component.refs.layout.getBoundingClientRect().left;
        component.setSidebarWidth(200);
        component.startSidebarResize(new window.MouseEvent("mousedown", { button: 0 }));
        window.dispatchEvent(
          new window.MouseEvent("mousemove", { clientX: left + 240, buttons: 1 }),
        );
        await new Promise((resolve) => window.requestAnimationFrame(resolve));
        assert.equal(component.sidebarWidth, 240);
        await lumine.workspace.attachWindow(extra);
        assert.equal(component.resizingSidebar, false);
      } finally {
        await lumine.workspace.discardEditorWindows();
      }
    },
  );

  it(
    "retires queued filter focus and unfinished patches when the view changes windows",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      const patch = testContext.mock.method(component, "patch", async () => {});
      const oldFrames = [];
      const oldFrame = testContext.mock.method(window, "requestAnimationFrame", (callback) => {
        oldFrames.push(callback);
        return -oldFrames.length;
      });
      await component.applyFilter();
      await component.applyFilter();
      assert.equal(oldFrames.length, 1);
      oldFrame.mock.restore();

      const pendingPatch = Promise.withResolvers();
      patch.mock.mockImplementation(() => pendingPatch.promise);
      const oldFocus = component.applyFilter();
      patch.mock.mockImplementation(async () => {});
      const extra = await lumine.workspace.detachItem(item);
      try {
        const focus = testContext.mock.method(component.refs.filterColumn, "focus", () => {});
        const frames = [];
        const frame = testContext.mock.method(
          extra.getDOMWindow(),
          "requestAnimationFrame",
          (callback) => {
            frames.push(callback);
            return -frames.length;
          },
        );
        try {
          pendingPatch.resolve();
          await oldFocus;
          for (const callback of oldFrames) callback(0);
          assert.equal(focus.mock.callCount(), 0);
          assert.deepEqual(frames, []);

          await component.applyFilter();
          assert.equal(frames.length, 1);
          frames[0](1);
          assert.deepEqual(globalThis.callArgs(focus), [[{ preventScroll: true }]]);
        } finally {
          frame.mock.restore();
        }
      } finally {
        await lumine.workspace.discardEditorWindows();
      }
    },
  );

  async function waitForDataView(item, message = "the SQLite view") {
    await conditionPromise(() => {
      const component = item.component;
      return Boolean(dataPageReady(component) && component.refs.applyFilter?.disabled === false);
    }, message);
    trackWorkers(item);
  }

  async function waitForQueryView(item, rowCount, message = "the SQLite query result") {
    await conditionPromise(() => {
      const component = item.component;
      const grid = component?.refs?.queryGrid;
      return Boolean(
        component &&
        !component.queryRunning &&
        component.queryRows.length === rowCount &&
        grid?.rowCount === rowCount &&
        grid.columns.length === component.queryColumns.length,
      );
    }, message);
    trackWorkers(item);
  }

  beforeEach(async () => {
    children = new Set();
    globalThis.attachToDOM(lumine.views.getView(lumine.workspace));
    files = fixture();
    const pack = await lumine.packages.activatePackage("sqlite-view");
    main = pack.mainModule;
    SQLiteView = require("../../lib/sqlite-view");
  });

  afterEach(async () => {
    lumine.config.unset("sqlite-view.additionalExtensions");
    for (const item of lumine.workspace.getPaneItems()) {
      if (!item.getPath?.()?.startsWith(files.directory)) continue;
      trackWorkers(item);
      item.destroy?.();
    }
    await lumine.packages.deactivatePackage("sqlite-view");
    if (children.size) {
      await conditionPromise(
        () => [...children].every((child) => child.exitCode != null || child.signalCode != null),
        "SQLite child processes to exit",
      );
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(files.directory, { recursive: true, force: true });
  });

  it(
    "registers the menu and keymap commands on the database and its grid",
    { timeout: 15000 },
    async (t) => {
      const etch = require("@lumine-code/etch");
      const previous = etch.getScheduler();
      t.after(() => etch.setScheduler(previous));
      etch.setScheduler(null);
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      assert.equal(etch.getScheduler(), lumine.views);
      const commands = (target) =>
        new Set(lumine.commands.findCommands({ target }).map(({ name }) => name));
      const view = commands(item.element);
      const grid = commands(item.component.refs.dataGrid.element);
      const menus = require("../../menus/main.json");
      const keymaps = require("../../keymaps/main.json");
      const named = new Set([
        ...menus.menu[0].submenu[0].submenu.map((item) => item.command),
        ...menus["context-menu"][".sqlite-view-grid"].map((item) => item.command),
        ...Object.values(keymaps).flatMap(Object.values),
      ]);
      for (const command of named) {
        if (!command?.startsWith("sqlite-view:")) continue;
        assert.equal(grid.has(command), true, command);
        assert.equal(view.has(command), !command.startsWith("sqlite-view:grid-"), command);
      }
      assert.equal(grid.has("sqlite-view:toggle"), false);
    },
  );

  it(
    "limits database commands to the invoking database view",
    { timeout: 15000 },
    async (testContext) => {
      const view = await lumine.workspace.open(files.databasePath);
      const focus = testContext.mock.method(view, "focusQuery", () => {});
      const editor = await lumine.workspace.open();
      const command = "sqlite-view:focus-query";
      assert.equal(lumine.commands.canDispatch(editor.element, command), false);
      assert.equal(lumine.commands.canDispatch(lumine.workspace.getElement(), command), false);
      assert.equal(lumine.commands.canDispatch(view.element, command), true);
      lumine.commands.dispatch(view.element, command);
      assert.equal(focus.mock.callCount(), 1);
      editor.destroy();
    },
  );

  it("claims only supported files with a SQLite header", { timeout: 15000 }, async () => {
    assert.equal(main.hasSQLiteHeader(files.databasePath), true);
    assert.equal(main.hasSQLiteHeader(files.invalidPath), false);

    const databaseItem = await lumine.workspace.open(files.databasePath);
    assert.equal(databaseItem instanceof SQLiteView, true);
    try {
      await conditionPromise(
        () => databaseItem.component?.catalog || databaseItem.component?.error,
        "the SQLite catalog or error",
      );
    } catch (error) {
      const client = databaseItem.component?.client;
      throw new Error(
        `${error.message}; active=${client?.active}; pending=${client?.pending?.size}; queue=${client?.queue?.length}; task=${Boolean(client?.task)}; running=${client?.task?.isChildRunning?.()}`,
        { cause: error },
      );
    }
    assert.equal(databaseItem.component.error, null);
    assert.equal(
      databaseItem.component.catalog.objects.some((object) => object.name === "records"),
      true,
    );
    await conditionPromise(() => databaseItem.component.description, "the selected SQLite object");
    assert.equal(databaseItem.component.description.name, "records");

    const otherItem = await lumine.workspace.open(files.invalidPath);
    assert.equal(otherItem instanceof SQLiteView, false);

    const corruptItem = await lumine.workspace.open(files.corruptPath);
    assert.equal(corruptItem instanceof SQLiteView, true);
    await conditionPromise(() => corruptItem.component?.error, "the corrupt database error");
    assert.notEqual(corruptItem.component.error.code, undefined);
  });

  it(
    "lists a database opener using only its filename and header",
    { timeout: 15000 },
    (testContext) => {
      const open = testContext.mock.method(main, "openDatabaseView");
      const load = testContext.mock.method(main, "loadViewRuntime");
      assert.deepEqual(lumine.workspace.getAvailablePathOpeners(files.databasePath), [
        {
          id: "sqlite-view",
          label: "SQLite View",
          isDefault: true,
          destinations: ["current", "new-window", "detached-window"],
        },
        {
          id: "text-editor",
          label: "Text Editor",
          isDefault: false,
          destinations: ["current", "new-window", "detached-window"],
        },
      ]);
      assert.deepEqual(lumine.workspace.getAvailablePathOpeners(files.invalidPath), [
        {
          id: "text-editor",
          label: "Text Editor",
          isDefault: true,
          destinations: ["current", "new-window", "detached-window"],
        },
      ]);
      assert.equal(open.mock.callCount(), 0);
      assert.equal(load.mock.callCount(), 0);
    },
  );

  it(
    "opens configured additional extensions after normalizing them",
    { timeout: 15000 },
    async () => {
      assert.equal(main.normalizeExtension(" *.SQLITE-COPY "), ".sqlite-copy");
      assert.equal(main.normalizeExtension("data"), ".data");
      assert.equal(main.normalizeExtension("../unsafe"), null);
      assert.equal(main.normalizeExtension("."), null);
      assert.equal(main.isSupportedPath(files.customPath), false);

      lumine.config.set("sqlite-view.additionalExtensions", [
        "*.SQLITE-COPY",
        ".sqlite.backup",
        "../unsafe",
      ]);

      assert.deepEqual(
        main.configuredExtensions(),
        new Set([".sqlite", ".sqlite3", ".db", ".db3", ".sqlite-copy", ".sqlite.backup"]),
      );
      assert.equal(main.isSupportedPath(files.customPath), true);
      const item = await lumine.workspace.open(files.customPath);
      assert.equal(item instanceof SQLiteView, true);
      await conditionPromise(() => item.component?.catalog, "the custom-extension database");
    },
  );

  it("serializes view state", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(
      () => item.component?.description || item.component?.error,
      "the selected table or error",
    );
    assert.equal(item.component.error, null);
    item.component.mode = "query";
    item.component.queryText = "SELECT name FROM records";
    item.component.setSidebarWidth(320, false);
    const state = item.serialize();
    assert.equal(state.deserializer, "SQLiteView");
    assert.equal(state.viewState.queryText, "SELECT name FROM records");
    assert.equal(state.viewState.sidebarWidth, 320);
    assert.equal(state.viewState.queryEditorHeight, undefined);
    assert.equal(state.viewState.history == null, true);
  });
  it(
    "captures the current unsaved SQL draft after a session restore and another render",
    { timeout: 15000 },
    async () => {
      const item = main.deserialize({
        path: files.databasePath,
        viewState: { mode: "query", queryText: "SELECT 1" },
      });
      await lumine.workspace.open(item);
      const editor = item.component.refs.queryEditor.editor;
      editor.setText("SELECT 'draft'");
      await item.component.patch();
      assert.equal(item.serialize().viewState.queryText, "SELECT 'draft'");
      const copy = item.copy();
      try {
        editor.setText("SELECT 'later'");
        assert.equal(copy.serialize().viewState.queryText, "SELECT 'draft'");
        assert.equal(item.serialize().viewState.queryText, "SELECT 'later'");
      } finally {
        copy.destroy();
      }
    },
  );

  it("retains large query roots through capture and pane copies", { timeout: 15000 }, async () => {
    const { TextBuffer } = require("lumine");
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    item.component.queryText = source;
    const state = item.serialize();
    assert.equal(state.viewState.queryTextSnapshot, source);
    assert.equal(Object.hasOwn(state.viewState, "queryText"), false);
    const copy = item.copy();
    try {
      assert.equal(copy.serialize().viewState.queryTextSnapshot, source);
    } finally {
      await copy.destroy();
    }
  });
  it(
    "cancels pending statement preparation before starting a query worker",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      let finish;
      testContext.mock.method(
        component.refs.queryEditor,
        "getStatementSource",
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const run = testContext.mock.method(component.client, "runQuery", () => {});
      const pending = component.executeQuery();
      assert.equal(component.status, "Preparing query…");
      component.cancelQuery();
      finish("SELECT 1;");
      await pending;
      assert.equal(run.mock.callCount(), 0);
      assert.equal(component.queryPreparation, null);
    },
  );

  it(
    "copies the visible query result and independent state while its sibling closes",
    { timeout: 15000 },
    async () => {
      const original = await lumine.workspace.open(files.databasePath);
      await waitForDataView(original);
      original.component.mode = "query";
      original.component.queryText = "SELECT id, name FROM records LIMIT 2";
      original.component.setSidebarWidth(320, false);
      await original.component.patch();
      original.component.executeQuery();
      await waitForQueryView(original, 2);
      const rows = structuredClone(original.component.queryRows);
      const { item: copy } = await lumine.workspace.copyPaneItem(original, {
        splitDirection: "right",
      });
      await waitForQueryView(copy, 2);
      await conditionPromise(() => !copy.component.pendingCopyState, "restored query presentation");
      assert.deepEqual(copy.component.queryRows, rows);
      assert.notEqual(copy.component.queryRows, original.component.queryRows);
      assert.notEqual(copy.component.client, original.component.client);
      assert.equal(copy.component.sidebarWidth, 320);
      original.destroy();
      assert.equal(copy.destroyed, false);
      assert.deepEqual(copy.component.queryRows, rows);
      copy.component.queryText = "DELETE FROM records";
      await copy.component.patch();
      copy.component.executeQuery();
      await conditionPromise(
        () => !copy.component.queryRunning && copy.component.queryError,
        "readonly query refusal",
      );
      assert.equal(copy.component.queryError.code, "QUERY_NOT_READ_ONLY");
      const database = new DatabaseSync(files.databasePath, { readOnly: true });
      try {
        assert.equal(database.prepare("SELECT count(*) AS count FROM records").get().count, 300);
      } finally {
        database.close();
      }
    },
  );

  it(
    "copies a later browse page without sharing page caches or navigation",
    { timeout: 15000 },
    async () => {
      const original = await lumine.workspace.open(files.databasePath);
      await waitForDataView(original);
      await original.component.next();
      await waitForDataView(original);
      const offset = original.component.currentPage.before.offset;
      assert.ok(BigInt(offset) > 0n);
      const { item: copy } = await lumine.workspace.copyPaneItem(original, {
        splitDirection: "right",
      });
      await waitForDataView(copy);
      await conditionPromise(
        () => !copy.component.pendingCopyState,
        "restored browse presentation",
      );
      assert.equal(copy.component.currentPage.before.offset, offset);
      assert.notEqual(copy.component.currentPage, original.component.currentPage);
      assert.notEqual(
        copy.component.currentPage.loadedTiles,
        original.component.currentPage.loadedTiles,
      );
      await copy.component.previous();
      assert.equal(BigInt(copy.component.currentPage.before.offset), 0n);
      assert.equal(original.component.currentPage.before.offset, offset);
    },
  );

  it("renders a standalone index in Structure mode", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.catalog, "the SQLite catalog");

    await item.component.selectObject("records_name_index");

    assert.equal(item.component.mode, "structure");
    assert.equal(item.component.description.type, "index");
    assert.ok(item.component.element.textContent.includes("records_name_index"));
    assert.ok(item.component.element.textContent.includes("CREATE INDEX"));
  });

  it(
    "routes workspace commands to the view selected by the event target",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await conditionPromise(
        () => item.component?.description || item.component?.error,
        "the SQLite view or error",
      );
      assert.equal(item.component.error, null);
      testContext.mock.method(item, "refresh", () => {});
      lumine.commands.dispatch(item.element, "sqlite-view:refresh");
      assert.ok(item.refresh.mock.callCount() > 0);
    },
  );

  it("shows the expected icons on every toolbar button", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const toolbar = item.component.element.querySelector(".sqlite-view-toolbar");
    const modeButtons = [...toolbar.querySelectorAll(".btn-group .btn")];

    assert.deepEqual(
      modeButtons.map((button) => button.textContent.trim()),
      ["Data", "Structure", "Query"],
    );
    assert.equal(modeButtons[0].classList.contains("icon-list-unordered"), true);
    assert.equal(modeButtons[1].classList.contains("icon-database"), true);
    assert.equal(modeButtons[2].classList.contains("icon-code"), true);
    assert.equal(
      toolbar.querySelector("button[title='Refresh']").classList.contains("icon-sync"),
      true,
    );
  });

  it(
    "aligns the schema and grid surfaces around an overlaid resizer",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const root = item.component.element;
      const sidebarHeader = root.querySelector(".sqlite-view-sidebar-header");
      const dataControls = root.querySelector(".sqlite-view-data-controls");
      assert.equal(item.component.refs.filterValue.getAttribute("aria-label"), "Filter value");
      assert.equal(root.querySelector(".sqlite-view-status").getAttribute("aria-live"), "polite");
      const systemToggle = sidebarHeader.querySelector("input[type='checkbox']");
      await conditionPromise(
        () =>
          Math.abs(
            sidebarHeader.getBoundingClientRect().height -
              dataControls.getBoundingClientRect().height,
          ) < 1,
        "matching SQLite section header heights",
      );
      const sidebarRect = root.querySelector(".sqlite-view-sidebar").getBoundingClientRect();
      const resizerRect = root
        .querySelector(".sqlite-view-sidebar-resizer")
        .getBoundingClientRect();
      const mainRect = root.querySelector(".sqlite-view-main").getBoundingClientRect();
      const objectList = root.querySelector(".sqlite-view-object-list");
      assert.equal(objectList.dataset.scrollbarKind, "panel");
      assert.equal(lumine.scrollbars.getGeometry(objectList).layout, "overlay");
      const objectListRect = objectList.getBoundingClientRect();
      const groupTitleRect = root
        .querySelector(".sqlite-view-object-group-title")
        .getBoundingClientRect();
      const gridRect = root.querySelector(".sqlite-view-grid").getBoundingClientRect();
      const headerHeight = Number.parseFloat(
        getComputedStyle(root).getPropertyValue("--data-grid-header-height"),
      );

      assert.ok(Math.abs(sidebarRect.right - mainRect.left) < 1);
      assert.ok(resizerRect.left < sidebarRect.right);
      assert.ok(resizerRect.right > mainRect.left);
      assert.equal(sidebarHeader.textContent.trim(), "Schema");
      assert.equal(
        systemToggle.getAttribute("aria-label"),
        "Show SQLite system and shadow objects",
      );
      assert.ok(
        Math.abs(
          sidebarHeader.getBoundingClientRect().height -
            dataControls.getBoundingClientRect().height,
        ) < 1,
      );
      assert.ok(Math.abs(groupTitleRect.top - objectListRect.top) < 1);
      assert.ok(Math.abs(groupTitleRect.top - gridRect.top) < 1);
      assert.ok(Math.abs(groupTitleRect.height - headerHeight) < 1);
    },
  );

  it(
    "keeps filter text editing native and presents Count without changing pages",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      const valueInput = component.refs.filterValue;
      assert.equal(valueInput.classList.contains("native-key-bindings"), true);
      for (const key of ["Backspace", "Delete"]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        valueInput.dispatchEvent(event);
        assert.equal(event.defaultPrevented, false);
      }

      const pageStart = component.currentPage.before.offset;
      await component.countRows();

      assert.equal(component.totalRows, "300");
      assert.equal(component.currentPage.before.offset, pageStart);
      assert.equal(
        component.element.querySelector(".sqlite-view-row-count").textContent.trim(),
        "300 rows",
      );
      assert.ok(component.status.includes("Rows 1–256 of 300"));
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-rowcount"), "300");
    },
  );

  it(
    "keeps sort and filter controls synchronized with their applied state",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      const initialGeneration = component.pageGeneration;
      assert.equal(component.refs.applyFilter.disabled, false);
      component.refs.filterValue.value = "pending";
      component.refs.filterValue.dispatchEvent(new Event("input", { bubbles: true }));
      component.refs.applyFilter.click();
      await conditionPromise(
        () =>
          component.status === "Choose a filter column before applying the filter." &&
          document.activeElement === component.refs.filterColumn.controller.element,
        "the missing filter column feedback",
      );
      assert.deepEqual(component.filters, []);
      assert.equal(component.filterValue, "pending");

      component.refs.sortColumn.setValue(1, { emit: true });
      await conditionPromise(
        () =>
          component.sortColumnId === 1 &&
          component.refs.sortColumn.value === 1 &&
          !component.refs.sortDirection.disabled,
        "the pending sort column",
      );
      assert.equal(component.sort, null);
      assert.equal(component.pageGeneration, initialGeneration);
      assert.equal(component.refs.sortDirection.disabled, false);

      component.refs.sortDirection.setValue("asc", { emit: true });
      await conditionPromise(
        () => dataPageReady(component) && component.sort?.direction === "asc",
        "the applied sort",
      );
      assert.deepEqual(component.sort, { columnId: 1, direction: "asc" });
      assert.equal(component.refs.sortColumn.value, 1);
      assert.equal(component.refs.sortDirection.value, "asc");

      component.refs.filterColumn.setValue(1, { emit: true });
      await conditionPromise(
        () => component.filterColumnId === 1 && !component.refs.applyFilter?.disabled,
        "the pending filter column",
      );
      const valueInput = component.refs.filterValue;
      valueInput.value = "displacements_increment";
      valueInput.dispatchEvent(new Event("input", { bubbles: true }));
      await component.patch();
      assert.equal(component.filterValue, "displacements_increment");
      assert.equal(
        component.refs.filterValue,
        component.element.querySelector(".sqlite-view-data-controls input"),
      );
      assert.equal(component.refs.filterValue.value, "displacements_increment");

      component.refs.applyFilter.click();
      await conditionPromise(
        () => dataPageReady(component) && component.filters.length === 1,
        "the first applied filter",
      );
      assert.deepEqual(component.filters[0].value, ["t", "displacements_increment"]);
      assert.equal(component.filterValue, "");
      assert.equal(component.refs.filterValue.value, "");

      component.refs.applyFilter.click();
      await conditionPromise(
        () => dataPageReady(component) && component.filters.length === 2,
        "the empty applied filter",
      );
      assert.deepEqual(component.filters[1].value, ["t", ""]);
    },
  );

  it(
    "shows the complete TEXT value when Enter confirms a grid cell",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      await conditionPromise(
        () => item.component?.status === "Row 1",
        "the initial grid selection",
      );
      const component = item.component;
      const grid = component.refs.dataGrid;
      grid.moveActiveSelectionTo(0, 1);

      lumine.commands.dispatch(grid.element, "core:confirm");
      await conditionPromise(
        () =>
          component.cellDetail?.type === "text" &&
          component.element.querySelector(".sqlite-view-cell-detail"),
        "the selected text cell detail",
      );

      assert.equal(component.cellDetail.value, "displacements_increment");
      const detail = component.element.querySelector(".sqlite-view-cell-detail");
      assert.equal(
        detail.querySelector(".sqlite-view-cell-detail-value").textContent,
        "displacements_increment",
      );
      const close = detail.querySelector(".sqlite-view-cell-detail-close");
      assert.equal(close.classList.contains("icon-x"), true);
      assert.equal(close.getAttribute("aria-label"), "Close cell detail");

      close.click();
      await conditionPromise(
        () => !component.element.querySelector(".sqlite-view-cell-detail"),
        "the cell detail to close",
      );
      assert.equal(component.cellDetail, null);
    },
  );

  it(
    "uses shared spreadsheet selection and sort interactions",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      const grid = component.refs.dataGrid;
      const move = testContext.mock.method(grid, "moveActiveSelection");

      grid.startSelection({
        zone: "body",
        row: 2,
        column: grid.columns.length - 1,
      });
      lumine.commands.dispatch(grid.element, "core:select-up");
      lumine.commands.dispatch(grid.element, "core:select-left");
      assert.deepEqual(globalThis.callArgs(move), [
        [-1, 0, true],
        [0, -1, true],
      ]);
      assert.deepEqual(grid.publicActiveCell(), {
        row: 1,
        column: 0,
        windowRow: 1,
      });
      assert.deepEqual(grid.normalizedSelections(), [{ r0: 1, c0: 0, r1: 2, c1: 1 }]);

      grid.selectColumnAt(1);
      assert.equal(grid.selectionMode, "column");
      assert.partialDeepStrictEqual(grid.normalizedSelections()[0], { c0: 1, c1: 1 });

      grid.contextTarget = { zone: "column", row: 0, column: 1 };
      lumine.commands.dispatch(grid.element, "sqlite-view:grid-sort-descending");
      await conditionPromise(
        () => dataPageReady(component) && component.sort?.direction === "desc",
        "the descending grid sort",
      );
      assert.equal(component.sort.columnId, 1);
      assert.equal(grid.columns[1].sortDirection, -1);

      lumine.commands.dispatch(grid.element, "sqlite-view:grid-clear-sort");
      await conditionPromise(
        () => dataPageReady(component) && component.sort == null,
        "the cleared grid sort",
      );
      assert.equal(
        grid.columns.every((column) => column.sortDirection == null),
        true,
      );
    },
  );

  it(
    "delays the visible loading state without delaying aria-busy",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item, "the first table page");
      await conditionPromise(
        () => item.component?.status === "Row 1",
        "the initial grid selection",
      );
      const component = item.component;
      component.status = "Ready";
      component.loadingIndicatorDelay = 10_000;

      component.startLoading("Loading fast table…");
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "true");
      await component.patch();
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "true");
      assert.equal(component.loading, true);
      assert.equal(component.loadingVisible, false);
      assert.equal(component.status, "Ready");
      assert.equal(
        component.element.querySelector(".sqlite-view-status .loading-spinner-tiny"),
        null,
      );

      component.stopLoading();
      assert.equal(component.loadingIndicatorTimer, null);
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "true");
      component.status = "Fast table ready";
      await component.patch();
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "false");
      assert.equal(component.loadingVisible, false);
      assert.equal(component.status, "Fast table ready");

      component.loadingIndicatorDelay = 0;
      component.startLoading("Loading slow table…");
      await component.patch();
      await conditionPromise(
        () =>
          component.loadingVisible &&
          component.element.querySelector(".sqlite-view-status .loading-spinner-tiny"),
        "the delayed loading indicator",
      );
      assert.equal(component.status, "Loading slow table…");
      component.stopLoading();
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "true");
      component.status = "Slow table ready";
      await component.patch();
      assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "false");
    },
  );

  it(
    "keeps the previous table painted until the next first page is ready",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item, "the settled initial table");
      await conditionPromise(() => item.component?.nextPage, "the initial three-page window");
      await waitForDataView(item, "the settled three-page window");
      const component = item.component;
      const oldDescription = component.description;
      const oldDataKey = component.refs.dataGrid.props.dataKey;
      const oldRows = component.refs.dataGrid.windowRows;
      const request = component.client.request.bind(component.client);
      const wideDescription = await request("describe", { name: "wide" });
      component.loadingIndicatorDelay = 10_000;
      let releaseDescription;
      let markDescriptionStarted;
      const descriptionStarted = new Promise((resolve) => {
        markDescriptionStarted = resolve;
      });
      const pendingDescription = new Promise((resolve) => {
        releaseDescription = () => resolve(wideDescription);
      });
      testContext.mock.method(component.client, "request", (operation, payload, options) => {
        if (operation === "describe" && payload.name === "wide") {
          markDescriptionStarted();
          return pendingDescription;
        }
        return request(operation, payload, options);
      });

      const switching = component.selectObject("wide");
      await descriptionStarted;
      assert.equal(component.loadingVisible, false);
      assert.equal(component.getDisplayState().description, oldDescription);
      assert.equal(component.refs.dataGrid.props.dataKey, oldDataKey);
      assert.deepEqual(component.refs.dataGrid.windowRows, oldRows);

      releaseDescription();
      await switching;
      assert.equal(component.description.name, "wide");
      assert.equal(component.getDisplayState().description.name, "wide");
      assert.notEqual(component.refs.dataGrid.props.dataKey, oldDataKey);
    },
  );

  it("loads only visible column tiles for a wide table", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    await item.component.selectObject("wide");
    await waitForDataView(item, "the first wide-table page");
    const page = item.component.currentPage;

    assert.equal(page.rows[0].cells.length, 100);
    assert.equal(page.loadedTiles.size, 1);
    assert.deepEqual(page.rows[0].cells[64], ["loading"]);

    item.component.handleVisibleColumns({ start: 64, end: 70 });
    await conditionPromise(() => page.loadedTiles.has(2), "the visible wide-table tile");
    assert.ok(page.loadedTiles.size <= 2);
    assert.equal(page.rows[0].cells[64], null);

    const resolved = await item.component.resolveGridCell({
      absoluteRow: 0,
      columnIndex: 96,
      value: ["loading"],
    });
    assert.equal(resolved, null);
    assert.ok(page.loadedTiles.size <= 2);
  });

  it(
    "prioritizes actual columns over overscan, expands for wide viewports and trims on shrink",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      await component.selectObject("wide");
      await waitForDataView(item);
      const page = component.currentPage;
      const grid = component.refs.dataGrid;
      grid.resize(900, 400);
      const visible = testContext.mock.method(grid, "visibleColumns", () => {});
      async function show(firstColumn, lastColumn, expected) {
        visible.mock.mockImplementation(() => ({ firstColumn, lastColumn }));
        grid.notifyVisibleColumns();
        await conditionPromise(
          () => !page.pendingTiles.size && expected.every((tile) => page.loadedTiles.has(tile)),
          "all requested columns to load",
        );
        assert.deepEqual([...page.loadedTiles.keys()].sort(), expected);
        assert.ok(
          !page.rows[0].cells
            .slice(firstColumn, lastColumn + 1)
            .some((cell) => isDeepStrictEqual(cell, ["loading"])),
        );
      }

      await show(33, 64, [1, 2]);
      assert.partialDeepStrictEqual(component.visibleColumns, {
        start: 31,
        end: 67,
        visibleStart: 33,
        visibleEnd: 65,
      });
      assert.deepEqual(
        await component.resolveGridCell({ absoluteRow: 0, columnIndex: 97, value: ["loading"] }),
        ["i", "97"],
      );
      assert.deepEqual([...page.loadedTiles.keys()].sort(), [1, 2]);
      await show(31, 65, [0, 1, 2]);
      assert.deepEqual(page.rows[0].cells[65], ["i", "65"]);
      await show(0, 99, [0, 1, 2, 3]);
      await show(63, 63, [1, 2]);
      assert.deepEqual(page.rows[0].cells[97], ["loading"]);
      await show(95, 98, [2, 3]);
      assert.deepEqual(page.rows[0].cells[97], ["i", "97"]);
      assert.deepEqual(component.visibleTileIndexes({ start: 32, end: 64 }), [1]);
      assert.deepEqual(component.visibleTileIndexes({ start: 31, end: 65 }), [0, 1, 2]);
      assert.deepEqual(
        component.visibleTileIndexes({ start: 30, end: 35, visibleStart: 32, visibleEnd: 33 }),
        [1, 0],
      );
      assert.deepEqual(
        component.visibleTileIndexes({ start: 97, end: 101, visibleStart: 99, visibleEnd: 100 }),
        [3],
      );
    },
  );

  it(
    "does not publish a delayed prefetch after navigation has moved the window",
    { timeout: 15000 },
    async (testContext) => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      await conditionPromise(() => component.nextPage);
      const next = component.nextPage;
      component.nextPage = null;
      const delayed = Promise.withResolvers();
      const page = testContext.mock.method(component, "requestPage", async () => next);
      page.mock.mockImplementationOnce(() => delayed.promise);
      const pending = component.prefetch("next");
      await component.next();
      delayed.resolve(next);
      await pending;
      assert.equal(component.currentPage, next);
      assert.equal(component.nextPage, null);
      assert.equal(component.refs.dataGrid.rowCount, 300);
    },
  );

  it(
    "replaces a prefetched neighbor when a tile shortens the current page",
    { timeout: 15000 },
    async () => {
      const item = await lumine.workspace.open(files.databasePath);
      await waitForDataView(item);
      const component = item.component;
      await conditionPromise(() => component.nextPage);
      assert.equal(component.nextPage.before.offset, "256");
      const short = await component.client.request("page", {
        source: { schema: "main", name: "records" },
        columnIds: [0, 1],
        direction: "first",
        rowLimit: 100,
      });
      component.applyPageTile(component.currentPage, short, 0);
      component.checkPageBoundaries();
      assert.equal(component.nextPage, null);
      await conditionPromise(() => component.nextPage?.before.offset === "100");
      await waitForDataView(item);
      assert.deepEqual(component.currentPage.rows.at(-1).cells[0], ["i", "100"]);
      assert.deepEqual(component.nextPage.rows[0].cells[0], ["i", "101"]);
      assert.equal(component.refs.dataGrid.rowCount, 300);
    },
  );

  it("runs the statement under the cursor", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    const component = item.component;
    const queryEditor = component.refs.queryEditor.editor;
    assert.equal(queryEditor.element.hasAttribute("input"), true);
    assert.equal(queryEditor.isLineNumberGutterVisible(), false);
    assert.equal(component.element.querySelector(".sqlite-view-query-resizer"), null);
    const sql = "SELECT id, name FROM records WHERE id <= 2 ORDER BY id";
    queryEditor.setText(sql);
    component.executeQuery();
    await waitForQueryView(item, 2);

    assert.equal(component.mode, "query");
    assert.deepEqual(
      component.queryColumns.map((column) => column.name),
      ["id", "name"],
    );
    assert.deepEqual(component.queryRows[0], [
      ["i", "1"],
      ["t", "displacements_increment", 0],
    ]);
    assert.equal(component.history, undefined);

    const queryGrid = component.refs.queryGrid;
    queryGrid.moveActiveSelectionTo(0, 1);
    lumine.commands.dispatch(queryGrid.element, "core:confirm");
    await conditionPromise(
      () =>
        component.queryCellDetail?.type === "text" &&
        component.refs.queryPanel.querySelector(".sqlite-view-cell-detail"),
      "the query result cell detail",
    );

    const detail = component.refs.queryPanel.querySelector(".sqlite-view-cell-detail");
    assert.equal(
      detail.querySelector(".sqlite-view-cell-detail-value").textContent,
      "displacements_increment",
    );
    assert.equal(component.cellDetail, null);
    detail.querySelector(".sqlite-view-cell-detail-close").click();
    await conditionPromise(
      () => !component.refs.queryPanel.querySelector(".sqlite-view-cell-detail"),
      "the query result cell detail to close",
    );
    assert.equal(component.queryCellDetail, null);
  });

  it("hides object-specific chrome in Query mode", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    const component = item.component;

    component.mode = "query";
    await component.patch();

    assert.equal(component.refs.layout.classList.contains("is-query-mode"), true);
    assert.equal(
      component.element.querySelector(".sqlite-view-sidebar").classList.contains("is-hidden"),
      true,
    );
    assert.equal(component.refs.sidebarResizer.classList.contains("is-hidden"), true);
    assert.equal(
      component.element
        .querySelector(".sqlite-view-current-object")
        .classList.contains("is-hidden"),
      true,
    );
    assert.equal(component.getDefaultFocusTarget(), component.refs.queryEditor.editor.element);

    await component.focusSchema();
    assert.equal(component.mode, "data");
    assert.equal(component.refs.layout.classList.contains("is-query-mode"), false);
    assert.equal(
      component.element.querySelector(".sqlite-view-sidebar").classList.contains("is-hidden"),
      false,
    );
    assert.equal(document.activeElement, component.refs.sidebar);
  });

  it("shows query errors after Stop only inside the Query tab", { timeout: 15000 }, async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    const tableStatus = component.status;
    component.refs.queryEditor.editor.setText("SELECT * FROM missing_table");
    component.executeQuery();
    await conditionPromise(
      () =>
        !component.queryRunning &&
        component.queryError &&
        component.element.querySelector(".sqlite-view-query-error"),
      "the inline query error",
    );

    const actions = component.element.querySelector(".sqlite-view-query-actions");
    const stop = actions.querySelector("button.icon-primitive-square");
    const queryError = actions.querySelector(".sqlite-view-query-error");
    assert.equal(actions.querySelector("select"), null);
    assert.equal(stop.nextElementSibling, queryError);
    assert.ok(queryError.textContent.includes("SQLITE_ERROR"));
    assert.ok(queryError.textContent.includes("no such table"));
    assert.equal(component.error, null);
    assert.equal(component.status, tableStatus);
    assert.equal(component.element.querySelector(".sqlite-view-error"), null);

    component.mode = "data";
    await component.patch();
    assert.equal(component.refs.queryPanel.classList.contains("is-hidden"), true);
    assert.ok(
      !component.element.querySelector(".sqlite-view-status").textContent.includes("no such table"),
    );
  });

  it(
    "restores a missing database and reopens it when the file reappears",
    { timeout: 15000 },
    async () => {
      const missingPath = path.join(files.directory, "restored.sqlite");
      const item = main.deserialize({
        path: missingPath,
        viewState: { mode: "query", queryText: "SELECT 42" },
      });
      await lumine.workspace.open(item);
      assert.equal(item instanceof SQLiteView, true);
      assert.equal(item.component.error.code, "FILE_DELETED");

      const database = new DatabaseSync(missingPath);
      database.exec("CREATE TABLE restored(value INTEGER); INSERT INTO restored VALUES(42)");
      database.close();
      await conditionPromise(
        () =>
          item.component.error === null &&
          item.component.catalog?.objects.some((object) => object.name === "restored"),
        "the reopened SQLite database",
      );

      assert.equal(item.component.error, null);
      assert.equal(item.component.queryText, "SELECT 42");
      assert.equal(
        item.component.catalog.objects.some((object) => object.name === "restored"),
        true,
      );
    },
  );
});

describe("SQL statement selection", () => {
  const sql = "SELECT ';' AS semicolon; -- ;\nSELECT 2 /* ; */; SELECT 3";
  let splitStatements;
  let statementAt;

  beforeEach(() => {
    ({ splitStatements, statementAt } = require("../../lib/sql-statement"));
  });

  it("does not split semicolons inside strings or comments", { timeout: 15000 }, () => {
    assert.deepEqual(
      splitStatements(sql).map((entry) => entry.text.trim()),
      ["SELECT ';' AS semicolon;", "-- ;\nSELECT 2 /* ; */;", "SELECT 3"],
    );
  });

  it("does not split semicolons inside quoted identifiers", { timeout: 15000 }, () => {
    assert.equal(splitStatements("SELECT [semi;colon], `also;quoted`; SELECT 2").length, 2);
  });

  it("returns the statement containing the cursor", { timeout: 15000 }, () => {
    assert.ok(statementAt(sql, sql.indexOf("SELECT 2")).includes("SELECT 2"));
    assert.equal(statementAt(sql, sql.length), "SELECT 3");
  });
});

describe("browse request coordination", () => {
  let BrowseClient;

  beforeEach(() => {
    ({ BrowseClient } = require("../../lib/browse-client"));
  });

  it("replaces queued viewport work with the newest request", { timeout: 15000 }, async () => {
    const client = Object.create(BrowseClient.prototype);
    client.destroyed = false;
    client.queue = [];
    client.pump = () => {};
    const first = client
      .request("page", { tile: 1 }, { replaceKey: "visible:1:0" })
      .catch((error) => error);
    client.request("page", { tile: 2 }, { replaceKey: "visible:1:0" });

    assert.equal((await first).code, "SUPERSEDED");
    assert.deepEqual(
      client.queue.map((entry) => entry.payload.tile),
      [2],
    );
  });
});
