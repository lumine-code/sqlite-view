const { afterEach, beforeEach, describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const dataPageReady = require("./data-page-ready");

describe("SQLite controls in Breadcrumbs", () => {
  let directory, item, pane, component;
  const secondary = () =>
    pane.getElement().querySelector(".breadcrumbs .breadcrumbs-secondary-controls");
  const row = () => secondary()?.querySelector(".sqlite-view-breadcrumb-controls");
  const objectName = () => row().querySelector(".sqlite-view-breadcrumb-object");
  const button = (action) => row().querySelector(`button[data-action="${action}"]`);
  const pressed = (action) => button(action)?.getAttribute("aria-pressed") === "true";
  const visible = (element) => Boolean(element?.getClientRects().length);
  const localToolbar = () => visible(item.element.querySelector(".sqlite-view-toolbar"));
  const localActions = () =>
    [...component.refs.queryPanel.querySelectorAll(".sqlite-view-query-actions button")].filter(
      visible,
    );

  async function openDatabase(name, options) {
    const file = path.join(directory, name + ".sqlite");
    const database = new DatabaseSync(file);
    try {
      database.exec("CREATE TABLE records (name TEXT)");
      database.prepare("INSERT INTO records VALUES (?)").run(name);
    } finally {
      database.close();
    }
    const view = await lumine.workspace.open(file, options);
    await conditionPromise(() => dataPageReady(view.component), "the first database page");
    return view;
  }

  beforeEach(async () => {
    directory = globalThis.createTempDirectory("sqlite-controls-");
    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("sqlite-view");
    item = await openDatabase("first");
    pane = lumine.workspace.paneForItem(item);
    component = item.component;
  });

  afterEach(async () => {
    await lumine.packages.deactivatePackage("breadcrumbs");
    lumine.config.unset("breadcrumbs.enabled");
    const workers = new Set();
    for (const view of lumine.workspace.getPaneItems()) {
      const client = view.component?.client;
      if (!client || !view.getPath?.()?.startsWith(directory)) continue;
      for (const task of [client.task, client.queryTask, client.countTask]) {
        if (task?.childProcess) workers.add(task.childProcess);
      }
    }
    await lumine.packages.deactivatePackage("sqlite-view");
    await conditionPromise(
      () => [...workers].every((worker) => worker.exitCode != null || worker.signalCode != null),
      "SQLite workers to exit",
    );
    await lumine.fileWatchClient.settlePendingTeardown();
  });

  it("switches modes and restores the local actions across hiding and reactivation", async (t) => {
    assert.ok(localToolbar());
    await lumine.packages.activatePackage("breadcrumbs");
    await globalThis.waitForFrames(() => row() && !localToolbar());
    assert.ok(visible(objectName()));
    assert.equal(objectName().textContent, "records");
    const height = secondary().clientHeight;
    assert.ok(height > 0, "the secondary row is visible");
    for (const label of ["Data", "Structure", "Query"]) {
      const control = button(label.toLowerCase());
      assert.ok(control.matches(".breadcrumbs-toggle"));
      assert.equal(control.textContent.trim(), label);
      assert.equal(control.offsetHeight, height);
      assert.ok(control.querySelector('svg.breadcrumbs-control-icon[aria-hidden="true"] path'));
    }
    assert.ok(pressed("data"));
    assert.ok(!visible(button("execute-query")));
    button("structure").click();
    await globalThis.waitForFrames(() => pressed("structure"));
    assert.equal(component.mode, "structure");
    assert.equal(pressed("data"), false);
    button("data").click();
    await globalThis.waitForFrames(() => pressed("data"));
    await lumine.commands.dispatch(item.element, "sqlite-view:focus-query");
    await globalThis.waitForFrames(() => pressed("query") && visible(button("execute-query")));
    assert.equal(visible(objectName()), false);
    assert.equal(localActions().length, 0);
    for (const action of ["refresh", "execute-query", "cancel-query"]) {
      const control = button(action);
      assert.ok(control.matches(".breadcrumbs-button") && control.getAttribute("aria-label"));
      assert.ok(control.querySelector('svg.breadcrumbs-control-icon[aria-hidden="true"] path'));
    }
    const editor = component.refs.queryEditor.editor;
    editor.setText("SELECT 'draft';");
    const retiredMode = button("data");
    lumine.config.set("breadcrumbs.enabled", false);
    await globalThis.waitForFrames(() => !row() && localToolbar() && localActions().length === 2);
    lumine.config.set("breadcrumbs.enabled", true);
    await globalThis.waitForFrames(() => row() && pressed("query"));
    const retiredRefresh = button("refresh");
    await lumine.packages.deactivatePackage("breadcrumbs");
    await globalThis.waitForFrames(() => localToolbar());
    await lumine.packages.activatePackage("breadcrumbs");
    await globalThis.waitForFrames(() => row() && pressed("query"));
    assert.ok(editor === component.refs.queryEditor.editor, "kept the SQL editor");
    assert.equal(editor.getText(), "SELECT 'draft';");
    const refresh = t.mock.method(component, "refresh", async () => {});
    retiredMode.click();
    retiredRefresh.click();
    assert.equal(component.mode, "query");
    assert.equal(refresh.mock.callCount(), 0);
    button("refresh").click();
    assert.equal(refresh.mock.callCount(), 1);
  });

  it("keeps full-height modes and every query control accessible in a narrow split", async (t) => {
    const workspace = lumine.workspace.getElement();
    const previous = workspace.style.cssText;
    t.after(() => {
      workspace.style.cssText = previous;
    });
    workspace.style.cssText = "position:fixed;left:8px;top:8px;width:720px;height:520px";
    await lumine.packages.activatePackage("breadcrumbs");
    const bar = secondary().closest(".breadcrumbs");
    bar.style.width = "220px";
    button("query").click();
    await globalThis.waitForFrames(() => pressed("query"));
    assert.equal(secondary().scrollWidth, secondary().clientWidth);
    assert.equal(button("query").querySelector(".sqlite-view-mode-label").offsetWidth, 0);
    assert.equal(button("query").offsetHeight, secondary().clientHeight);
    assert.ok(visible(button("refresh")) && visible(button("execute-query")));
    assert.ok(component.refs.layout.clientHeight > 0, "the grid layout still has height");
    bar.style.width = "660px";
    assert.ok(visible(button("query").querySelector(".sqlite-view-mode-label")));
  });

  it("runs the SQL of the clicked split and keeps errors beside its query", async () => {
    await lumine.packages.activatePackage("breadcrumbs");
    button("query").click();
    await globalThis.waitForFrames(() => pressed("query"));
    const other = await openDatabase("second", { split: "right" });
    const split = lumine.workspace.paneForItem(other);
    assert.ok(split !== pane && split.isActive(), "second database is active");
    const editor = component.refs.queryEditor.editor;
    editor.setText("SELECT name FROM records;");
    button("execute-query").click();
    await conditionPromise(
      () => !component.queryRunning && component.refs.queryGrid.rowCount === 1,
      "the SQL result",
    );
    assert.deepEqual(component.queryRows, [[["t", "first", 0]]]);
    assert.equal(other.component.mode, "data");
    assert.equal(other.component.queryRows.length, 0);
    editor.setText("SELECT * FROM missing_table;");
    button("execute-query").click();
    const error = () => component.refs.queryPanel.querySelector(".sqlite-view-query-error");
    await conditionPromise(() => visible(error()), "the SQL error");
    assert.match(error().textContent, /missing_table/);
    assert.equal(localActions().length, 0);
    assert.equal(button("cancel-query").disabled, true);
  });

  it("cancels preparation and streaming without publishing a retired result", async (t) => {
    await lumine.packages.activatePackage("breadcrumbs");
    button("query").click();
    await globalThis.waitForFrames(() => pressed("query"));
    component.refs.queryEditor.editor.setText("SELECT 1;");
    const pending = Promise.withResolvers();
    const source = t.mock.method(
      component.refs.queryEditor,
      "getStatementSource",
      () => pending.promise,
    );
    const streams = [];
    t.mock.method(component.client, "runQuery", (_sql, publish) => streams.push(publish));
    button("execute-query").click();
    await globalThis.waitForFrames(() => !button("cancel-query").disabled);
    button("cancel-query").click();
    await globalThis.waitForFrames(() => button("cancel-query").disabled);
    pending.resolve("SELECT 1;");
    await globalThis.flushMicrotasks(2);
    assert.equal(streams.length, 0);
    source.mock.restore();
    component.refs.queryEditor.editor.setText("SELECT 2;");
    button("execute-query").click();
    await globalThis.waitForFrames(() => streams.length === 1 && button("execute-query").disabled);
    button("cancel-query").click();
    streams[0]({ type: "error", error: { message: "Too late" } });
    await globalThis.waitForFrames(() => !button("execute-query").disabled);
    assert.equal(button("cancel-query").disabled, true);
    assert.equal(component.queryError, null);
    assert.equal(component.status, "Operation cancelled.");
  });
});
