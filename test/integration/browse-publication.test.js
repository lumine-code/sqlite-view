const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

describe("SQLite browse publication ownership", () => {
  let directory, file, item, component, children;
  async function ready(name) {
    await conditionPromise(
      () => component?.selectedName === name && component.currentPage && !component.loading,
      `SQLite table ${name}`,
    );
    await component.patch();
  }
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    children = [];
    directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-owner-")));
    file = path.join(directory, "owned.sqlite");
    const database = new DatabaseSync(file);
    database.exec(`CREATE TABLE a(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO a VALUES(1, 'A-one'), (2, 'A-two');
      CREATE TABLE b(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO b VALUES(1, 'B-one');`);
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
    assert.equal(splitter.getAttribute("aria-valuemax"), "600");
    assert.equal(splitter.getAttribute("aria-valuenow"), String(component.sidebarWidth));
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
