const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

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
  let timeout;
  let SQLiteView;
  let main;

  it("publishes cached database information and refreshes metadata with its catalog", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const rows = item.getMetadata()[0].rows;
    expect(rows.find((row) => row.id === "read-only").value).toBe(true);
    expect(rows.find((row) => row.id === "encoding").value).toBe("UTF-8");
    expect(rows.find((row) => row.id === "sqlite-version").value).toMatch(/^\d+\.\d+/);
    const changed = jasmine.createSpy("database metadata changed");
    const lease = item.onDidChangeMetadata(changed);
    try {
      await item.component.loadCatalog();
      expect(changed).toHaveBeenCalledWith();
      lease.dispose();
      changed.calls.reset();
      await item.component.loadCatalog();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      lease.dispose();
    }
  });

  it("moves schema focus and sidebar dragging into its detached document", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const extra = await lumine.workspace.detachItem(item);
    try {
      const component = item.component;
      const document = extra.getDocument();
      const window = extra.getDOMWindow();
      const items = component.schemaItems();
      expect(items.length).toBeGreaterThan(1);
      items[0].focus();
      component.moveSchema(1);
      expect(document.activeElement).toBe(items[1]);
      expect(component.headerResizeObserver instanceof window.ResizeObserver).toBeTrue();
      const left = component.refs.layout.getBoundingClientRect().left;
      component.setSidebarWidth(200);
      component.startSidebarResize(new window.MouseEvent("mousedown", { button: 0 }));
      window.dispatchEvent(new window.MouseEvent("mousemove", { clientX: left + 240 }));
      expect(component.sidebarWidth).toBe(240);
      await lumine.workspace.attachWindow(extra);
      expect(component.resizingSidebar).toBeFalse();
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  it("retires queued filter focus and unfinished patches when the view changes windows", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    const patch = spyOn(component, "patch").and.resolveTo();
    const oldFrames = [];
    const oldFrame = spyOn(window, "requestAnimationFrame").and.callFake((callback) => {
      oldFrames.push(callback);
      return -oldFrames.length;
    });
    await component.applyFilter();
    await component.applyFilter();
    expect(oldFrames.length).toBe(1);
    oldFrame.and.callThrough();

    const pendingPatch = Promise.withResolvers();
    patch.and.returnValue(pendingPatch.promise);
    const oldFocus = component.applyFilter();
    patch.and.resolveTo();
    const extra = await lumine.workspace.detachItem(item);
    try {
      const focus = spyOn(component.refs.filterColumn, "focus");
      const frames = [];
      const frame = spyOn(extra.getDOMWindow(), "requestAnimationFrame").and.callFake(
        (callback) => {
          frames.push(callback);
          return -frames.length;
        },
      );
      try {
        pendingPatch.resolve();
        await oldFocus;
        for (const callback of oldFrames) callback(0);
        expect(focus).not.toHaveBeenCalled();
        expect(frames).toEqual([]);

        await component.applyFilter();
        expect(frames.length).toBe(1);
        frames[0](1);
        expect(focus).toHaveBeenCalledOnceWith({ preventScroll: true });
      } finally {
        frame.and.callThrough();
      }
    } finally {
      await lumine.workspace.discardEditorWindows();
    }
  });

  async function waitForDataView(item, message = "the SQLite view") {
    await conditionPromise(() => {
      const component = item.component;
      return Boolean(
        component?.currentPage &&
        !component.loading &&
        component.refs?.dataGrid &&
        component.refs.dataGrid.props.dataKey === `data:${component.dataKey}` &&
        component.refs.applyFilter &&
        !component.refs.applyFilter.disabled,
      );
    }, message);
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
  }

  beforeAll(() => {
    timeout = jasmine.DEFAULT_TIMEOUT_INTERVAL;
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 15_000;
  });

  afterAll(() => {
    jasmine.DEFAULT_TIMEOUT_INTERVAL = timeout;
  });

  beforeEach(async () => {
    jasmine.useRealClock();
    jasmine.attachToDOM(lumine.views.getView(lumine.workspace));
    files = fixture();
    const pack = await lumine.packages.activatePackage("sqlite-view");
    main = pack.mainModule;
    SQLiteView = require("../lib/sqlite-view");
  });

  afterEach(async () => {
    lumine.config.unset("sqlite-view.additionalExtensions");
    const children = [];
    for (const item of lumine.workspace.getPaneItems()) {
      if (!item.getPath?.()?.startsWith(files.directory)) continue;
      const child = item.component?.client?.task?.childProcess;
      if (child) children.push(child);
      item.destroy?.();
    }
    await lumine.packages.deactivatePackage("sqlite-view");
    if (children.length) {
      await conditionPromise(
        () => children.every((child) => child.exitCode != null || child.signalCode != null),
        "SQLite child processes to exit",
      );
    }
    await lumine.fileWatchClient.settlePendingTeardown();
    fs.rmSync(files.directory, { recursive: true, force: true });
  });

  it("limits database commands to the invoking database view", async () => {
    const view = await lumine.workspace.open(files.databasePath);
    const focus = spyOn(view, "focusQuery");
    const editor = await lumine.workspace.open();
    const command = "sqlite-view:focus-query";
    expect(lumine.commands.canDispatch(editor.element, command)).toBe(false);
    expect(lumine.commands.canDispatch(lumine.workspace.getElement(), command)).toBe(false);
    expect(lumine.commands.canDispatch(view.element, command)).toBe(true);
    lumine.commands.dispatch(view.element, command);
    expect(focus).toHaveBeenCalledTimes(1);
    editor.destroy();
  });

  it("claims only supported files with a SQLite header", async () => {
    expect(main.hasSQLiteHeader(files.databasePath)).toBe(true);
    expect(main.hasSQLiteHeader(files.invalidPath)).toBe(false);

    const databaseItem = await lumine.workspace.open(files.databasePath);
    expect(databaseItem instanceof SQLiteView).toBe(true);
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
    expect(databaseItem.component.error).toBeNull();
    expect(databaseItem.component.catalog.objects.some((object) => object.name === "records")).toBe(
      true,
    );
    await conditionPromise(() => databaseItem.component.description, "the selected SQLite object");
    expect(databaseItem.component.description.name).toBe("records");

    const otherItem = await lumine.workspace.open(files.invalidPath);
    expect(otherItem instanceof SQLiteView).toBe(false);

    const corruptItem = await lumine.workspace.open(files.corruptPath);
    expect(corruptItem instanceof SQLiteView).toBe(true);
    await conditionPromise(() => corruptItem.component?.error, "the corrupt database error");
    expect(corruptItem.component.error.code).toBeDefined();
  });

  it("lists a database opener using only its filename and header", () => {
    const open = spyOn(main, "openDatabaseView").and.callThrough();
    const load = spyOn(main, "loadViewRuntime").and.callThrough();
    expect(lumine.workspace.getAvailablePathOpeners(files.databasePath)).toEqual([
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
    expect(lumine.workspace.getAvailablePathOpeners(files.invalidPath)).toEqual([
      {
        id: "text-editor",
        label: "Text Editor",
        isDefault: true,
        destinations: ["current", "new-window", "detached-window"],
      },
    ]);
    expect(open).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("opens configured additional extensions after normalizing them", async () => {
    expect(main.normalizeExtension(" *.SQLITE-COPY ")).toBe(".sqlite-copy");
    expect(main.normalizeExtension("data")).toBe(".data");
    expect(main.normalizeExtension("../unsafe")).toBeNull();
    expect(main.normalizeExtension(".")).toBeNull();
    expect(main.isSupportedPath(files.customPath)).toBe(false);

    lumine.config.set("sqlite-view.additionalExtensions", [
      "*.SQLITE-COPY",
      ".sqlite.backup",
      "../unsafe",
    ]);

    expect(main.configuredExtensions()).toEqual(
      new Set([".sqlite", ".sqlite3", ".db", ".db3", ".sqlite-copy", ".sqlite.backup"]),
    );
    expect(main.isSupportedPath(files.customPath)).toBe(true);
    const item = await lumine.workspace.open(files.customPath);
    expect(item instanceof SQLiteView).toBe(true);
    await conditionPromise(() => item.component?.catalog, "the custom-extension database");
  });

  it("serializes view state", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(
      () => item.component?.description || item.component?.error,
      "the selected table or error",
    );
    expect(item.component.error).toBeNull();
    item.component.mode = "query";
    item.component.queryText = "SELECT name FROM records";
    item.component.setSidebarWidth(320, false);
    const state = item.serialize();
    expect(state.deserializer).toBe("SQLiteView");
    expect(state.viewState.queryText).toBe("SELECT name FROM records");
    expect(state.viewState.sidebarWidth).toBe(320);
    expect(state.viewState.queryEditorHeight).toBeUndefined();
    expect(state.viewState).not.toEqual(jasmine.objectContaining({ history: jasmine.anything() }));
  });
  it("captures the current unsaved SQL draft after a session restore and another render", async () => {
    const item = main.deserialize({
      path: files.databasePath,
      viewState: { mode: "query", queryText: "SELECT 1" },
    });
    await lumine.workspace.open(item);
    const editor = item.component.refs.queryEditor.editor;
    editor.setText("SELECT 'draft'");
    await item.component.patch();
    expect(item.serialize().viewState.queryText).toBe("SELECT 'draft'");
    const copy = item.copy();
    try {
      editor.setText("SELECT 'later'");
      expect(copy.serialize().viewState.queryText).toBe("SELECT 'draft'");
      expect(item.serialize().viewState.queryText).toBe("SELECT 'later'");
    } finally {
      copy.destroy();
    }
  });

  it("retains large query roots through capture and pane copies", async () => {
    const { TextBuffer } = require("lumine");
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    let source = TextBuffer.createTextSnapshot("x".repeat(32768));
    while (source.canMaterialize()) source = source.replace(source.length, source.length, source);
    item.component.queryText = source;
    const state = item.serialize();
    expect(state.viewState.queryTextSnapshot).toBe(source);
    expect(Object.hasOwn(state.viewState, "queryText")).toBe(false);
    const copy = item.copy();
    try {
      expect(copy.serialize().viewState.queryTextSnapshot).toBe(source);
    } finally {
      await copy.destroy();
    }
  });
  it("cancels pending statement preparation before starting a query worker", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    let finish;
    spyOn(component.refs.queryEditor, "getStatementSource").and.callFake(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const run = spyOn(component.client, "runQuery");
    const pending = component.executeQuery();
    expect(component.status).toBe("Preparing query…");
    component.cancelQuery();
    finish("SELECT 1;");
    await pending;
    expect(run).not.toHaveBeenCalled();
    expect(component.queryPreparation).toBeNull();
  });

  it("copies the visible query result and independent state while its sibling closes", async () => {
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
    expect(copy.component.queryRows).toEqual(rows);
    expect(copy.component.queryRows).not.toBe(original.component.queryRows);
    expect(copy.component.client).not.toBe(original.component.client);
    expect(copy.component.sidebarWidth).toBe(320);
    original.destroy();
    expect(copy.destroyed).toBe(false);
    expect(copy.component.queryRows).toEqual(rows);
    copy.component.queryText = "DELETE FROM records";
    await copy.component.patch();
    copy.component.executeQuery();
    await conditionPromise(
      () => !copy.component.queryRunning && copy.component.queryError,
      "readonly query refusal",
    );
    expect(copy.component.queryError.code).toBe("QUERY_NOT_READ_ONLY");
    const database = new DatabaseSync(files.databasePath, { readOnly: true });
    try {
      expect(database.prepare("SELECT count(*) AS count FROM records").get().count).toBe(300);
    } finally {
      database.close();
    }
  });

  it("copies a later browse page without sharing page caches or navigation", async () => {
    const original = await lumine.workspace.open(files.databasePath);
    await waitForDataView(original);
    await original.component.next();
    await waitForDataView(original);
    const offset = original.component.currentPage.before.offset;
    expect(BigInt(offset)).toBeGreaterThan(0n);
    const { item: copy } = await lumine.workspace.copyPaneItem(original, {
      splitDirection: "right",
    });
    await waitForDataView(copy);
    await conditionPromise(() => !copy.component.pendingCopyState, "restored browse presentation");
    expect(copy.component.currentPage.before.offset).toBe(offset);
    expect(copy.component.currentPage).not.toBe(original.component.currentPage);
    expect(copy.component.currentPage.loadedTiles).not.toBe(
      original.component.currentPage.loadedTiles,
    );
    await copy.component.previous();
    expect(BigInt(copy.component.currentPage.before.offset)).toBe(0n);
    expect(original.component.currentPage.before.offset).toBe(offset);
  });

  it("renders a standalone index in Structure mode", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.catalog, "the SQLite catalog");

    await item.component.selectObject("records_name_index");

    expect(item.component.mode).toBe("structure");
    expect(item.component.description.type).toBe("index");
    expect(item.component.element.textContent).toContain("records_name_index");
    expect(item.component.element.textContent).toContain("CREATE INDEX");
  });

  it("routes workspace commands to the view selected by the event target", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(
      () => item.component?.description || item.component?.error,
      "the SQLite view or error",
    );
    expect(item.component.error).toBeNull();
    spyOn(item, "refresh");
    lumine.commands.dispatch(item.element, "sqlite-view:refresh");
    expect(item.refresh).toHaveBeenCalled();
  });

  it("shows the expected icons on every toolbar button", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const toolbar = item.component.element.querySelector(".sqlite-view-toolbar");
    const modeButtons = [...toolbar.querySelectorAll(".btn-group .btn")];

    expect(modeButtons.map((button) => button.textContent.trim())).toEqual([
      "Data",
      "Structure",
      "Query",
    ]);
    expect(modeButtons[0].classList.contains("icon-list-unordered")).toBe(true);
    expect(modeButtons[1].classList.contains("icon-database")).toBe(true);
    expect(modeButtons[2].classList.contains("icon-code")).toBe(true);
    expect(toolbar.querySelector("button[title='Refresh']").classList.contains("icon-sync")).toBe(
      true,
    );
  });

  it("aligns the schema and grid surfaces around an overlaid resizer", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const root = item.component.element;
    const sidebarHeader = root.querySelector(".sqlite-view-sidebar-header");
    const dataControls = root.querySelector(".sqlite-view-data-controls");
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
    const resizerRect = root.querySelector(".sqlite-view-sidebar-resizer").getBoundingClientRect();
    const mainRect = root.querySelector(".sqlite-view-main").getBoundingClientRect();
    const objectListRect = root.querySelector(".sqlite-view-object-list").getBoundingClientRect();
    const groupTitleRect = root
      .querySelector(".sqlite-view-object-group-title")
      .getBoundingClientRect();
    const gridRect = root.querySelector(".sqlite-view-grid").getBoundingClientRect();
    const headerHeight = Number.parseFloat(
      getComputedStyle(root).getPropertyValue("--data-grid-header-height"),
    );

    expect(Math.abs(sidebarRect.right - mainRect.left)).toBeLessThan(1);
    expect(resizerRect.left).toBeLessThan(sidebarRect.right);
    expect(resizerRect.right).toBeGreaterThan(mainRect.left);
    expect(sidebarHeader.textContent.trim()).toBe("Schema");
    expect(systemToggle.getAttribute("aria-label")).toBe("Show SQLite system and shadow objects");
    expect(
      Math.abs(
        sidebarHeader.getBoundingClientRect().height - dataControls.getBoundingClientRect().height,
      ),
    ).toBeLessThan(1);
    expect(Math.abs(groupTitleRect.top - objectListRect.top)).toBeLessThan(1);
    expect(Math.abs(groupTitleRect.top - gridRect.top)).toBeLessThan(1);
    expect(Math.abs(groupTitleRect.height - headerHeight)).toBeLessThan(1);
  });

  it("keeps filter text editing native and presents Count without changing pages", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    const valueInput = component.refs.filterValue;
    expect(valueInput.classList.contains("native-key-bindings")).toBe(true);
    for (const key of ["Backspace", "Delete"]) {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      valueInput.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }

    const pageStart = component.currentPage.before.offset;
    await component.countRows();

    expect(component.totalRows).toBe("300");
    expect(component.currentPage.before.offset).toBe(pageStart);
    expect(component.element.querySelector(".sqlite-view-row-count").textContent.trim()).toBe(
      "300 rows",
    );
    expect(component.status).toContain("Rows 1–256 of 300");
    expect(component.refs.dataGrid.element.getAttribute("aria-rowcount")).toBe("300");
  });

  it("keeps sort and filter controls synchronized with their applied state", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    const initialGeneration = component.pageGeneration;
    expect(component.refs.applyFilter.disabled).toBe(false);
    component.refs.filterValue.value = "pending";
    component.refs.filterValue.dispatchEvent(new Event("input", { bubbles: true }));
    component.refs.applyFilter.click();
    await conditionPromise(
      () =>
        component.status === "Choose a filter column before applying the filter." &&
        document.activeElement === component.refs.filterColumn.controller.element,
      "the missing filter column feedback",
    );
    expect(component.filters).toEqual([]);
    expect(component.filterValue).toBe("pending");

    component.refs.sortColumn.setValue(1, { emit: true });
    await conditionPromise(
      () =>
        component.sortColumnId === 1 &&
        component.refs.sortColumn.value === 1 &&
        !component.refs.sortDirection.disabled,
      "the pending sort column",
    );
    expect(component.sort).toBeNull();
    expect(component.pageGeneration).toBe(initialGeneration);
    expect(component.refs.sortDirection.disabled).toBe(false);

    component.refs.sortDirection.setValue("asc", { emit: true });
    await conditionPromise(
      () => !component.loading && component.sort?.direction === "asc",
      "the applied sort",
    );
    expect(component.sort).toEqual({ columnId: 1, direction: "asc" });
    expect(component.refs.sortColumn.value).toBe(1);
    expect(component.refs.sortDirection.value).toBe("asc");

    component.refs.filterColumn.setValue(1, { emit: true });
    await conditionPromise(
      () => component.filterColumnId === 1 && !component.refs.applyFilter?.disabled,
      "the pending filter column",
    );
    const valueInput = component.refs.filterValue;
    valueInput.value = "displacements_increment";
    valueInput.dispatchEvent(new Event("input", { bubbles: true }));
    await component.patch();
    expect(component.filterValue).toBe("displacements_increment");
    expect(component.refs.filterValue).toBe(
      component.element.querySelector(".sqlite-view-data-controls input"),
    );
    expect(component.refs.filterValue.value).toBe("displacements_increment");

    component.refs.applyFilter.click();
    await conditionPromise(
      () => !component.loading && component.filters.length === 1,
      "the first applied filter",
    );
    expect(component.filters[0].value).toEqual(["t", "displacements_increment"]);
    expect(component.filterValue).toBe("");
    expect(component.refs.filterValue.value).toBe("");

    component.refs.applyFilter.click();
    await conditionPromise(
      () => !component.loading && component.filters.length === 2,
      "the empty applied filter",
    );
    expect(component.filters[1].value).toEqual(["t", ""]);
  });

  it("shows the complete TEXT value when Enter confirms a grid cell", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    await conditionPromise(() => item.component?.status === "Row 1", "the initial grid selection");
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

    expect(component.cellDetail.value).toBe("displacements_increment");
    const detail = component.element.querySelector(".sqlite-view-cell-detail");
    expect(detail.querySelector(".sqlite-view-cell-detail-value").textContent).toBe(
      "displacements_increment",
    );
    const close = detail.querySelector(".sqlite-view-cell-detail-close");
    expect(close.classList.contains("icon-x")).toBe(true);
    expect(close.getAttribute("aria-label")).toBe("Close cell detail");

    close.click();
    await conditionPromise(
      () => !component.element.querySelector(".sqlite-view-cell-detail"),
      "the cell detail to close",
    );
    expect(component.cellDetail).toBeNull();
  });

  it("uses shared spreadsheet selection and sort interactions", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    const grid = component.refs.dataGrid;
    const move = spyOn(grid, "moveActiveSelection").and.callThrough();

    grid.startSelection({
      zone: "body",
      row: 2,
      column: grid.columns.length - 1,
    });
    lumine.commands.dispatch(grid.element, "core:select-up");
    lumine.commands.dispatch(grid.element, "core:select-left");
    expect(move.calls.allArgs()).toEqual([
      [-1, 0, true],
      [0, -1, true],
    ]);
    expect(grid.publicActiveCell()).toEqual({
      row: 1,
      column: 0,
      windowRow: 1,
    });
    expect(grid.normalizedSelections()).toEqual([{ r0: 1, c0: 0, r1: 2, c1: 1 }]);

    grid.selectColumnAt(1);
    expect(grid.selectionMode).toBe("column");
    expect(grid.normalizedSelections()[0]).toEqual(jasmine.objectContaining({ c0: 1, c1: 1 }));

    grid.contextTarget = { zone: "column", row: 0, column: 1 };
    lumine.commands.dispatch(grid.element, "sqlite-view:grid-sort-descending");
    await conditionPromise(
      () => !component.loading && component.sort?.direction === "desc",
      "the descending grid sort",
    );
    expect(component.sort.columnId).toBe(1);
    expect(grid.columns[1].sortDirection).toBe(-1);

    lumine.commands.dispatch(grid.element, "sqlite-view:grid-clear-sort");
    await conditionPromise(
      () => !component.loading && component.sort == null,
      "the cleared grid sort",
    );
    expect(grid.columns.every((column) => column.sortDirection == null)).toBe(true);
  });

  it("delays the visible loading state without delaying aria-busy", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item, "the first table page");
    await conditionPromise(() => item.component?.status === "Row 1", "the initial grid selection");
    const component = item.component;
    component.status = "Ready";
    component.loadingIndicatorDelay = 10_000;

    component.startLoading("Loading fast table…");
    expect(component.refs.dataGrid.element.getAttribute("aria-busy")).toBe("true");
    await component.patch();
    expect(component.refs.dataGrid.element.getAttribute("aria-busy")).toBe("true");
    expect(component.loading).toBe(true);
    expect(component.loadingVisible).toBe(false);
    expect(component.status).toBe("Ready");
    expect(component.element.querySelector(".sqlite-view-status .loading-spinner-tiny")).toBeNull();

    component.stopLoading();
    expect(component.loadingIndicatorTimer).toBeNull();
    component.status = "Fast table ready";
    await component.patch();
    expect(component.loadingVisible).toBe(false);
    expect(component.status).toBe("Fast table ready");

    component.loadingIndicatorDelay = 0;
    component.startLoading("Loading slow table…");
    await component.patch();
    await conditionPromise(
      () =>
        component.loadingVisible &&
        component.element.querySelector(".sqlite-view-status .loading-spinner-tiny"),
      "the delayed loading indicator",
    );
    expect(component.status).toBe("Loading slow table…");
    component.stopLoading();
    expect(component.refs.dataGrid.element.getAttribute("aria-busy")).toBe("false");
    component.status = "Slow table ready";
    await component.patch();
    expect(component.refs.dataGrid.element.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps the previous table painted until the next first page is ready", async () => {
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
    spyOn(component.client, "request").and.callFake((operation, payload, options) => {
      if (operation === "describe" && payload.name === "wide") {
        markDescriptionStarted();
        return pendingDescription;
      }
      return request(operation, payload, options);
    });

    const switching = component.selectObject("wide");
    await descriptionStarted;
    expect(component.loadingVisible).toBe(false);
    expect(component.getDisplayState().description).toBe(oldDescription);
    expect(component.refs.dataGrid.props.dataKey).toBe(oldDataKey);
    expect(component.refs.dataGrid.windowRows).toEqual(oldRows);

    releaseDescription();
    await switching;
    expect(component.description.name).toBe("wide");
    expect(component.getDisplayState().description.name).toBe("wide");
    expect(component.refs.dataGrid.props.dataKey).not.toBe(oldDataKey);
  });

  it("loads only visible column tiles for a wide table", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    await item.component.selectObject("wide");
    await waitForDataView(item, "the first wide-table page");
    const page = item.component.currentPage;

    expect(page.rows[0].cells.length).toBe(100);
    expect(page.loadedTiles.size).toBe(1);
    expect(page.rows[0].cells[64]).toEqual(["loading"]);

    item.component.handleVisibleColumns({ start: 64, end: 70 });
    await conditionPromise(() => page.loadedTiles.has(2), "the visible wide-table tile");
    expect(page.loadedTiles.size).toBeLessThanOrEqual(2);
    expect(page.rows[0].cells[64]).toBeNull();

    const resolved = await item.component.resolveGridCell({
      absoluteRow: 0,
      columnIndex: 96,
      value: ["loading"],
    });
    expect(resolved).toBeNull();
    expect(page.loadedTiles.size).toBeLessThanOrEqual(2);
  });

  it("prioritizes actual columns over overscan, expands for wide viewports and trims on shrink", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    await component.selectObject("wide");
    await waitForDataView(item);
    const page = component.currentPage;
    const grid = component.refs.dataGrid;
    grid.resize(900, 400);
    const visible = spyOn(grid, "visibleColumns");
    async function show(firstColumn, lastColumn, expected) {
      visible.and.returnValue({ firstColumn, lastColumn });
      grid.notifyVisibleColumns();
      await conditionPromise(
        () => !page.pendingTiles.size && expected.every((tile) => page.loadedTiles.has(tile)),
        "all requested columns to load",
      );
      expect([...page.loadedTiles.keys()].sort()).toEqual(expected);
      expect(page.rows[0].cells.slice(firstColumn, lastColumn + 1)).not.toContain(["loading"]);
    }

    await show(33, 64, [1, 2]);
    expect(component.visibleColumns).toEqual(
      jasmine.objectContaining({
        start: 31,
        end: 67,
        visibleStart: 33,
        visibleEnd: 65,
      }),
    );
    expect(
      await component.resolveGridCell({ absoluteRow: 0, columnIndex: 97, value: ["loading"] }),
    ).toEqual(["i", "97"]);
    expect([...page.loadedTiles.keys()].sort()).toEqual([1, 2]);
    await show(31, 65, [0, 1, 2]);
    expect(page.rows[0].cells[65]).toEqual(["i", "65"]);
    await show(0, 99, [0, 1, 2, 3]);
    await show(63, 63, [1, 2]);
    expect(page.rows[0].cells[97]).toEqual(["loading"]);
    await show(95, 98, [2, 3]);
    expect(page.rows[0].cells[97]).toEqual(["i", "97"]);
    expect(component.visibleTileIndexes({ start: 32, end: 64 })).toEqual([1]);
    expect(component.visibleTileIndexes({ start: 31, end: 65 })).toEqual([0, 1, 2]);
    expect(
      component.visibleTileIndexes({ start: 30, end: 35, visibleStart: 32, visibleEnd: 33 }),
    ).toEqual([1, 0]);
    expect(
      component.visibleTileIndexes({ start: 97, end: 101, visibleStart: 99, visibleEnd: 100 }),
    ).toEqual([3]);
  });

  it("does not publish a delayed prefetch after navigation has moved the window", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    await conditionPromise(() => component.nextPage);
    const next = component.nextPage;
    component.nextPage = null;
    const delayed = Promise.withResolvers();
    spyOn(component, "requestPage").and.returnValues(delayed.promise, Promise.resolve(next));
    const pending = component.prefetch("next");
    await component.next();
    delayed.resolve(next);
    await pending;
    expect(component.currentPage).toBe(next);
    expect(component.nextPage).toBeNull();
    expect(component.refs.dataGrid.rowCount).toBe(300);
  });

  it("replaces a prefetched neighbor when a tile shortens the current page", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await waitForDataView(item);
    const component = item.component;
    await conditionPromise(() => component.nextPage);
    expect(component.nextPage.before.offset).toBe("256");
    const short = await component.client.request("page", {
      source: { schema: "main", name: "records" },
      columnIds: [0, 1],
      direction: "first",
      rowLimit: 100,
    });
    component.applyPageTile(component.currentPage, short, 0);
    component.checkPageBoundaries();
    expect(component.nextPage).toBeNull();
    await conditionPromise(() => component.nextPage?.before.offset === "100");
    await waitForDataView(item);
    expect(component.currentPage.rows.at(-1).cells[0]).toEqual(["i", "100"]);
    expect(component.nextPage.rows[0].cells[0]).toEqual(["i", "101"]);
    expect(component.refs.dataGrid.rowCount).toBe(300);
  });

  it("runs the statement under the cursor", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    const component = item.component;
    const queryEditor = component.refs.queryEditor.editor;
    expect(queryEditor.element.hasAttribute("input")).toBe(true);
    expect(queryEditor.isLineNumberGutterVisible()).toBe(false);
    expect(component.element.querySelector(".sqlite-view-query-resizer")).toBeNull();
    const sql = "SELECT id, name FROM records WHERE id <= 2 ORDER BY id";
    queryEditor.setText(sql);
    component.executeQuery();
    await waitForQueryView(item, 2);

    expect(component.mode).toBe("query");
    expect(component.queryColumns.map((column) => column.name)).toEqual(["id", "name"]);
    expect(component.queryRows[0]).toEqual([
      ["i", "1"],
      ["t", "displacements_increment", 0],
    ]);
    expect(component.history).toBeUndefined();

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
    expect(detail.querySelector(".sqlite-view-cell-detail-value").textContent).toBe(
      "displacements_increment",
    );
    expect(component.cellDetail).toBeNull();
    detail.querySelector(".sqlite-view-cell-detail-close").click();
    await conditionPromise(
      () => !component.refs.queryPanel.querySelector(".sqlite-view-cell-detail"),
      "the query result cell detail to close",
    );
    expect(component.queryCellDetail).toBeNull();
  });

  it("hides object-specific chrome in Query mode", async () => {
    const item = await lumine.workspace.open(files.databasePath);
    await conditionPromise(() => item.component?.description, "the SQLite view");
    const component = item.component;

    component.mode = "query";
    await component.patch();

    expect(component.refs.layout.classList.contains("is-query-mode")).toBe(true);
    expect(
      component.element.querySelector(".sqlite-view-sidebar").classList.contains("is-hidden"),
    ).toBe(true);
    expect(component.refs.sidebarResizer.classList.contains("is-hidden")).toBe(true);
    expect(
      component.element
        .querySelector(".sqlite-view-current-object")
        .classList.contains("is-hidden"),
    ).toBe(true);
    expect(component.getDefaultFocusTarget()).toBe(component.refs.queryEditor.editor.element);

    await component.focusSchema();
    expect(component.mode).toBe("data");
    expect(component.refs.layout.classList.contains("is-query-mode")).toBe(false);
    expect(
      component.element.querySelector(".sqlite-view-sidebar").classList.contains("is-hidden"),
    ).toBe(false);
    expect(document.activeElement).toBe(component.refs.sidebar);
  });

  it("shows query errors after Stop only inside the Query tab", async () => {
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
    expect(actions.querySelector("select")).toBeNull();
    expect(stop.nextElementSibling).toBe(queryError);
    expect(queryError.textContent).toContain("SQLITE_ERROR");
    expect(queryError.textContent).toContain("no such table");
    expect(component.error).toBeNull();
    expect(component.status).toBe(tableStatus);
    expect(component.element.querySelector(".sqlite-view-error")).toBeNull();

    component.mode = "data";
    await component.patch();
    expect(component.refs.queryPanel.classList.contains("is-hidden")).toBe(true);
    expect(component.element.querySelector(".sqlite-view-status").textContent).not.toContain(
      "no such table",
    );
  });

  it("restores a missing database and reopens it when the file reappears", async () => {
    const missingPath = path.join(files.directory, "restored.sqlite");
    const item = main.deserialize({
      path: missingPath,
      viewState: { mode: "query", queryText: "SELECT 42" },
    });
    await lumine.workspace.open(item);
    expect(item instanceof SQLiteView).toBe(true);
    expect(item.component.error.code).toBe("FILE_DELETED");

    const database = new DatabaseSync(missingPath);
    database.exec("CREATE TABLE restored(value INTEGER); INSERT INTO restored VALUES(42)");
    database.close();
    await conditionPromise(
      () =>
        item.component.error === null &&
        item.component.catalog?.objects.some((object) => object.name === "restored"),
      "the reopened SQLite database",
    );

    expect(item.component.error).toBeNull();
    expect(item.component.queryText).toBe("SELECT 42");
    expect(item.component.catalog.objects.some((object) => object.name === "restored")).toBe(true);
  });
});

