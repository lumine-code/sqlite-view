const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

describe("SQLite file state", () => {
  let directory, filePath, view;

  beforeEach(() => {
    const SQLiteView = require("../../lib/sqlite-view");
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-state-spec-")));
    filePath = path.join(directory, "database.sqlite");
    fs.writeFileSync(filePath, "SQLite format 3\0");
    view = new SQLiteView(filePath);
  });

  afterEach(async () => {
    const observation = view.file;
    view.destroy();
    await observation.closed;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps the previous watcher and URI if the new observation cannot start", (t) => {
    const original = view.file;
    const changed = t.mock.fn();
    view.onDidChangePath(changed);
    t.mock.method(lumine.fileWatchClient, "watchFile", () => {
      throw new Error("watch unavailable");
    });
    assert.throws(
      () => view.setPath(filePath + ".moved"),
      (error) => error instanceof Error && error.message === "watch unavailable",
    );
    assert.equal(view.getPath(), filePath);
    assert.equal(view.getURI(), filePath);
    assert.equal(view.file, original);
    assert.equal(view.fileSubscriptions.disposed, false);
    assert.equal(changed.mock.callCount(), 0);
  });

  it("retires its watcher even when closed by a path listener during a move", async () => {
    const original = view.file;
    const target = filePath + ".moved";
    view.onDidChangePath(() => view.destroy());
    view.setPath(target);
    const replacement = view.file;
    assert.notEqual(replacement, original);
    view.setPath(filePath);
    assert.equal(view.file, replacement);
    assert.equal(view.getURI(), target);
    assert.equal(view.fileSubscriptions.disposed, true);
    await Promise.all([original.closed, replacement.closed]);
  });

  it("reports removed and returns to unmodified when the file is available", () => {
    const states = [];
    view.onDidChangeFileState((state) => states.push(state));
    assert.equal(view.getFileState(), "unmodified");

    fs.unlinkSync(filePath);
    view.reconcileFile();
    assert.equal(view.getFileState(), "removed");

    fs.writeFileSync(filePath, "SQLite format 3\0");
    view.reconcileFile();
    assert.equal(view.getFileState(), "unmodified");
    assert.deepEqual(states, ["removed", "unmodified"]);
  });
});
