const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const dataPageReady = require("./data-page-ready");

describe("SQLite browse publication ownership", () => {
  let directory, file, item, component, children;
  async function ready(name) {
    await conditionPromise(
      () => component?.selectedName === name && dataPageReady(component),
      `SQLite table ${name}`,
    );
  }
  beforeEach(async () => {
    const workspace = lumine.workspace.getElement();
    workspace.style.cssText = "position:fixed;left:8px;top:8px;width:1050px;height:610px";
    globalThis.attachToDOM(workspace);
    children = [];
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-owner-")));
    file = path.join(directory, "owned.sqlite");
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE a(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO a VALUES(1, 'A-one'), (2, 'A-two');
      CREATE TABLE b(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO b VALUES(1, 'B-one');
      CREATE TABLE pages(id INTEGER PRIMARY KEY);
      WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id+1 FROM seq WHERE id < 1800)
        INSERT INTO pages SELECT id FROM seq;`);
    database.close();
    await lumine.packages.deactivatePackage("sqlite-view");
    await lumine.packages.activatePackage("sqlite-view");
    item = await lumine.workspace.open(file);
    component = item.component;
    children.push(component.client.task.childProcess);
    await ready("a");
  });
  afterEach(async () => {
    item?.destroy();
    await lumine.packages.deactivatePackage("sqlite-view");
    await conditionPromise(
      () => children.every((child) => child.exitCode != null || child.signalCode != null),
      "owned SQLite child processes to exit",
    );
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), directory);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
      throw new Error("Unsafe SQLite fixture cleanup");
    }
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  function selectB() {
    [...component.element.querySelectorAll(".sqlite-view-object")]
      .find((button) => button.textContent === "b")
      .click();
    return ready("b");
  }
  function delayCell(t) {
    let finish;
    const request = component.client.request.bind(component.client);
    t.mock.method(component.client, "request", (op, ...args) => {
      const result = request(op, ...args);
      return op === "cell"
        ? result.then((value) => new Promise((resolve) => (finish = () => resolve(value))))
        : result;
    });
    return {
      get finish() {
        return finish;
      },
    };
  }
  function confirm(column = 1) {
    const grid = component.refs.dataGrid;
    grid.moveActiveSelectionTo(0, column);
    return lumine.commands.dispatch(grid.element, "core:confirm");
  }
  function delayCatalogPaint(t) {
    const previous = component.catalog;
    const patch = component.patch.bind(component);
    let held = false,
      finish;
    t.mock.method(component, "patch", () => {
      const hold = !held && component.catalog !== previous;
      if (hold) held = true;
      const painted = patch();
      return hold ? painted.then(() => new Promise((resolve) => (finish = resolve))) : painted;
    });
    return {
      get finish() {
        return finish;
      },
    };
  }

  function delayReads(t) {
    const waiting = [];
    const request = component.client.request.bind(component.client);
    t.mock.method(component.client, "request", async (operation, payload, options) => {
      const index = waiting.findIndex(
        (gate) =>
          gate.operation === operation && gate.name === (payload?.name ?? payload?.source?.name),
      );
      const gate = index < 0 ? null : waiting.splice(index, 1)[0];
      const result = await request(operation, payload, options);
      if (gate) {
        gate.ready.resolve();
        await gate.release.promise;
      }
      return result;
    });
    return (operation, name) => {
      const ready = Promise.withResolvers();
      const release = Promise.withResolvers();
      waiting.push({ operation, name, ready, release });
      t.after(release.resolve);
      return { ready: ready.promise, release: release.resolve };
    };
  }

  it("keeps the previous table and controls together through a slow description and first page", async (t) => {
    const delay = delayReads(t);
    const description = delay("describe", "b");
    const page = delay("page", "b");
    const grid = component.refs.dataGrid;
    const rows = grid.windowRows;
    const key = grid.props.dataKey;
    const draw = grid.drawBase.bind(grid);
    const readyRows = new Set();
    const setBusy = grid.setBusy.bind(grid);
    t.mock.method(grid, "setBusy", (busy) => {
      if (!busy) readyRows.add(grid.windowRows[0]?.[1]?.[1]);
      return setBusy(busy);
    });
    let painted;
    t.mock.method(grid, "drawBase", () => {
      draw();
      painted = grid.windowRows;
    });
    const title = component.element.querySelector(".sqlite-view-current-object");
    const box = () => {
      const { y, height } = grid.element.getBoundingClientRect();
      return [y, height];
    };
    const original = box();
    assert.equal(component.loadingIndicatorDelay, 200);
    component.loadingIndicatorDelay = 0;
    const selecting = component.selectObject("b");
    assert.equal(grid.element.getAttribute("aria-busy"), "true");
    await description.ready;
    await conditionPromise(() => component.loadingVisible);
    await component.patch();
    const spinner = component.element.querySelector(".sqlite-view-status .loading-spinner-tiny");
    assert.equal(spinner.hasAttribute("data-loading-ready"), true);
    assert.equal(title.textContent, "a");
    assert.equal(grid.windowRows, rows);
    assert.equal(grid.props.dataKey, key);
    assert.deepEqual(box(), original);
    description.release();
    await page.ready;
    assert.equal(grid.windowRows, rows);
    assert.equal(grid.element.getAttribute("aria-label"), "Rows from a");
    assert.equal(component.refs.filterColumn.disabled, true);
    assert.equal(component.refs.filterOperator.disabled, true);
    assert.equal(component.refs.filterValue.disabled, true);
    component.refs.filterColumn.setValue(1, { emit: true });
    assert.equal(component.filterColumnId, "");
    await component.applyFilter();
    await component.countRows();
    await confirm();
    assert.equal(component.cellDetail, null);
    assert.equal(component.totalRows, null);
    assert.deepEqual(component.filters, []);
    assert.equal(component.getSerializableState().columnWidths.b, undefined);
    page.release();
    await selecting;
    assert.equal(title.textContent, "b");
    assert.equal(grid.element.getAttribute("aria-label"), "Rows from b");
    assert.equal(grid.element.getAttribute("aria-busy"), "false");
    assert.equal(grid.windowRows[0][1][1], "B-one");
    assert.equal(painted, grid.windowRows);
    assert.deepEqual([...readyRows], ["B-one"]);
    assert.equal(component.refs.filterColumn.disabled, false);
    assert.deepEqual(box(), original);
  });

  it("keeps a single indicator deadline and ignores an earlier response on a rapid retry", async (t) => {
    const delay = delayReads(t);
    const first = delay("describe", "b");
    const retry = delay("page", "a");
    component.loadingIndicatorDelay = 10_000;
    const opening = component.selectObject("b");
    const timer = component.loadingIndicatorTimer;
    await first.ready;
    const newer = component.selectObject("a");
    await retry.ready;
    assert.equal(component.loadingIndicatorTimer, timer);
    retry.release();
    await newer;
    first.release();
    await opening;
    assert.equal(component.loadingIndicatorTimer, null);
    assert.equal(component.loadingVisible, false);
    assert.equal(component.refs.dataGrid.windowRows[0][1][1], "A-one");
    assert.equal(component.selectedName, "a");
  });

  it("publishes the filter chips and matching rows in the same update", async (t) => {
    const delay = delayReads(t);
    const page = delay("page", "a");
    component.filterColumnId = 1;
    component.filterValue = "A-two";
    await component.patch();
    const grid = component.refs.dataGrid;
    const rows = grid.windowRows;
    const chips = () => component.element.querySelectorAll(".sqlite-view-filter");
    const filtering = component.applyFilter();
    await page.ready;
    assert.equal(grid.windowRows, rows);
    assert.equal(chips().length, 0);
    page.release();
    await filtering;
    assert.equal(chips().length, 1);
    assert.equal(grid.windowRows.length, 1);
    assert.equal(grid.windowRows[0][1][1], "A-two");
  });

  it("restores the displayed criteria when a filter fails and allows retry", async (t) => {
    const request = t.mock.method(component.client, "request");
    request.mock.mockImplementationOnce(async () => {
      throw new Error("Read interrupted");
    });
    component.filterColumnId = 1;
    component.filterValue = "A-two";
    await component.applyFilter();
    await component.patch();
    assert.equal(component.error?.message, "Read interrupted");
    assert.equal(component.refs.dataGrid.element.getAttribute("aria-busy"), "false");
    assert.equal(component.refs.dataGrid.windowRows.length, 2);
    assert.deepEqual(component.filters, []);
    assert.equal(component.filterValue, "A-two");
    await component.applyFilter();
    assert.equal(component.error, null);
    assert.equal(component.refs.dataGrid.windowRows[0][1][1], "A-two");
    assert.equal(component.filters.length, 1);
  });

  it("retires confirmations and copies resolved from a previous table", async (t) => {
    const grid = component.refs.dataGrid;
    const write = t.mock.fn();
    grid.updateOptions({ clipboard: { write } });
    grid.moveActiveSelectionTo(0, 1);
    const row = grid.windowRows[0];
    const delayed = Promise.withResolvers();
    t.mock.method(grid, "rowAt", () => delayed.promise);
    const request = t.mock.method(component.client, "request");
    const confirming = grid.confirmActiveCell();
    const copying = grid.copySelection();
    await selectB();
    delayed.resolve(row);
    await confirming;
    assert.equal(await copying, null);
    assert.equal(write.mock.callCount(), 0);
    assert.ok(!globalThis.callArgs(request).some(([operation]) => operation === "cell"));
    assert.equal(component.cellDetail, null);
    assert.equal(component.error, null);
  });

  it("keeps the same visible record as scrolling shifts the three-page window", async () => {
    await component.selectObject("pages");
    const grid = component.refs.dataGrid;
    await conditionPromise(() => component.nextPage && grid.viewHeight > 0);
    const anchor = () => {
      const top = grid.logicalScrollTop();
      const first = grid.rowMetrics.indexAt(top);
      return { id: grid.windowRows[first][0][1], offset: top - grid.rowOffset(first) };
    };
    for (const forward of [true, true, true, true, false, false]) {
      const old = component.currentPage;
      const target = forward ? component.nextPage : component.previousPage;
      grid.scrollElement.scrollTop = forward ? grid.scrollElement.scrollHeight : 0;
      const boundary = anchor();
      await conditionPromise(
        () =>
          component.currentPage !== old &&
          dataPageReady(component) &&
          component.nextPage &&
          component.previousPage,
      );
      await new Promise(requestAnimationFrame);
      assert.equal(component.currentPage, target);
      const shown = anchor();
      assert.equal(shown.id, boundary.id);
      assert.ok(Math.abs(shown.offset - boundary.offset) < 1);
    }
  });

  it("moves one page per click and honors a subsequent keyboard boundary request", async () => {
    await component.selectObject("pages");
    const grid = component.refs.dataGrid;
    await conditionPromise(() => component.nextPage && grid.viewHeight > 0);
    for (const label of ["Next", "Next", "Previous"]) {
      const target = label === "Next" ? component.nextPage : component.previousPage;
      const button = [...component.element.querySelectorAll(".sqlite-view-pager button")].find(
        (element) => element.textContent.trim() === label,
      );
      button.click();
      await conditionPromise(
        () => dataPageReady(component) && component.nextPage && component.previousPage,
      );
      await new Promise(requestAnimationFrame);
      assert.equal(component.currentPage, target);
      assert.equal(grid.publicActiveCell().row, Number(target.before.offset));
    }
    const next = grid.baseRow + grid.rowCount;
    grid.moveActiveSelectionTo(grid.rowCount - 1, 0);
    grid.moveActiveSelection(1, 0);
    await conditionPromise(() => grid.publicActiveCell().row === next);
    assert.equal(grid.windowRows[grid.activeCell().row][0][1], String(next + 1));
  });

  it("does not publish an old actual count into the newly selected table", async (t) => {
    let finish;
    const runCount = component.client.runCount.bind(component.client);
    t.mock.method(component.client, "runCount", (payload) => {
      const result = runCount(payload);
      children.push(component.client.countTask.childProcess);
      return result.then((value) => new Promise((resolve) => (finish = () => resolve(value))));
    });
    const count = t.mock.method(component, "countRows");
    [...component.element.querySelectorAll("button")]
      .find((button) => button.textContent === "Count")
      .click();
    await conditionPromise(() => finish, "actual SQLite count result");
    await selectB();
    finish();
    await count.mock.calls.at(-1).result;
    assert.equal(component.selectedName, "b");
    assert.equal(component.totalRows, null);
    assert.equal(component.element.querySelector(".sqlite-view-row-count"), null);
    assert.notEqual(component.refs.dataGrid.element.getAttribute("aria-rowcount"), "2");
  });

  it("does not reveal an old actual cell detail under a different table", async (t) => {
    const delayed = delayCell(t);
    const show = t.mock.method(component, "showCell");
    await confirm();
    await conditionPromise(() => delayed.finish, "actual SQLite cell result");
    await selectB();
    delayed.finish();
    await show.mock.calls.at(-1).result;
    assert.equal(component.selectedName, "b");
    assert.equal(component.cellDetail, null);
    assert.equal(component.element.querySelector(".sqlite-view-cell-detail"), null);
  });

  it("keeps a user-closed detail closed when another actual cell result arrives", async (t) => {
    await confirm();
    await conditionPromise(() => component.cellDetail, "initial actual cell detail");
    await component.patch();
    const delayed = delayCell(t);
    const show = t.mock.method(component, "showCell");
    await confirm(0);
    await conditionPromise(() => delayed.finish, "second actual cell result");
    component.element.querySelector(".sqlite-view-cell-detail-close").click();
    await component.patch();
    delayed.finish();
    await show.mock.calls.at(-1).result;
    assert.equal(component.cellDetail, null);
    assert.equal(component.element.querySelector(".sqlite-view-cell-detail"), null);
  });

  it("keeps current count and cell detail publication working", async () => {
    await component.countRows();
    assert.equal(component.totalRows, "2");
    assert.equal(
      component.element.querySelector(".sqlite-view-row-count").textContent.trim(),
      "2 rows",
    );
    await confirm();
    await conditionPromise(() => component.cellDetail, "current actual cell detail");
    assert.equal(component.cellDetail.value, "A-one");
  });

  it("confirms the focused schema object through actual Core keyboard commands", async () => {
    const b = [...component.element.querySelectorAll(".sqlite-view-object")].find(
      (button) => button.textContent === "b",
    );
    b.focus();
    await lumine.commands.dispatch(b, "core:confirm");
    // Await the command-owned async selection when it was actually invoked.
    if (component.selectedName === "b") await ready("b");
    assert.equal(component.selectedName, "b");
    assert.equal(b.getAttribute("data-object"), "b");
    assert.equal(b.getAttribute("aria-selected"), "true");
  });

  it("leaves schema bindings alone during selection and updates them on a new table", async ({
    mock,
  }) => {
    const tree = component.refs.sidebar;
    const button = tree.querySelector('[data-object="b"]');
    const remove = mock.method(button, "removeEventListener");
    const patch = mock.method(component, "patch");
    const update = mock.method(component.refs.statusText, "update");
    component.announceActiveRow({ row: 1, column: 0 });
    component.announceActiveRow({ row: 1, column: 1 });
    assert.equal(patch.mock.callCount(), 0);
    assert.equal(update.mock.callCount(), 1);
    await update.mock.calls[0].result;
    assert.match(component.element.querySelector(".sqlite-view-status").textContent, /Row 2/);
    await component.patch();
    assert.equal(remove.mock.callCount(), 0);
    assert.match(component.element.querySelector(".sqlite-view-status").textContent, /Row 2/);
    button.click();
    await ready("b");
    assert.equal(button.getAttribute("aria-selected"), "true");
    assert.equal(tree.querySelector('[data-object="a"]').getAttribute("aria-selected"), "false");
  });

  it("retains grid position and restores only the focused control of the active database", async () => {
    await component.selectObject("pages");
    await ready("pages");
    const pane = lumine.workspace.paneForItem(item);
    const port = component.refs.dataGrid.scrollElement;
    port.scrollTop = 650;
    component.refs.sidebar.focus({ preventScroll: true });
    const other = await lumine.workspace.open();
    other.element.focus();
    const active = document.activeElement;
    assert.equal(item.element.hasAttribute("data-pane-layout-inactive"), true);
    assert.equal(port.checkVisibility(), false);
    item.element.focus();
    assert.equal(document.activeElement, active);
    pane.activateItem(item);
    await new Promise(requestAnimationFrame);
    assert.equal(document.activeElement, component.refs.sidebar);
    assert.equal(port.scrollTop, 650);
    await component.setMode("query");
    const editor = component.refs.queryEditor.editor;
    editor.setText("select id from pages");
    editor.setCursorBufferPosition([0, 5]);
    editor.element.focus();
    pane.activateItem(other);
    await new Promise(requestAnimationFrame);
    pane.activateItem(item);
    await new Promise(requestAnimationFrame);
    assert.ok(editor.element.contains(document.activeElement));
    assert.equal(editor.getCursorBufferPosition().column, 5);
    await component.setMode("data");
    assert.equal(port.scrollTop, 650);
  });

  it("retires a held column grip before the next tab or query receives a move", async () => {
    const pane = lumine.workspace.paneForItem(item);
    const other = await lumine.workspace.open();
    pane.activateItem(item);
    const grid = component.refs.dataGrid;
    await conditionPromise(() => grid.getColumnRect(0)?.visible);
    for (const change of ["tab", "query"]) {
      component.refs.sidebar.focus();
      const { right, top } = grid.getColumnRect(0);
      const initial = grid.columnWidths[0];
      const mouse = (type, dx, buttons) =>
        (type === "mousedown" ? grid.element : window).dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            buttons,
            button: 0,
            clientX: right + dx,
            clientY: top + 8,
          }),
        );
      mouse("mousedown", 0, 1);
      mouse("mousemove", 10, 1);
      assert.equal(grid.columnWidths[0], initial + 10);
      if (change === "tab") pane.activateItem(other);
      else await component.setMode("query");
      mouse("mousemove", 50, 1);
      mouse("mouseup", 50, 0);
      assert.equal(grid.columnWidths[0], initial + 10);
      pane.activateItem(item);
    }
  });

  it("keeps a stopped count unpublished even when its actual worker result is ready", async (t) => {
    let finish;
    const runCount = component.client.runCount.bind(component.client);
    t.mock.method(component.client, "runCount", (payload) => {
      const result = runCount(payload);
      children.push(component.client.countTask.childProcess);
      return result.then((value) => new Promise((resolve) => (finish = () => resolve(value))));
    });
    const count = component.countRows();
    await conditionPromise(() => finish, "actual count result before Stop");
    await component.patch();
    [...component.element.querySelectorAll("button")]
      .find((button) => button.textContent === "Stop")
      .click();
    finish();
    await count;
    assert.equal(component.totalRows, null);
    assert.equal(component.counting, false);
  });

  it("publishes the schema splitter accessible value and orientation in the DOM", () => {
    const splitter = component.refs.sidebarResizer;
    assert.equal(splitter.getAttribute("role"), "separator");
    assert.equal(splitter.getAttribute("aria-orientation"), "vertical");
    assert.equal(splitter.getAttribute("aria-valuemin"), "180");
    const maximum = Math.min(600, Math.floor(component.refs.layout.clientWidth / 2));
    assert.equal(splitter.getAttribute("aria-valuemax"), String(maximum));
    assert.equal(splitter.getAttribute("aria-valuenow"), String(component.sidebarWidth));
    assert.equal(getComputedStyle(splitter).getPropertyValue("--sqlite-view-sidebar-width"), "");
  });

  it("keeps the data grid visible in a narrow split and recovers the saved schema width", async () => {
    const { layout, sidebarResizer } = component.refs;
    const gridPane = layout.querySelector(".sqlite-view-main");
    component.setSidebarWidth(400);
    assert.equal(component.sidebarWidth, 400);
    layout.style.width = "320px";
    await conditionPromise(() => sidebarResizer.getAttribute("aria-valuenow") === "160");
    assert.equal(gridPane.clientWidth, 160);
    assert.equal(sidebarResizer.getAttribute("aria-valuemin"), "160");
    assert.equal(sidebarResizer.getAttribute("aria-valuemax"), "160");
    layout.style.width = "600px";
    await conditionPromise(() => sidebarResizer.getAttribute("aria-valuenow") === "300");
    assert.equal(gridPane.clientWidth, 300);
    layout.style.width = "";
    await conditionPromise(() => sidebarResizer.getAttribute("aria-valuenow") === "400");
    assert.equal(component.sidebarWidth, 400);
  });

  it("keeps the newest mode when an older section finishes painting late", async (t) => {
    const previous = Promise.withResolvers();
    const patch = component.patch.bind(component);
    const updates = t.mock.method(component, "patch", () => previous.promise);
    const first = component.setMode("query");
    updates.mock.mockImplementation(patch);
    const focus = t.mock.method(component.refs.dataGrid, "focus");
    await component.setMode("data");
    assert.equal(focus.mock.callCount(), 1);
    previous.resolve();
    await first;
    assert.equal(component.mode, "data");
    assert.equal(updates.mock.callCount(), 2);
  });

  it("keeps the original suspension deadline while unrelated tabs change", () => {
    component.handleActiveItem(null);
    const timer = component.suspendTimer;
    assert.ok(timer != null);
    component.handleActiveItem({});
    assert.equal(component.suspendTimer, timer);
    component.handleActiveItem(item);
    assert.equal(component.suspendTimer, null);
  });

  it("keeps the visible database awake when a different split changes tabs", async ({ mock }) => {
    const pane = lumine.workspace.paneForItem(item);
    const worker = component.client.task;
    const pending = Promise.withResolvers();
    const patch = mock.method(component, "patch", () => pending.promise);
    const focus = mock.method(component.refs.dataGrid, "focus");
    const move = component.focusGrid();
    patch.mock.restore();
    const other = await lumine.workspace.open(undefined, { split: "right" });
    pending.resolve();
    await move;
    assert.equal(focus.mock.callCount(), 0);
    const second = await lumine.workspace.open();
    assert.notEqual(lumine.workspace.getActivePane(), pane);
    assert.equal(lumine.workspace.getActivePaneItem(), second);
    assert.equal(pane.getActiveItem(), item);
    assert.equal(item.element.hasAttribute("data-pane-layout-inactive"), false);
    assert.equal(component.suspendTimer == null, true);
    lumine.workspace.paneForItem(other).activateItem(other);
    assert.equal(component.suspendTimer == null, true);
    component.suspendIfHidden();
    assert.equal(component.client.task, worker);
  });

  it("retires gestures and suspends only when the database's own split changes tabs", async () => {
    const pane = lumine.workspace.paneForItem(item);
    const replacement = await lumine.workspace.open();
    pane.activateItem(item);
    const other = await lumine.workspace.open(undefined, { split: "right" });
    component.startSidebarResize(new MouseEvent("mousedown", { button: 0, buttons: 1 }));
    try {
      assert.equal(component.resizingSidebar, true);
      assert.equal(lumine.workspace.getActivePaneItem(), other);
      pane.activateItem(replacement);
      assert.equal(lumine.workspace.getActivePaneItem(), other);
      assert.equal(component.resizingSidebar, false);
      assert.ok(component.suspendTimer != null);
      component.suspendIfHidden();
      assert.equal(component.client.task, null);
      pane.activateItem(item);
      assert.ok(component.client.task);
      children.push(component.client.task.childProcess);
      await ready("a");
      assert.equal(lumine.workspace.getActivePaneItem(), other);
      assert.equal(component.suspendTimer, null);
      const grid = component.refs.dataGrid;
      await conditionPromise(() => grid.getColumnRect(0)?.visible);
      const { right, top } = grid.getColumnRect(0);
      grid.element.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          clientX: right,
          clientY: top + 8,
          button: 0,
          buttons: 1,
        }),
      );
      assert.equal(grid.resizeState?.hit.column, 0);
      assert.equal(lumine.workspace.getActivePaneItem(), other);
      pane.activateItem(replacement);
      assert.equal(grid.resizeState, null);
      assert.equal(lumine.workspace.getActivePaneItem(), other);
    } finally {
      component.stopSidebarResize();
    }
  });

  it("cancels both the active read and queued reads on suspension", async () => {
    const { client } = component;
    await conditionPromise(() => !client.active && !client.queue.length);
    const reads = Promise.allSettled([client.request("catalog"), client.request("catalog")]);
    assert.equal(client.queue.length, 1);
    client.suspend();
    assert.equal(client.queue.length, 0);
    assert.equal(client.pending.size, 0);
    assert.equal(client.task, null);
    assert.deepEqual(
      (await reads).map((read) => read.reason?.code),
      ["SUSPENDED", "SUSPENDED"],
    );
  });

  it("retires a pending grid focus when switching away and back to the same tab", async (t) => {
    const paused = Promise.withResolvers();
    t.mock.method(component, "patch", () => paused.promise);
    const focus = t.mock.method(component.refs.dataGrid, "focus");
    const move = component.focusGrid();
    component.handleActiveItem(null);
    component.handleActiveItem(item);
    paused.resolve();
    await move;
    assert.equal(focus.mock.callCount(), 0);
  });

  it("coalesces sidebar drags and commits the primary release before the next frame", (t) => {
    const { layout, sidebarResizer } = component.refs;
    const left = layout.getBoundingClientRect().left;
    const rect = t.mock.method(layout, "getBoundingClientRect");
    const resize = (type, offset, buttons, button = 0) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: left + offset,
        button,
        buttons,
      });
      (type === "mousedown" ? sidebarResizer : window).dispatchEvent(event);
    };
    resize("mousedown", component.sidebarWidth, 1);
    assert.equal(lumine.workspace.isLayoutResizeActive(), true);
    rect.mock.resetCalls();
    for (let x = 270; x <= 320; x++) resize("mousemove", x, 1);
    assert.equal(rect.mock.callCount(), 0);
    resize("mouseup", 320, 1, 2);
    assert.equal(component.resizingSidebar, true);
    resize("mouseup", 345, 0);
    assert.equal(component.sidebarWidth, 345);
    assert.equal(sidebarResizer.getAttribute("aria-valuenow"), "345");
    assert.equal(lumine.workspace.isLayoutResizeActive(), false);
    assert.equal(rect.mock.callCount(), 1);
    resize("mousemove", 390, 1);
    assert.equal(component.sidebarWidth, 345);
  });

  it("retires the schema drag on lost release, a hidden schema or a different active tab", async () => {
    const left = component.refs.layout.getBoundingClientRect().left;
    const start = () => component.startSidebarResize(new MouseEvent("mousedown", { button: 0 }));
    const move = (offset, buttons) =>
      window.dispatchEvent(new MouseEvent("mousemove", { clientX: left + offset, buttons }));
    start();
    move(300, 1);
    move(400, 0);
    assert.equal(component.sidebarWidth, 300);
    assert.equal(component.resizingSidebar, false);
    start();
    component.focusQuery();
    assert.equal(component.resizingSidebar, false);
    await component.focusSchema();
    start();
    const other = await lumine.workspace.open();
    try {
      assert.equal(component.resizingSidebar, false);
      assert.equal(lumine.workspace.isLayoutResizeActive(), false);
      move(350, 1);
      assert.equal(component.sidebarWidth, 300);
    } finally {
      other.destroy();
    }
  });

  it("does not let a post-catalog repaint replace a newer selected table", async (t) => {
    const delayed = delayCatalogPaint(t);
    const loading = component.loadCatalog();
    await conditionPromise(() => delayed.finish, "actual post-catalog repaint");
    await selectB();
    delayed.finish();
    await loading;
    assert.equal(component.selectedName, "b");
    assert.equal(component.description.name, "b");
  });

  it("does not revive a destroyed view after its post-catalog repaint", async (t) => {
    const delayed = delayCatalogPaint(t);
    const loading = component.loadCatalog();
    await conditionPromise(() => delayed.finish, "actual post-catalog repaint before close");
    item.destroy();
    delayed.finish();
    await loading;
    assert.equal(component.destroyed, true);
    assert.equal(component.loading, false);
  });
});
