const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const dataPageReady = require("./data-page-ready");

describe("SQLite backward page column alignment", () => {
  let directory, temporaryRoot, item, component, child;

  beforeEach(async (t) => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    temporaryRoot = fs.realpathSync.native(os.tmpdir());
    directory = fs.realpathSync.native(
      fs.mkdtempSync(path.join(temporaryRoot, "sqlite-tile-alignment-")),
    );
    const filePath = path.join(directory, "wide.sqlite");
    const database = new DatabaseSync(filePath);
    try {
      const columns = Array.from({ length: 63 }, (_, index) => `value${index} TEXT`);
      database.exec(`CREATE TABLE wide(id INTEGER PRIMARY KEY, ${columns.join(",")});
        CREATE TABLE inverse(id INTEGER PRIMARY KEY, ${columns.join(",")})`);
      const insert = database.prepare(`INSERT INTO wide VALUES(${Array(64).fill("?").join(",")})`);
      const insertInverse = database.prepare(
        `INSERT INTO inverse VALUES(${Array(64).fill("?").join(",")})`,
      );
      database.exec("BEGIN");
      for (let id = 1; id <= 40; id++) {
        insert.run(id, ...Array(31).fill("short"), ...Array(32).fill("x".repeat(4096)));
        insertInverse.run(id, ...Array(31).fill("x".repeat(4096)), ...Array(32).fill("short"));
      }
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    await lumine.packages.activatePackage("sqlite-view");
    item = await lumine.workspace.open(filePath);
    component = item.component;
    child = component.client.task.childProcess;
    await conditionPromise(() => dataPageReady(component), "actual SQLite first page");
  });

  afterEach(async () => {
    item?.destroy();
    if (child)
      await conditionPromise(
        () => child.exitCode != null || child.signalCode != null,
        "owned SQLite browse process exit",
      );
    await lumine.fileWatchClient.settlePendingTeardown();
    const relative = path.relative(temporaryRoot, fs.realpathSync.native(directory));
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`)
    )
      throw new Error("Unsafe SQLite tile cleanup");
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("retains the same row identities when a wider column tile shortens the last page", async () => {
    await component.selectObject("wide");
    await component.countRows({ goToEnd: true });
    const page = component.currentPage;
    assert.equal(page.rows.at(-1).cells[0][1], "40");
    const result = await component.client.request("page", {
      source: { schema: "main", name: "wide" },
      columnIds: Array.from({ length: 32 }, (_, index) => index + 32),
      direction: "last",
      totalRows: "40",
      rowLimit: 256,
    });
    assert.equal(result.limitedByBytes, true);
    assert.ok(result.rows.length < page.rows.length);
    component.applyPageTile(page, result, 1);
    assert.deepEqual(
      page.rows.map((row) => row.cells[0][1]),
      result.rows.map((row) => row.rowKey.values[0][1]),
    );
    assert.equal(page.rows.at(-1).cells[0][1], "40");
    assert.equal(page.before.offset, result.before.offset);
    assert.equal(page.after.offset, "40");
  });

  it("keeps the narrower loaded window when a smaller column tile returns more leading rows", async () => {
    await component.selectObject("inverse");
    await component.countRows({ goToEnd: true });
    const page = component.currentPage;
    const expectedIds = page.rows.map((row) => row.cells[0][1]);
    const before = page.before.offset;
    assert.equal(expectedIds.at(-1), "40");
    const result = await component.client.request("page", {
      source: { schema: "main", name: "inverse" },
      columnIds: Array.from({ length: 32 }, (_, index) => index + 32),
      direction: "last",
      totalRows: "40",
      rowLimit: 256,
    });
    assert.ok(result.rows.length > page.rows.length);
    component.applyPageTile(page, result, 1);
    assert.deepEqual(
      page.rows.map((row) => row.cells[0][1]),
      expectedIds,
    );
    assert.deepEqual(
      page.rows.map((row) => row.rowKey.values[0][1]),
      expectedIds,
    );
    assert.equal(page.before.offset, before);
    assert.equal(page.after.offset, "40");
  });
});
