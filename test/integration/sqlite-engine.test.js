"use strict";
const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");

const childProcess = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: setDeadline, clearTimeout: clearDeadline } = require("node:timers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { Task } = require("lumine");
const {
  BrowseEngine,
  ReadonlyDatabase,
  browseTaskPath,
  countTaskPath,
  queryTaskPath,
  runQuery,
} = require("../../lib/sqlite");
const { encodeScalar, gridCell } = require("../../lib/sqlite/values");
const LONG_ROWS =
  "WITH RECURSIVE numbers(value) AS (VALUES(1) UNION ALL SELECT value + 1 FROM numbers WHERE value < 1000000000)";
const LONG_QUERY = `${LONG_ROWS} SELECT sum(value) FROM numbers`;

function createFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-view-spec-"));
  const filePath = path.join(directory, "fixture.sqlite");
  const database = new DatabaseSync(filePath);
  database.exec(`
    CREATE TABLE items(
      id INTEGER PRIMARY KEY,
      label TEXT,
      amount INTEGER,
      payload BLOB,
      generated TEXT GENERATED ALWAYS AS (label || ':' || id) VIRTUAL
    );
    CREATE INDEX items_label_index ON items(label);
    CREATE INDEX items_partial_index ON items(label) WHERE label IS NOT NULL;
    CREATE INDEX items_expression_index ON items(lower(label));
    CREATE TRIGGER items_touch AFTER UPDATE OF label ON items BEGIN SELECT 1; END;
    CREATE TABLE children(id INTEGER PRIMARY KEY, item_id INTEGER REFERENCES items(id));
    CREATE TABLE strict_items(value TEXT) STRICT;
    CREATE VIRTUAL TABLE search_docs USING fts5(body);
    INSERT INTO search_docs(body) VALUES('searchable');
    CREATE TABLE pairs(left_key TEXT, right_key INTEGER, value TEXT, PRIMARY KEY(left_key, right_key)) WITHOUT ROWID;
    CREATE TABLE "odd "" table"("semi;column" TEXT, "żółć" TEXT);
    CREATE VIEW item_names AS SELECT id, label FROM items;
  `);
  const insert = database.prepare(
    "INSERT INTO items(id, label, amount, payload) VALUES(?, ?, ?, ?)",
  );
  insert.run(1, "alpha", 1, Buffer.from([0, 1, 2]));
  insert.run(2, "beta", 9223372036854775807n, Buffer.alloc(128, 7));
  insert.run(3, "beta", -9223372036854775808n, null);
  insert.run(4, null, 4, Buffer.from([255]));
  insert.run(5, "z".repeat(5000), 5, null);
  database.prepare("INSERT INTO pairs VALUES(?, ?, ?)").run("a", 1, "first");
  database.prepare("INSERT INTO pairs VALUES(?, ?, ?)").run("a", 2, "second");
  database.prepare("INSERT INTO pairs VALUES(?, ?, ?)").run("b", 1, "third");
  database.prepare("INSERT INTO pairs VALUES(?, ?, ?)").run("b", 2, "fourth");
  database.prepare('INSERT INTO "odd "" table" VALUES(?, ?)').run("value\0with NUL", "gęślą");
  database.close();
  return { directory, filePath };
}

