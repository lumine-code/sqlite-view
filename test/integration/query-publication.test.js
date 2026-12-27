const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

describe("SQLite query result publication", () => {
  let component, root, streams, grid, clipboard;

  beforeEach(async (t) => {
    await lumine.packages.activatePackage("sqlite-view");
    const SQLiteView = require("../../lib/sqlite-view");
    const SQLiteViewComponent = require("../../lib/view");
    const { BrowseClient } = require("../../lib/browse-client");

    // Exercise the real editor, Etch view, grid and command dispatch with a
    // controlled stream. No database or background process is needed.
    t.mock.method(BrowseClient.prototype, "startBrowseTask", () => {});
    t.mock.method(SQLiteViewComponent.prototype, "loadCatalog", async () => {});
    const model = Object.create(SQLiteView.prototype);
    model.filePath = __filename;
    root = document.createElement("div");
    root.className = "sqlite-view";
    root.sqliteViewModel = model;
    component = model.component = new SQLiteViewComponent({
      model,
      state: { mode: "query", queryText: "SELECT 1" },
    });
    root.appendChild(component.element);
    globalThis.attachToDOM(root);
    grid = component.refs.queryGrid;
    clipboard = { write: t.mock.fn() };
    grid.updateOptions({ clipboard });
    streams = [];
    t.mock.method(component.client, "runQuery", (_sql, publish) => streams.push(publish));
    component.executeQuery();
    streams[0]({ type: "start", columns: [{ name: "original" }] });
    streams[0]({ type: "chunk", rows: [[["i", "1"]]] });
    streams[0]({ type: "done", rows: 1, elapsedMs: 2 });
    await component.patch();
    await grid.whenIdle();
    assert.equal(grid.columns[0].label, "original");
    assert.equal(grid.rowCount, 1);
  });

  afterEach(async () => {
    await component?.destroy();
    root?.remove();
    await lumine.packages.deactivatePackage("sqlite-view");
  });

  const warning = () => component.refs.queryPanel.querySelector(".text-warning")?.textContent;
  const error = () =>
    component.refs.queryPanel.querySelector(".sqlite-view-query-error")?.textContent;
  const stop = () => component.refs.queryPanel.querySelector("button.icon-primitive-square");
  const canCancel = () => lumine.commands.canDispatch(root, "sqlite-view:cancel-query");

  it("holds the previous canvas inert until the first nonempty batch replaces both rows and columns", async (t) => {
    const original = component.queryRows;
    const previousKey = grid.props.dataKey;
    const late = Promise.withResolvers();
    const read = t.mock.method(grid, "rowAt", () => late.promise);
    const copy = grid.copySelection();
    const confirmation = grid.confirmActiveCell();
    component.executeQuery();
    assert.equal(grid.element.inert, true);
    late.resolve(original[0]);
    assert.equal(await copy, null);
    await confirmation;
    read.mock.restore();
    const publish = streams[1];
    publish({ type: "start", columns: [{ name: "new" }] });
    publish({ type: "chunk", rows: [] });
    await component.patch();
    assert.equal(component.queryRows, original);
    assert.equal(grid.props.dataKey, previousKey);
    assert.equal(grid.columns[0].label, "original");
    assert.equal(warning(), "Previous result");
    assert.equal(component.refs.queryPanel.getAttribute("aria-busy"), "true");
    assert.equal(await grid.copySelection(), null);
    await grid.confirmActiveCell();
    assert.equal(clipboard.write.mock.callCount(), 0);
    assert.equal(component.queryCellDetail, null);

    publish({ type: "chunk", rows: [[["i", "2"]]] });
    await component.patch();
    assert.equal(grid.element.inert, false);
    assert.equal(grid.columns[0].label, "new");
    assert.equal(warning(), undefined);
    assert.deepEqual(component.queryRows, [[["i", "2"]]]);
    publish({ type: "chunk", rows: [[["i", "3"]]] });
    publish({ type: "done", rows: 2 });
    await component.patch();
    assert.equal(component.refs.queryPanel.getAttribute("aria-busy"), "false");
    assert.equal(grid.rowCount, 2);
    assert.deepEqual(component.queryRows, [[["i", "2"]], [["i", "3"]]]);
    assert.equal(canCancel(), false);
  });

  it("keeps the previous result through cancellation and rejects late events from retired runs", async () => {
    component.executeQuery();
    streams[1]({ type: "start", columns: [{ name: "retired" }] });
    component.cancelQuery();
    await component.patch();
    assert.equal(grid.element.inert, false);
    assert.equal(warning(), "Result is stale");
    assert.equal(grid.rowCount, 1);
    component.executeQuery();
    streams[1]({ type: "chunk", rows: [[["i", "0"]]] });
    streams[1]({ type: "error", error: { message: "Too late" } });
    streams[1]({ type: "done", rows: 1 });
    assert.equal(component.queryRunning, true);
    assert.equal(component.queryError, null);
    streams[2]({ type: "start", columns: [{ name: "empty" }] });
    streams[2]({ type: "done", rows: 0 });
    await component.patch();
    assert.equal(grid.columns[0].label, "empty");
    assert.equal(grid.rowCount, 0);
    assert.equal(warning(), undefined);
    assert.equal(grid.element.inert, false);
  });

  it("labels interrupted streamed rows and ignores extra events after a failure", async () => {
    component.executeQuery();
    const publish = streams[1];
    publish({ type: "start", columns: [{ name: "partial" }] });
    publish({ type: "chunk", rows: [[["i", "2"]], [["i", "3"]]] });
    publish({ type: "error", error: { code: "TIMEOUT", message: "Query timed out." } });
    publish({ type: "done", rows: 5 });
    await component.patch();
    assert.equal(component.status, "2 partial rows");
    assert.equal(grid.columns[0].label, "partial");
    assert.equal(grid.rowCount, 2);
    assert.equal(warning(), "Result is stale");
    assert.match(error(), /TIMEOUT.*Query timed out/);
    assert.equal(canCancel(), false);
  });

  it("enables Stop while preparing and releases the command even if preparation never settles", async (t) => {
    const delayed = Promise.withResolvers();
    t.mock.method(component.refs.queryEditor, "getStatementSource", () => delayed.promise);
    const pending = component.executeQuery();
    await component.patch();
    assert.equal(stop().disabled, false);
    assert.equal(canCancel(), true);
    assert.equal(component.status, "Preparing query…");
    assert.equal(warning(), "Previous result");
    await lumine.commands.dispatch(root, "sqlite-view:cancel-query");
    await pending;
    await component.patch();
    assert.equal(stop().disabled, true);
    assert.equal(canCancel(), false);
    assert.equal(component.queryPreparation, null);
    assert.equal(grid.element.inert, false);
    assert.equal(component.status, "Operation cancelled.");
    delayed.resolve("SELECT 2;");
    await Promise.resolve();
    assert.equal(streams.length, 1);
  });

  it("ends a superseded preparation without replacing the next result or restoring a busy message", async (t) => {
    const stable = component.status;
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const pending = [first, second];
    t.mock.method(component.refs.queryEditor, "getStatementSource", () => pending.shift().promise);
    const retired = component.executeQuery();
    const latest = component.executeQuery();
    await retired;
    first.reject(new Error("Late preparation"));
    second.resolve("SELECT broken;");
    await latest;
    streams[1]({ type: "error", error: { code: "SQLITE_ERROR", message: "Unknown column" } });
    await component.patch();
    assert.equal(component.status, stable);
    assert.match(error(), /Unknown column/);
    assert.equal(warning(), "Result is stale");
    assert.equal(grid.columns[0].label, "original");
    assert.equal(grid.element.inert, false);
    assert.equal(canCancel(), false);
  });

  it("removes the busy state after an edit aborts preparation without an explicit Stop", async (t) => {
    t.mock.method(component.refs.queryEditor, "getStatementSource", async () => {
      throw Object.assign(new Error("Revision changed"), { name: "AbortError" });
    });
    await component.executeQuery();
    await component.patch();
    assert.equal(component.status, "Query cancelled.");
    assert.equal(component.queryError, null);
    assert.equal(grid.element.inert, false);
    assert.equal(stop().disabled, true);
    assert.equal(canCancel(), false);
    assert.equal(streams.length, 1);
  });

  it("renders a readable error for oversized selections without starting the worker", async (t) => {
    const { MAX_QUERY_UNITS, checkQueryLength } = require("../../lib/sql-source");
    t.mock.method(component.refs.queryEditor, "getStatementSource", () => {
      checkQueryLength(MAX_QUERY_UNITS + 1);
    });
    component.executeQuery();
    await component.patch();
    assert.match(error(), /QUERY_TOO_LARGE.*1 Mi UTF-16/);
    assert.equal(streams.length, 1);
    assert.equal(grid.rowCount, 1);
    assert.equal(grid.element.inert, false);
    assert.equal(canCancel(), false);
  });
});