describe("SQL statement selection", () => {
  const sql = "SELECT ';' AS semicolon; -- ;\nSELECT 2 /* ; */; SELECT 3";
  let splitStatements;
  let statementAt;

  beforeEach(() => {
    ({ splitStatements, statementAt } = require("../lib/sql-statement"));
  });

  it("does not split semicolons inside strings or comments", () => {
    expect(splitStatements(sql).map((entry) => entry.text.trim())).toEqual([
      "SELECT ';' AS semicolon;",
      "-- ;\nSELECT 2 /* ; */;",
      "SELECT 3",
    ]);
  });

  it("does not split semicolons inside quoted identifiers", () => {
    expect(splitStatements("SELECT [semi;colon], `also;quoted`; SELECT 2")).toHaveSize(2);
  });

  it("returns the statement containing the cursor", () => {
    expect(statementAt(sql, sql.indexOf("SELECT 2"))).toContain("SELECT 2");
    expect(statementAt(sql, sql.length)).toBe("SELECT 3");
  });
});

describe("browse request coordination", () => {
  let BrowseClient;

  beforeEach(() => {
    ({ BrowseClient } = require("../lib/browse-client"));
  });

  it("replaces queued viewport work with the newest request", async () => {
    const client = Object.create(BrowseClient.prototype);
    client.destroyed = false;
    client.queue = [];
    client.pump = () => {};
    const first = client
      .request("page", { tile: 1 }, { replaceKey: "visible:1:0" })
      .catch((error) => error);
    client.request("page", { tile: 2 }, { replaceKey: "visible:1:0" });

    expect((await first).code).toBe("SUPERSEDED");
    expect(client.queue.map((entry) => entry.payload.tile)).toEqual([2]);
  });
});