function forkTask(taskPath, args, onEvent = () => {}) {
  return new Promise((resolve, reject) => {
    const child = childProcess.fork(taskPath, [], { silent: true, windowsHide: true });
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out waiting for ${path.basename(taskPath)}.`));
    }, 10_000);
    let settled = false;
    child.on("message", (message) => {
      if (message.event === "task:completed") {
        settled = true;
        clearTimeout(timeout);
        resolve({ child, result: message.args?.[0] });
      } else {
        onEvent(message, child);
      }
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", (code) => {
      if (!settled && code !== 0) {
        clearTimeout(timeout);
        reject(new Error(`Task exited with code ${code}.`));
      }
    });
    child.send({ event: "start", args });
  });
}

function cancelLongQuery(filePath) {
  return new Promise((resolve, reject) => {
    const child = childProcess.fork(queryTaskPath, [], { silent: true, windowsHide: true });
    const startedAt = Date.now();
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error("Timed out while cancelling a long SQLite query."));
    }, 5000);
    child.on("message", (message) => {
      if (message.event === "sqlite-view:query-event" && message.args?.[0]?.type === "start") {
        child.kill();
      }
    });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("exit", () => {
      clearTimeout(timeout);
      resolve(Date.now() - startedAt);
    });
    child.send({
      event: "start",
      args: [
        {
          path: filePath,
          id: 99,
          sql: LONG_QUERY,
        },
      ],
    });
  });
}

function runLumineBrowseTask(filePath) {
  return new Promise((resolve, reject) => {
    const task = new Task(browseTaskPath);
    const timeout = setTimeout(() => {
      task.terminate();
      reject(new Error("Timed out waiting for the Lumine Task bridge."));
    }, 5000);
    task.on("sqlite-view:reply", (reply) => {
      if (reply.event !== "ready") return;
      task.send({
        event: "sqlite-view:request",
        args: [{ v: 1, epoch: 4, id: 1, revision: 2, op: "close", payload: {} }],
      });
    });
    task.on("task:error", (message) => {
      clearTimeout(timeout);
      task.terminate();
      reject(new Error(message));
    });
    task.start({ path: filePath, epoch: 4, revision: 2 }, (result) => {
      clearTimeout(timeout);
      task.terminate();
      resolve(result);
    });
  });
}

describe("SQLite engine", () => {
  let fixture;
  const engines = [];

  beforeEach(() => {
    fixture = createFixture();
  });

  afterEach(() => {
    while (engines.length > 0) engines.pop().close();
    fs.rmSync(fixture.directory, { recursive: true, force: true });
  });

  describe("BrowseClient worker ownership", () => {
    const deadline = 3000;
    let client;
    let children;

    function within(promise, description) {
      let timer;
      const expired = new Promise((_, reject) => {
        timer = setDeadline(
          () => reject(new Error(`Timed out waiting for ${description}`)),
          deadline,
        );
      });
      return Promise.race([promise, expired]).finally(() => clearDeadline(timer));
    }

    function track(task) {
      const child = task?.childProcess;
      if (!child) throw new Error("SQLite worker did not start");
      children.add(child);
      return task;
    }

    async function failTask(task) {
      const child = task.childProcess;
      if (!child) throw new Error("SQLite worker exited before it could be signaled");
      const failure = new Promise((resolve) => task.once("task:failed", resolve));
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      const [error] = await within(
        Promise.all([failure, exited]),
        "SQLite task failure and process exit",
      );
      return error;
    }

    beforeEach(async () => {
      children = new Set();
      const { BrowseClient } = require("../../lib/browse-client");
      client = new BrowseClient(fixture.filePath);
      track(client.task);
      await within(client.request("catalog"), "the initial catalog reply");
    });

    afterEach(async () => {
      if (client?.task?.childProcess) track(client.task);
      client?.destroy();
      client = null;
      // Task.terminate removes listeners during teardown. Check the native exit status.
      await conditionPromise(
        () => [...children].every((child) => child.exitCode != null || child.signalCode != null),
        "the owned SQLite workers to exit",
        deadline,
      );
    });

    it("fails the interrupted browse and sends never-dispatched work to a fresh worker", async (testContext) => {
      const retired = client.task;
      const retiredCallback = retired.callback;
      const reported = testContext.mock.fn();
      client.onDidFail(reported);
      const database = new DatabaseSync(fixture.filePath);
      database.exec("BEGIN EXCLUSIVE");
      let queued;
      try {
        const active = client.request("catalog").catch((error) => error);
        queued = client.request("describe", { name: "items" }).catch((error) => error);
        const failure = await failTask(retired);
        assert.equal(await within(active, "the interrupted browse rejection"), failure);
        assert.deepEqual(
          reported.mock.calls.map((call) => call.arguments),
          [[failure]],
        );
        assert.notEqual(client.task, retired);
        track(client.task);
        retiredCallback({ error: { code: "OLD", message: "Retired browse result" } });
      } finally {
        database.exec("ROLLBACK");
        database.close();
      }
      assert.equal((await within(queued, "the replacement browse reply")).name, "items");
      assert.equal(reported.mock.callCount(), 1);
    });

    it("reports a native query failure once and ignores its retired completion", async () => {
      const started = Promise.withResolvers();
      const errors = [];
      const retired = track(
        client.runQuery(LONG_QUERY, (event) => {
          if (event.type === "start") started.resolve();
          if (event.type === "error") errors.push(event.error);
        }),
      );
      const retiredCallback = retired.callback;
      await within(started.promise, "the native query to start");
      const failure = await failTask(retired);
      assert.equal(client.queryTask, null);
      assert.deepEqual(errors, [failure]);

      const finished = Promise.withResolvers();
      const replacement = track(
        client.runQuery("SELECT 42", (event) => {
          if (event.type === "done") finished.resolve(event);
          if (event.type === "error") finished.reject(event.error);
        }),
      );
      retiredCallback({ error: { code: "OLD", message: "Retired query result" } });
      assert.equal(client.queryTask, replacement);
      assert.equal((await within(finished.promise, "the replacement query result")).rows, 1);
      assert.deepEqual(errors, [failure]);
    });

    it("rejects an interrupted count and leaves its successor cancellable", async () => {
      const database = new DatabaseSync(fixture.filePath);
      try {
        database.exec(`CREATE VIEW slow_count AS ${LONG_ROWS} SELECT value FROM numbers`);
      } finally {
        database.close();
      }
      const payload = { source: { schema: "main", name: "slow_count" } };
      const pending = client.runCount(payload).catch((error) => error);
      const retired = track(client.countTask);
      const retiredCallback = retired.callback;
      const started = new Promise((resolve) =>
        retired.on("sqlite-view:query-event", ({ type }) => {
          if (type === "start") resolve();
        }),
      );
      await within(started, "the native count to start");
      const failure = await failTask(retired);
      assert.equal(await within(pending, "the interrupted count rejection"), failure);
      assert.equal(client.countTask, null);

      const next = client.runCount(payload).catch((error) => error);
      const replacement = track(client.countTask);
      retiredCallback({ ok: true, result: { count: "incorrect" } });
      assert.equal(client.countTask, replacement);
      assert.equal(client.cancelCount(), true);
      assert.equal((await within(next, "the replacement count cancellation")).code, "CANCELLED");
      assert.equal(client.countTask, null);

      const completed = client.runCount({ source: { schema: "main", name: "items" } });
      track(client.countTask);
      assert.equal((await within(completed, "the completed count reply")).count, "5");
    });
  });

  for (const [operation, stage, start] of [
    ["browse", "fingerprint", (path) => new BrowseEngine({ path })],
    ["browse", "dataVersion", (path) => new BrowseEngine({ path })],
    ["query", "dataVersion", (path) => runQuery({ path, sql: "SELECT 1" })],
  ]) {
    it(`closes the native database when ${stage} fails during ${operation} startup`, (testContext) => {
      const read = testContext.mock.method(ReadonlyDatabase.prototype, stage, () => {
        throw new Error("Cannot read database");
      });
      assert.throws(
        () => start(fixture.filePath),
        (error) => error instanceof Error && error.message === "Cannot read database",
      );
      const database = read.mock.calls.at(0).this;
      engines.push(database);
      assert.equal(database.db.isOpen, false);
    });
  }

  it("opens defensively and authorizes only read queries", () => {
    const database = new ReadonlyDatabase(fixture.filePath);
    engines.push({ close: () => database.close() });

    assert.equal(
      database.user((db) => db.prepare("SELECT count(*) FROM items").get()[0]),
      5n,
    );
    assert.equal(
      database.internal((db) => db.prepare("PRAGMA trusted_schema").get()[0]),
      0n,
    );
    assert.throws(() => database.user((db) => db.prepare("INSERT INTO items(label) VALUES('x')")));
    assert.throws(() => database.user((db) => db.prepare("CREATE TEMP TABLE forbidden(value)")));
    assert.throws(() => database.user((db) => db.prepare("ATTACH DATABASE ':memory:' AS other")));
    assert.throws(() => database.user((db) => db.prepare("PRAGMA table_info(items)")));
  });

  it("introspects tables, views, generated columns, indexes, and WITHOUT ROWID identities", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const catalog = engine.catalog();
    assert.ok(catalog.objects.map((object) => object.name).includes("items"));
    assert.ok(catalog.objects.map((object) => object.name).includes("item_names"));
    assert.equal(
      catalog.objects.find((object) => object.name === "items_label_index").type,
      "index",
    );
    assert.equal(catalog.objects.find((object) => object.name === "items_touch").type, "trigger");
    assert.equal(catalog.objects.find((object) => object.name === "items").sqlTruncated, false);

    const items = engine.describe("items");
    assert.equal(items.identity.mode, "rowid");
    assert.equal(
      items.columns.find((column) => column.name === "generated").hidden,
      "generated-virtual",
    );
    assert.ok(items.indexes.map((index) => index.name).includes("items_label_index"));
    assert.equal(items.indexes.find((index) => index.name === "items_partial_index").partial, true);
    assert.equal(
      items.indexes.find((index) => index.name === "items_expression_index").columns[0].columnId,
      -2,
    );
    assert.partialDeepStrictEqual(engine.describe("children").foreignKeys[0], {
      from: "item_id",
      table: "items",
      to: "id",
    });
    assert.equal(engine.describe("strict_items").strict, true);
    const virtual = engine.describe("search_docs");
    assert.equal(virtual.type, "virtual");
    assert.equal(virtual.identity.mode, "rowid");
    assert.deepEqual(
      engine.page({
        revision: engine.revision,
        source: { schema: "main", name: "search_docs" },
        columnIds: [0],
        direction: "first",
      }).rows[0].cells[0],
      ["t", "searchable", 0],
    );

    const pairs = engine.describe("pairs");
    assert.deepEqual(pairs.identity, { mode: "primary-key", columnIds: [0, 1] });
    assert.equal(engine.describe("item_names").identity.mode, "offset");
    assert.equal(engine.describe("items_touch").dataBearing, false);
  });

  it("paginates by stable key in both directions without losing duplicate values", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const base = {
      revision: engine.revision,
      source: { schema: "main", name: "items" },
      columnIds: [0, 1, 2, 3],
      sort: { columnId: 1, direction: "asc" },
      filters: [],
      rowLimit: 2,
    };
    const first = engine.page({ ...base, direction: "first" });
    const second = engine.page({ ...base, direction: "next", cursor: first.after });
    const back = engine.page({ ...base, direction: "previous", cursor: second.before });

    assert.equal(first.pagination, "keyset");
    assert.equal(first.rows.length, 2);
    assert.equal(second.rows.length, 2);
    assert.deepEqual(
      back.rows.map((row) => row.cells[0]),
      first.rows.map((row) => row.cells[0]),
    );
    const ids = [...first.rows, ...second.rows].map((row) => row.cells[0][1]);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(JSON.stringify(first).includes("9223372036854775807"));

    const last = engine.page({
      ...base,
      sort: null,
      direction: "last",
      totalRows: "5",
    });
    assert.deepEqual(
      last.rows.map((row) => row.cells[0][1]),
      ["4", "5"],
    );
    assert.equal(last.hasPrevious, true);
    assert.equal(last.hasNext, false);

    const viewBase = {
      revision: engine.revision,
      source: { schema: "main", name: "item_names" },
      columnIds: [0, 1],
      sort: { columnId: 0, direction: "asc" },
      filters: [],
      rowLimit: 2,
    };
    const viewFirst = engine.page({ ...viewBase, direction: "first" });
    const viewSecond = engine.page({
      ...viewBase,
      direction: "next",
      cursor: viewFirst.after,
    });
    const viewBack = engine.page({
      ...viewBase,
      direction: "previous",
      cursor: viewSecond.before,
    });
    assert.equal(viewFirst.pagination, "offset");
    assert.deepEqual(
      viewBack.rows.map((row) => row.cells[0]),
      viewFirst.rows.map((row) => row.cells[0]),
    );
  });

  it("bounds TEXT and BLOB values in pages and retrieves bounded cell details", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const page = engine.page({
      revision: engine.revision,
      source: { schema: "main", name: "items" },
      columnIds: [0, 1, 3],
      direction: "first",
    });
    const longRow = page.rows.find((row) => row.cells[0][1] === "5");
    const blobRow = page.rows.find((row) => row.cells[0][1] === "2");
    assert.equal(longRow.cells[1][0], "t");
    assert.equal(longRow.cells[1][1].length, 4096);
    assert.equal(longRow.cells[1][2], 1);
    assert.deepEqual(blobRow.cells[2], ["b", "128", "07070707070707070707070707070707"]);

    const detail = engine.cell({
      revision: engine.revision,
      source: { schema: "main", name: "items" },
      columnId: 3,
      rowKey: blobRow.rowKey,
    });
    assert.equal(detail.type, "blob");
    assert.equal(detail.byteLength, "128");
    assert.equal(Buffer.from(detail.base64, "base64").length, 128);
  });

  for (const View of [DataView, Uint16Array]) {
    it(`uses every byte of an encoded ${View.name} BLOB filter in a real database`, () => {
      const engine = new BrowseEngine({ path: fixture.filePath });
      engines.push(engine);
      const storage = new ArrayBuffer(132);
      new Uint8Array(storage).fill(7, 2, 130);
      const value = new View(storage, 2, View === DataView ? 128 : 64);
      const filterValue = JSON.parse(JSON.stringify(encodeScalar(value)));
      const page = engine.page({
        revision: engine.revision,
        source: { schema: "main", name: "items" },
        columnIds: [0, 3],
        filters: [{ columnId: 3, op: "eq", value: filterValue }],
        direction: "first",
      });
      assert.deepEqual(
        page.rows.map((row) => row.cells[0][1]),
        ["2"],
      );
      assert.deepEqual(page.rows[0]?.cells[1], ["b", "128", "07070707070707070707070707070707"]);
    });
  }

  it("uses a composite primary key for WITHOUT ROWID keyset pages", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const base = {
      revision: engine.revision,
      source: { schema: "main", name: "pairs" },
      columnIds: [0, 1, 2],
      rowLimit: 2,
    };
    const first = engine.page({ ...base, direction: "first" });
    const second = engine.page({ ...base, direction: "next", cursor: first.after });
    assert.equal(first.pagination, "keyset");
    assert.deepEqual(
      first.rows.map((row) => row.cells[2][1]),
      ["first", "second"],
    );
    assert.deepEqual(
      second.rows.map((row) => row.cells[2][1]),
      ["third", "fourth"],
    );
  });

  it("bounds cached query plans across changing filters", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    for (let index = 0; index < 70; index++) {
      engine.page({
        revision: engine.revision,
        source: { schema: "main", name: "items" },
        columnIds: [0],
        filters: [{ columnId: 1, op: "eq", value: ["t", `missing-${index}`] }],
        direction: "first",
        rowLimit: 1,
      });
    }
    assert.ok(engine.planCache.size <= 64);
  });

  it("quotes unusual identifiers and preserves Unicode and NUL text", () => {
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const description = engine.describe('odd " table');
    assert.deepEqual(
      description.columns.map((column) => column.name),
      ["semi;column", "żółć"],
    );
    const page = engine.page({
      revision: engine.revision,
      source: { schema: "main", name: 'odd " table' },
      columnIds: [0, 1],
      direction: "first",
    });
    assert.deepEqual(page.rows[0].cells, [
      ["t", "value\0with NUL", 0],
      ["t", "gęślą", 0],
    ]);
  });

  it("normalizes special numbers and text into JSON-safe tagged values", () => {
    assert.deepEqual(encodeScalar(-0, "real"), ["r", "-0"]);
    assert.deepEqual(encodeScalar(Infinity, "real"), ["r", "Infinity"]);
    assert.deepEqual(encodeScalar(-Infinity, "real"), ["r", "-Infinity"]);
    assert.deepEqual(gridCell("zażółć\0gęślą"), ["t", "zażółć\0gęślą", 0]);
    const emoji = gridCell("😀".repeat(4097));
    assert.equal(
      ((item) => item.size ?? item.length ?? Object.keys(item).length)(Array.from(emoji[1])),
      4096,
    );
    assert.equal(emoji[2], 1);
  });

  it("streams JSON-safe SELECT results and rejects non-read or trailing statements", () => {
    const events = [];
    const done = runQuery(
      {
        path: fixture.filePath,
        id: 7,
        sql: "WITH selected AS (SELECT id, amount FROM items) SELECT * FROM selected ORDER BY id",
      },
      (event) => events.push(event),
    );
    assert.equal(events[0].type, "start");
    assert.equal(
      events.some((event) => event.type === "chunk"),
      true,
    );
    assert.equal(done.rows, 5);
    assert.doesNotThrow(() => JSON.stringify(events));
    assert.ok(JSON.stringify(events).includes("9223372036854775807"));

    const duplicateEvents = [];
    runQuery({ path: fixture.filePath, sql: "SELECT 1 AS duplicate, 2 AS duplicate" }, (event) =>
      duplicateEvents.push(event),
    );
    assert.deepEqual(
      duplicateEvents[0].columns.map((column) => column.name),
      ["duplicate", "duplicate"],
    );
    assert.deepEqual(duplicateEvents.find((event) => event.type === "chunk").rows[0], [
      ["i", "1"],
      ["i", "2"],
    ]);

    assert.throws(
      () => runQuery({ path: fixture.filePath, sql: "SELECT 1; DELETE FROM items" }),
      (error) => error instanceof Error && /one SQL statement/i.test(error.message),
    );
    assert.throws(() => runQuery({ path: fixture.filePath, sql: "PRAGMA table_info(items)" }));
    assert.throws(() => runQuery({ path: fixture.filePath, sql: "DELETE FROM items" }));
  });

  it("detects a WAL commit and invalidates the previous revision", () => {
    const writer = new DatabaseSync(fixture.filePath);
    writer.exec("PRAGMA journal_mode = WAL");
    const engine = new BrowseEngine({ path: fixture.filePath });
    engines.push(engine);
    const revision = engine.revision;
    writer.prepare("INSERT INTO items(id, label) VALUES(?, ?)").run(6, "external");
    assert.deepEqual(engine.checkExternal(), {
      changed: true,
      schemaChanged: false,
      revision: revision + 1,
    });
    assert.throws(
      () => engine.assertRevision(revision),
      (error) => error instanceof Error && /changed/i.test(error.message),
    );
    writer.close();
  });

  it("runs the query protocol in a cancellable child process", async () => {
    const events = [];
    const { result } = await forkTask(
      queryTaskPath,
      [{ path: fixture.filePath, id: 42, sql: "SELECT id, label FROM items ORDER BY id" }],
      (message) => {
        if (message.event === "sqlite-view:query-event") events.push(message.args[0]);
      },
    );
    assert.equal(result.ok, true);
    assert.ok(events.map((event) => event.type).includes("start"));
    assert.ok(events.map((event) => event.type).includes("chunk"));
    assert.equal(events.at(-1).type, "done");
    assert.doesNotThrow(() => JSON.stringify(events));
  });

  it("hard-cancels SQLite while it is executing native synchronous work", async () => {
    const elapsed = await cancelLongQuery(fixture.filePath);
    assert.ok(elapsed < 3000);
  });

  it("runs exact counts in an isolated child process", async () => {
    const events = [];
    const { result } = await forkTask(
      countTaskPath,
      [
        {
          path: fixture.filePath,
          id: 13,
          request: {
            source: { schema: "main", name: "items" },
            filters: [{ columnId: 1, op: "eq", value: ["t", "beta"] }],
          },
        },
      ],
      (message) => {
        if (message.event === "sqlite-view:query-event") events.push(message.args[0]);
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.result.count, "2");
    assert.equal(events.at(-1).operation, "count");
  });

  it("serves persistent browse requests over the Task message contract", async () => {
    const replies = [];
    let sentDescribe = false;
    const { result } = await forkTask(
      browseTaskPath,
      [{ path: fixture.filePath, epoch: 9, revision: 3 }],
      (message, child) => {
        if (message.event !== "sqlite-view:reply") return;
        const reply = message.args[0];
        replies.push(reply);
        if (reply.event === "ready" && !sentDescribe) {
          sentDescribe = true;
          child.send({
            event: "sqlite-view:request",
            args: [
              { v: 1, epoch: 9, id: 1, revision: 3, op: "describe", payload: { name: "items" } },
            ],
          });
        } else if (reply.id === 1) {
          child.send({
            event: "sqlite-view:request",
            args: [{ v: 1, epoch: 9, id: 2, revision: 3, op: "close", payload: {} }],
          });
        }
      },
    );
    assert.equal(result.ok, true);
    assert.equal(replies[0].event, "ready");
    assert.equal(replies.find((reply) => reply.id === 1).result.identity.mode, "rowid");
    assert.equal(replies.find((reply) => reply.id === 2).result.closed, true);
  });

  it("runs the persistent protocol through Lumine Task", async () => {
    const result = await runLumineBrowseTask(fixture.filePath);
    assert.deepEqual(result, { ok: true, result: { closed: true } });
  });
});
